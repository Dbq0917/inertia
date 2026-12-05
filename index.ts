/*
 * @adonisjs/inertia
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

export { Inertia } from './src/inertia.ts'
export * as symbols from './src/symbols.ts'
export { InertiaHeaders } from './src/headers.ts'
export { indexPages } from './src/index_pages.ts'
export { defineConfig } from './src/define_config.js'
export { InertiaManager } from './src/inertia_manager.ts'
export { ServerRenderer } from './src/server_renderer.ts'
export {
  SsrRenderPool,
  SsrQueueOverflowError,
  SsrCircuitOpenError,
  SsrRenderTimeoutError,
  SsrPoolClosedError,
} from './src/ssr_render_pool.ts'
export { SsrResultArchive } from './src/ssr_result_archive.ts'
export {
  createSsrCacheKey,
  hashSsrParams,
  stableStringify,
  isValidSsrRenderResult,
  SSR_ARCHIVE_KEY_SEPARATOR,
} from './src/ssr_archive_utils.ts'
export type {
  SsrCircuitState,
  SsrRenderPoolConfig,
  ResolvedSsrRenderPoolConfig,
  SsrRenderPoolStats,
  SsrPoolQueueEntry,
  SsrRenderSnapshot,
  SsrArchiveKeyInput,
  SsrArchiveEntry,
  SsrResultArchiveConfig,
  ResolvedSsrResultArchiveConfig,
  SsrResultArchiveStats,
  SsrResilienceConfig,
} from './src/types.ts'
