/*
 * @adonisjs/inertia
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import string from '@poppinss/utils/string'

import type {
  ResolvedSsrRenderPoolConfig,
  SsrCircuitState,
  SsrPoolQueueEntry,
  SsrRenderPoolConfig,
  SsrRenderPoolStats,
} from './types.ts'

const DEFAULT_CONCURRENCY = 4
const DEFAULT_MAX_QUEUE = 100
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_FAILURE_THRESHOLD = 3
const DEFAULT_COOLDOWN_MS = 10_000

/**
 * Raised when the bounded waiting queue is already full. Callers fall back to
 * the archived previous result instead of queueing forever.
 */
export class SsrQueueOverflowError extends Error {
  readonly code = 'E_SSR_QUEUE_OVERFLOW'

  constructor(public readonly maxQueue: number) {
    super(`SSR render queue is full: at most ${maxQueue} waiting requests are allowed`)
    this.name = 'SsrQueueOverflowError'
  }
}

/**
 * Raised when the circuit is open (renderer detached after consecutive
 * failures) or when the half-open probe slot is already taken.
 */
export class SsrCircuitOpenError extends Error {
  readonly code = 'E_SSR_CIRCUIT_OPEN'

  constructor(
    public readonly state: Exclude<SsrCircuitState, 'closed'>,
    public readonly retryAfterMs?: number
  ) {
    super(
      state === 'half-open'
        ? 'SSR render circuit is half-open: the single probe is already running'
        : `SSR render circuit is open; the renderer is detached for ${retryAfterMs ?? 0}ms more`
    )
    this.name = 'SsrCircuitOpenError'
  }
}

/**
 * Raised when a single render exceeds its wait ceiling. The slow underlying
 * render is not cancelled (JavaScript cannot abort an arbitrary promise); it is
 * detached and its late result ignored.
 */
export class SsrRenderTimeoutError extends Error {
  readonly code = 'E_SSR_RENDER_TIMEOUT'

  constructor(public readonly timeoutMs: number) {
    super(`SSR render did not settle within its ${timeoutMs}ms time limit`)
    this.name = 'SsrRenderTimeoutError'
  }
}

/**
 * Raised for renders submitted after the pool has been closed during
 * application shutdown.
 */
export class SsrPoolClosedError extends Error {
  readonly code = 'E_SSR_POOL_CLOSED'

  constructor() {
    super('SSR render pool has been closed')
    this.name = 'SsrPoolClosedError'
  }
}

/**
 * Bounded render pool with a concurrency window, a capped FIFO queue, a
 * per-render time ceiling and a circuit breaker.
 *
 * The pool owns the health state for the whole process: it is created once by
 * the shared `ServerRenderer` and reused by every request, so a renderer crash
 * is observed here (not inside the render runtime that died). When consecutive
 * renders fail the circuit opens, queued waiters are rejected immediately and
 * no new work reaches the renderer until the cooldown elapses. At that point
 * exactly one probe is admitted; a successful probe closes the circuit, a
 * failed one reopens it for another cooldown.
 *
 * A slow render never holds a slot past its ceiling, and every timer is cleared
 * when its task settles, so no handles leak.
 */
export class SsrRenderPool<T = unknown> {
  #config: ResolvedSsrRenderPoolConfig
  #now: () => number

  #queue: SsrPoolQueueEntry<T>[] = []
  #active = 0
  #nextId = 1
  #closed = false

  #state: SsrCircuitState = 'closed'
  #consecutiveFailures = 0
  #openedAt = 0
  /**
   * Set when the unique half-open probe is claimed and cleared when it settles.
   * It is claimed at admission (before the slot starts), which guarantees two
   * probes can never run concurrently even if the probe is waiting for a slot.
   */
  #probeClaimed = false

  #totalRenders = 0
  #totalTimeouts = 0
  #totalRejections = 0

  constructor(config: SsrRenderPoolConfig = {}, options: { now?: () => number } = {}) {
    this.#config = SsrRenderPool.#resolveConfig(config)
    this.#now = options.now ?? (() => Date.now())
  }

  /**
   * Normalizes the partial config into plain numbers. A `false`/`undefined`
   * timeout disables the wait ceiling; duration strings are parsed with the
   * same helper used by once-prop expiry.
   */
  static #resolveConfig(config: SsrRenderPoolConfig): ResolvedSsrRenderPoolConfig {
    let timeoutMs: number | undefined = DEFAULT_TIMEOUT_MS
    if (config.timeout === false) {
      timeoutMs = undefined
    } else if (config.timeout !== undefined) {
      timeoutMs = SsrRenderPool.#toDurationMs(config.timeout)
    }

    return {
      concurrency: SsrRenderPool.#toPositiveInt(config.concurrency, DEFAULT_CONCURRENCY),
      maxQueue: SsrRenderPool.#toPositiveInt(config.maxQueue, DEFAULT_MAX_QUEUE, 0),
      timeoutMs,
      failureThreshold: SsrRenderPool.#toPositiveInt(
        config.failureThreshold,
        DEFAULT_FAILURE_THRESHOLD
      ),
      cooldownMs: SsrRenderPool.#toDurationMs(config.cooldown ?? DEFAULT_COOLDOWN_MS),
    }
  }

  static #toPositiveInt(value: number | undefined, fallback: number, min = 1): number {
    if (value === undefined) {
      return fallback
    }
    if (!Number.isFinite(value)) {
      throw new TypeError(`SSR pool bound must be a finite number, received ${String(value)}`)
    }
    return Math.max(min, Math.floor(value))
  }

  static #toDurationMs(value: number | string): number {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0) {
        throw new TypeError(
          `SSR pool duration must be a positive number of milliseconds, received ${String(value)}`
        )
      }
      return value
    }
    const parsed = string.milliseconds.parse(value)
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new TypeError(`SSR pool duration "${value}" could not be parsed as a duration`)
    }
    return parsed
  }

  /**
   * Admits one render through the pool. The returned promise settles with the
   * render result, or rejects with the render error/timeout or an admission
   * error ({@link SsrQueueOverflowError} / {@link SsrCircuitOpenError} /
   * {@link SsrPoolClosedError}).
   */
  async run(work: () => Promise<T>): Promise<T> {
    if (this.#closed) {
      throw new SsrPoolClosedError()
    }

    const isProbe = this.#admit()

    return await new Promise<T>((resolve, reject) => {
      const entry: SsrPoolQueueEntry<T> = {
        id: this.#nextId++,
        work,
        resolve,
        reject,
        probe: isProbe,
      }
      this.#queue.push(entry)
      this.#pump()
    })
  }

  /**
   * Returns a point-in-time snapshot of pool health and counters.
   */
  getStats(): SsrRenderPoolStats {
    return {
      state: this.#state,
      active: this.#active,
      queued: this.#queue.length,
      consecutiveFailures: this.#consecutiveFailures,
      failureThreshold: this.#config.failureThreshold,
      probeInFlight: this.#probeClaimed,
      totalRenders: this.#totalRenders,
      totalTimeouts: this.#totalTimeouts,
      totalRejections: this.#totalRejections,
    }
  }

  /**
   * Closes the pool during shutdown: every request still waiting in the queue
   * is rejected immediately. In-flight renders are not aborted (JavaScript
   * cannot cancel arbitrary work) but remain bounded by their timeout. New
   * `run` calls reject with {@link SsrPoolClosedError}.
   */
  async close(): Promise<void> {
    if (this.#closed) {
      return
    }
    this.#closed = true

    const waiting = this.#queue.splice(0, this.#queue.length)
    for (const entry of waiting) {
      entry.reject(new SsrPoolClosedError())
    }
  }

  /**
   * Applies the circuit and queue bounds for a new admission. Returns `true`
   * when this admission owns the unique half-open probe.
   */
  #admit(): boolean {
    if (this.#state === 'open') {
      const elapsed = this.#now() - this.#openedAt
      if (elapsed >= this.#config.cooldownMs) {
        this.#state = 'half-open'
      } else {
        this.#totalRejections += 1
        throw new SsrCircuitOpenError('open', Math.max(0, this.#config.cooldownMs - elapsed))
      }
    }

    if (this.#state === 'half-open') {
      if (this.#probeClaimed) {
        this.#totalRejections += 1
        throw new SsrCircuitOpenError('half-open')
      }
      this.#probeClaimed = true
      return true
    }

    /**
     * The pump keeps the invariant "either a free slot exists or the queue is
     * empty", so overflow only matters once every concurrency slot is busy.
     */
    if (this.#active >= this.#config.concurrency && this.#queue.length >= this.#config.maxQueue) {
      this.#totalRejections += 1
      throw new SsrQueueOverflowError(this.#config.maxQueue)
    }

    return false
  }

  /**
   * Drains as many queued entries as the concurrency window allows.
   */
  #pump(): void {
    while (this.#active < this.#config.concurrency && this.#queue.length > 0) {
      const entry = this.#queue.shift()!
      this.#active += 1
      this.#totalRenders += 1

      void this.#execute(entry).finally(() => {
        this.#active -= 1
        this.#pump()
      })
    }
  }

  /**
   * Runs one entry under its wait ceiling and settles its outer promise exactly
   * once. The timeout and natural settlement paths are mutually exclusive via
   * `settled`; the late work of a timed-out render is detached so it can neither
   * reject unobserved nor overwrite the close-out.
   */
  async #execute(entry: SsrPoolQueueEntry<T>): Promise<void> {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutMs = this.#config.timeoutMs

    const workPromise = Promise.resolve()
      .then(() => entry.work())
      .then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason })
      )

    const timeoutPromise =
      timeoutMs === undefined
        ? undefined
        : new Promise<{ status: 'timeout' }>((resolveTimeout) => {
            timer = setTimeout(() => {
              if (settled) {
                return
              }
              settled = true
              resolveTimeout({ status: 'timeout' })
            }, timeoutMs)
          })

    try {
      const outcome = timeoutPromise
        ? await Promise.race([workPromise, timeoutPromise])
        : await workPromise

      if (outcome.status === 'timeout') {
        this.#totalTimeouts += 1
        entry.reject(new SsrRenderTimeoutError(timeoutMs as number))
        this.#recordFailure(entry)
        void workPromise.then(
          () => {},
          () => {}
        )
        return
      }

      if (outcome.status === 'fulfilled') {
        if (!settled) {
          settled = true
          if (timer) {
            clearTimeout(timer)
          }
        }
        entry.resolve(outcome.value)
        this.#recordSuccess(entry)
        return
      }

      if (timer) {
        clearTimeout(timer)
      }
      entry.reject(outcome.reason)
      this.#recordFailure(entry)
    } catch (error) {
      if (timer) {
        clearTimeout(timer)
      }
      entry.reject(error)
      this.#recordFailure(entry)
    }
  }

  /**
   * A successful render resets the consecutive-failure count. The unique
   * half-open probe closes the circuit and releases the probe claim. A late
   * success while the circuit is open does not close it — only a probe after
   * the cooldown may do that.
   */
  #recordSuccess(entry: SsrPoolQueueEntry<T>): void {
    this.#consecutiveFailures = 0
    if (entry.probe && this.#state === 'half-open') {
      this.#state = 'closed'
      this.#probeClaimed = false
    }
  }

  /**
   * Accounts for one failure. A failed half-open probe reopens the circuit for
   * a fresh cooldown; ordinary failures open it once the threshold is hit.
   */
  #recordFailure(entry: SsrPoolQueueEntry<T>): void {
    this.#consecutiveFailures += 1

    if (entry.probe && this.#state === 'half-open') {
      this.#openCircuit()
      return
    }

    if (this.#consecutiveFailures >= this.#config.failureThreshold) {
      this.#openCircuit()
    }
  }

  /**
   * Detaches the renderer: state becomes open and every request still waiting
   * in the queue is rejected with a circuit error so the queue cannot grow
   * behind a dead renderer. Callers serve the archived previous result.
   */
  #openCircuit(): void {
    this.#state = 'open'
    this.#openedAt = this.#now()
    this.#probeClaimed = false

    const waiting = this.#queue.splice(0, this.#queue.length)
    for (const entry of waiting) {
      entry.reject(new SsrCircuitOpenError('open', this.#config.cooldownMs))
    }
  }
}
