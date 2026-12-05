/*
 * @adonisjs/inertia
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import string from '@poppinss/utils/string'

import { SSR_ARCHIVE_KEY_SEPARATOR, isValidSsrRenderResult } from './ssr_archive_utils.ts'
import type {
  ResolvedSsrResultArchiveConfig,
  SsrArchiveEntry,
  SsrRenderSnapshot,
  SsrResultArchiveConfig,
  SsrResultArchiveStats,
} from './types.ts'

const DEFAULT_MAX_ENTRIES = 200

/**
 * In-memory archive of the last successful SSR result per
 * `(page, build, params digest)`.
 *
 * The archive is a fallback only: successful renders always go through the
 * pool and overwrite the entry. A previous result is served solely when the
 * current render fails, times out or the pool is circuit-open/queue-full, and
 * only when all three key factors match and the stored structure is valid.
 * Entries belonging to another build are residual and are purged as soon as a
 * render of the current build is archived.
 */
export class SsrResultArchive {
  #config: ResolvedSsrResultArchiveConfig
  #now: () => number
  #entries = new Map<string, SsrArchiveEntry>()

  constructor(config: SsrResultArchiveConfig = {}, options: { now?: () => number } = {}) {
    this.#config = SsrResultArchive.resolveConfig(config)
    this.#now = options.now ?? (() => Date.now())
  }

  /**
   * Normalizes the archive config.
   */
  static resolveConfig(config: SsrResultArchiveConfig): ResolvedSsrResultArchiveConfig {
    let maxAgeMs: number | undefined
    if (config.maxAge === false) {
      maxAgeMs = undefined
    } else if (config.maxAge !== undefined) {
      maxAgeMs =
        typeof config.maxAge === 'number' ? config.maxAge : string.milliseconds.parse(config.maxAge)
      if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
        throw new TypeError(
          `SSR archive maxAge "${String(config.maxAge)}" could not be parsed as a duration`
        )
      }
    }

    return {
      maxEntries: SsrResultArchive.#toPositiveInt(config.maxEntries, DEFAULT_MAX_ENTRIES),
      maxAgeMs,
    }
  }

  static #toPositiveInt(value: number | undefined, fallback: number): number {
    if (value === undefined) {
      return fallback
    }
    if (!Number.isFinite(value)) {
      throw new TypeError(
        `SSR archive maxEntries must be a finite number, received ${String(value)}`
      )
    }
    return Math.max(1, Math.floor(value))
  }

  /**
   * Low-level writer that stores a fully formed entry as-is. It is used by
   * {@link SsrResultArchive.set} and by tests that seed legacy or malformed
   * records; reads still validate the stored result and drop bad entries.
   */
  put(entry: SsrArchiveEntry): void {
    this.#entries.set(entry.key, entry)
    this.#evictIfNeeded()
  }

  /**
   * Archives a successful render result under the composite key. Invalid
   * results are never stored. Returns the stored entry, or `undefined` when
   * the result failed validation.
   */
  set(
    key: string,
    meta: { component: string; build: string | number; digest?: string },
    result: SsrRenderSnapshot
  ): SsrArchiveEntry | undefined {
    if (!isValidSsrRenderResult(result)) {
      return undefined
    }

    const now = this.#now()
    const segments = key.split(SSR_ARCHIVE_KEY_SEPARATOR)
    const entry: SsrArchiveEntry = {
      key,
      component: meta.component,
      build: String(meta.build),
      digest: meta.digest ?? segments[2] ?? '',
      result: { head: [...result.head], body: result.body },
      savedAt: now,
      expiresAt: this.#config.maxAgeMs === undefined ? undefined : now + this.#config.maxAgeMs,
    }

    this.#entries.set(key, entry)
    this.#evictIfNeeded()
    return entry
  }

  /**
   * Returns a valid archived snapshot for the exact composite key, or
   * `undefined` on miss. Expired, key-mismatched or structurally invalid
   * entries are removed entirely ("坏了就整条不用").
   */
  get(key: string): SsrRenderSnapshot | undefined {
    const entry = this.#entries.get(key)
    if (!entry) {
      return undefined
    }

    if (entry.key !== key) {
      this.#entries.delete(key)
      return undefined
    }

    if (entry.expiresAt !== undefined && entry.expiresAt <= this.#now()) {
      this.#entries.delete(key)
      return undefined
    }

    if (!isValidSsrRenderResult(entry.result)) {
      this.#entries.delete(key)
      return undefined
    }

    return entry.result
  }

  /**
   * Returns the full stored entry after running the same validation as
   * {@link SsrResultArchive.get}.
   */
  getEntry(key: string): SsrArchiveEntry | undefined {
    const result = this.get(key)
    return result ? this.#entries.get(key) : undefined
  }

  /**
   * Removes every entry archived under a build different from `build`. This is
   * the residual cleanup that guarantees a new package never falls back to an
   * old build's result. Returns the number of purged entries.
   */
  pruneBuild(build: string | number): number {
    const currentBuild = String(build)
    let removed = 0
    for (const [key, entry] of this.#entries) {
      if (entry.build !== currentBuild) {
        this.#entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  /**
   * Removes expired entries. Returns the number of purged entries.
   */
  pruneExpired(): number {
    const now = this.#now()
    let removed = 0
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.#entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  /**
   * Removes all archived entries.
   */
  clear(): void {
    this.#entries.clear()
  }

  /**
   * Number of entries currently held (including entries that would fail
   * validation on read).
   */
  get size(): number {
    return this.#entries.size
  }

  /**
   * Observability snapshot.
   */
  stats(): SsrResultArchiveStats {
    return { size: this.#entries.size, maxEntries: this.#config.maxEntries }
  }

  /**
   * Evicts oldest entries (by `savedAt`) until the capacity bound holds.
   */
  #evictIfNeeded(): void {
    while (this.#entries.size > this.#config.maxEntries) {
      let oldestKey: string | undefined
      let oldestSavedAt = Number.POSITIVE_INFINITY
      for (const [key, entry] of this.#entries) {
        if (entry.savedAt < oldestSavedAt) {
          oldestSavedAt = entry.savedAt
          oldestKey = key
        }
      }
      if (oldestKey === undefined) {
        return
      }
      this.#entries.delete(oldestKey)
    }
  }
}
