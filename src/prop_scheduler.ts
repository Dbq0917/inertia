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
  PropResolutionConfig,
  ResolvedPropResolutionConfig,
  ScheduledResult,
  ScheduledTask,
} from './types.ts'

/**
 * Error raised when a deferred prop does not settle within its wait ceiling. It
 * is never propagated into the response: the prop closes out as a placeholder
 * (omitted from `props`, reported through `rescuedProps`), and this error is
 * handed to the rescue listener for out-of-band reporting.
 */
export class PropTimeoutError extends Error {
  constructor(
    public prop: string,
    public timeout: number
  ) {
    super(`Deferred prop "${prop}" timed out after ${timeout}ms`)
    this.name = 'PropTimeoutError'
  }
}

/**
 * Bounded, timeout-aware scheduler for a single partial-reload group.
 *
 * The group's props enter one FIFO queue and pass through a single concurrency
 * window, so a burst of panels no longer fans out every upstream call at once.
 * Each task gets its own wait ceiling: when it elapses before the prop settles,
 * the task closes out as a placeholder without waiting for the slow call, while
 * the rest of the group keeps resolving — a slow panel can never hold back data
 * that already came back. Accounting for a timed-out prop happens exactly once:
 * the late settlement is detected and swallowed.
 */
export class PropResolutionScheduler {
  #config: ResolvedPropResolutionConfig

  constructor(config: PropResolutionConfig = {}) {
    this.#config = PropResolutionScheduler.#resolveConfig(config)
  }

  /**
   * Normalizes the partial-reload config into plain numbers. A
   * `false`/`undefined` timeout disables the wait ceiling; a duration string is
   * parsed with the same helper the once-prop expiry uses, and the window is
   * clamped to a positive integer.
   */
  static #resolveConfig(config: PropResolutionConfig): ResolvedPropResolutionConfig {
    const concurrency = Math.max(1, Math.floor(config.concurrency ?? Infinity))
    let timeout: number | undefined
    if (config.timeout !== undefined && config.timeout !== false) {
      timeout =
        typeof config.timeout === 'number'
          ? config.timeout
          : string.milliseconds.parse(config.timeout)
    }

    return { concurrency, timeout }
  }

  /**
   * Resolves the effective wait ceiling for a task: the task's own ceiling
   * wins, falling back to the group default. Returns `undefined` when nothing
   * caps the wait.
   */
  #resolveTimeout(task: ScheduledTask): number | undefined {
    if (task.timeout === undefined) {
      return this.#config.timeout
    }
    if (task.timeout === false) {
      return undefined
    }
    return typeof task.timeout === 'number' ? task.timeout : string.milliseconds.parse(task.timeout)
  }

  /**
   * Runs every task through the concurrency window and returns each task's
   * outcome in the original enqueue order. Rejections (including timeouts) are
   * returned as results rather than thrown, so the caller decides which ones to
   * rescue and which ones to propagate.
   */
  async run<T>(tasks: ScheduledTask<T>[]): Promise<ScheduledResult<T>[]> {
    const results: ScheduledResult<T>[] = new Array(tasks.length)
    let nextIndex = 0
    let active = 0
    let pending = tasks.length

    if (pending === 0) {
      return results
    }

    return new Promise((resolve) => {
      const pump = () => {
        while (active < this.#config.concurrency && nextIndex < tasks.length) {
          const index = nextIndex
          const task = tasks[index]
          nextIndex += 1
          active += 1
          void this.#runTask(task).then((result) => {
            results[index] = result
            active -= 1
            pending -= 1

            if (pending === 0) {
              resolve(results)
              return
            }
            pump()
          })
        }
      }

      pump()
    })
  }

  /**
   * Runs a single task under its wait ceiling. The outcome settles at the
   * timeout tick at the latest: when the ceiling elapses first, the placeholder
   * result is returned immediately and the window slot is freed, while the
   * underlying call keeps running in the background and its late settlement is
   * discarded. The `settled` guard makes the two paths mutually exclusive, so a
   * prop is accounted for exactly once even when the call settles around the
   * timeout.
   */
  async #runTask<T>(task: ScheduledTask<T>): Promise<ScheduledResult<T>> {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutMs = this.#resolveTimeout(task)

    /**
     * The work promise starts eagerly as soon as a window slot opens. Its
     * rejection is converted into a result so it never surfaces as an
     * unhandled rejection, including when a timeout has already won the race.
     */
    const workPromise = task
      .run()
      .then<ScheduledResult<T>>((value) => {
        return { key: task.key, status: 'fulfilled', value, timedOut: false }
      })
      .catch((error): ScheduledResult<T> => {
        return { key: task.key, status: 'rejected', reason: error, timedOut: false }
      })

    const timeoutPromise =
      timeoutMs === undefined
        ? undefined
        : new Promise<PropTimeoutError>((resolveTimeout) => {
            timer = setTimeout(() => {
              if (settled) {
                return
              }
              settled = true
              resolveTimeout(new PropTimeoutError(task.key, timeoutMs))
            }, timeoutMs)
            timer.unref?.()
          })

    try {
      if (!timeoutPromise) {
        settled = true
        return await workPromise
      }

      return await Promise.race([
        workPromise.then((result) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
          }
          return result
        }),
        timeoutPromise.then<ScheduledResult<T>>((error) => {
          return { key: task.key, status: 'rejected', reason: error, timedOut: true }
        }),
      ])
    } finally {
      /**
       * Detach the late settlement of a timed-out task: it must neither reject
       * unobserved nor overwrite the placeholder accounting.
       */
      void workPromise.then(
        () => {},
        () => {}
      )
    }
  }
}
