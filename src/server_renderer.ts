/*
 * @adonisjs/inertia
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { type Vite } from '@adonisjs/vite'

import debug from './debug.ts'
import { SsrRenderPool } from './ssr_render_pool.ts'
import { SsrResultArchive } from './ssr_result_archive.ts'
import { createSsrCacheKey } from './ssr_archive_utils.ts'
import type {
  PageObject,
  RenderInertiaSsrApp,
  InertiaConfig,
  SsrRenderSnapshot,
  SsrRenderPoolStats,
  SsrResultArchiveStats,
} from './types.ts'

/**
 * Server-side renderer for Inertia.js applications.
 *
 * Resolves the SSR entrypoint through `vite.loadServerModule` so the same
 * code path works in dev (Vite module runner) and in production (pre-built
 * SSR bundle on disk). The entry must be declared under `serverEntryPoints`
 * on the AdonisJS Vite plugin so it gets bundled for production.
 *
 * The renderer is shared by every request (one instance owned by
 * `InertiaManager`) and wraps the entrypoint in two cooperating resilience
 * layers:
 *
 * - a {@link SsrRenderPool} enforcing a concurrency window, a capped FIFO
 *   queue, a per-render time limit and a circuit breaker with a single
 *   cooldown probe;
 * - a {@link SsrResultArchive} keeping the last successful result keyed by
 *   page, build number and params digest, used as a fallback whenever a
 *   render is slow, fails or the pool sheds load.
 *
 * A successful render always runs through the pool and refreshes the archive.
 * On failure the archive is consulted for the exact same
 * `(page, build, params)` identity; a matching valid previous result keeps the
 * first screen alive while the renderer recovers. Entries of older builds are
 * purged, so a new package never serves stale-structure output.
 *
 * @example
 * ```typescript
 * const renderer = new ServerRenderer(config, vite)
 * const { head, body } = await renderer.render(pageObject)
 * ```
 */
export class ServerRenderer {
  /**
   * Inertia configuration object containing SSR settings
   */
  #config: InertiaConfig

  /**
   * Vite instance used to load the SSR entrypoint module
   */
  #vite: Vite

  /**
   * Shared bounded render pool (concurrency, queue, timeout, circuit).
   */
  #pool: SsrRenderPool<SsrRenderSnapshot>

  /**
   * Versioned archive of the last successful render per page/build/params.
   */
  #archive: SsrResultArchive

  constructor(config: InertiaConfig, vite: Vite) {
    this.#config = config
    this.#vite = vite

    const resilience = config.ssr.resilience ?? {}
    this.#pool = new SsrRenderPool<SsrRenderSnapshot>(resilience.pool)
    this.#archive = new SsrResultArchive(resilience.cache)
  }

  /**
   * Renders an Inertia page on the server, bounded by the render pool and
   * backed by the previous successful result when the current render cannot
   * complete in time or fails.
   *
   * @param pageObject - The Inertia page object containing component, props, and metadata
   * @returns Promise resolving to an object with rendered head and body HTML
   */
  async render(pageObject: PageObject<any>): Promise<SsrRenderSnapshot> {
    debug('rendering page through SSR entrypoint %s', this.#config.ssr.entrypoint)

    const build = String(pageObject.version ?? this.#config.assetsVersion ?? '1')
    const cacheKey = createSsrCacheKey({
      component: pageObject.component,
      build,
      params: pageObject.props,
    })

    try {
      const result = await this.#pool.run(() => this.#renderEntrypoint(pageObject))

      if (this.#archiveEnabled()) {
        this.#archive.set(cacheKey, { component: pageObject.component, build }, result)
        /**
         * The current build now has a fresh entry; every entry archived under
         * another build is residual from a previous package and must not be
         * served for the new pages.
         */
        this.#archive.pruneBuild(build)
      }

      return result
    } catch (error) {
      if (this.#archiveEnabled()) {
        const previous = this.#archive.get(cacheKey)
        if (previous) {
          debug(
            'serving archived SSR result for %s (build %s) after render failure: %O',
            pageObject.component,
            build,
            error
          )
          return previous
        }
      }

      throw error
    }
  }

  /**
   * Loads the SSR entrypoint and invokes its default export for the page.
   */
  async #renderEntrypoint(pageObject: PageObject<any>): Promise<SsrRenderSnapshot> {
    const mod = await this.#vite.loadServerModule<{ default: RenderInertiaSsrApp }>(
      this.#config.ssr.entrypoint
    )

    const result = await mod.default(pageObject)
    debug('SSR bundle %o', result)
    return { head: result.head, body: result.body }
  }

  /**
   * Returns a snapshot of the pool and archive health for observability and
   * tests.
   */
  getResilienceStats(): { pool: SsrRenderPoolStats; archive: SsrResultArchiveStats } {
    return {
      pool: this.#pool.getStats(),
      archive: this.#archive.stats(),
    }
  }

  /**
   * Gracefully closes the render pool during application shutdown: queued
   * renders are rejected and no further renders are admitted. In-flight
   * renders stay bounded by their timeout and clear their timers on settle.
   */
  async close(): Promise<void> {
    await this.#pool.close()
  }

  /**
   * The archive can be disabled explicitly; the pool bounds stay active.
   */
  #archiveEnabled(): boolean {
    return this.#config.ssr.resilience?.cache?.enabled !== false
  }
}
