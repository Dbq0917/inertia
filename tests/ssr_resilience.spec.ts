/*
 * @adonisjs/inertia
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { test } from '@japa/runner'

import { defineConfig } from '../src/define_config.js'
import { ServerRenderer } from '../src/server_renderer.ts'
import {
  SsrRenderPool,
  SsrQueueOverflowError,
  SsrCircuitOpenError,
  SsrRenderTimeoutError,
  SsrPoolClosedError,
} from '../src/ssr_render_pool.ts'
import { SsrResultArchive } from '../src/ssr_result_archive.ts'
import {
  createSsrCacheKey,
  hashSsrParams,
  isValidSsrRenderResult,
} from '../src/ssr_archive_utils.ts'
import type { SsrRenderSnapshot } from '../src/types.ts'
import {
  createDeferred as deferred,
  createFakeSsrVite as fakeVite,
  createSsrPageObject as pageObject,
  ssrGoodResult as goodResult,
} from './helpers.js'

test.group('SsrRenderPool', () => {
  test('runs tasks through the concurrency window and settles all of them', async ({ assert }) => {
    let active = 0
    let maxActive = 0
    const pool = new SsrRenderPool<string>({ concurrency: 2, timeout: 5_000 })

    const runTask = (label: string, delay: number) =>
      pool.run(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, delay))
        active -= 1
        return label
      })

    const results = await Promise.all([runTask('a', 20), runTask('b', 10), runTask('c', 10)])

    assert.deepEqual(results.sort(), ['a', 'b', 'c'])
    assert.equal(maxActive, 2)
    assert.equal(pool.getStats().totalRenders, 3)
    assert.equal(pool.getStats().active, 0)
    assert.equal(pool.getStats().queued, 0)
  })

  test('rejects requests beyond the bounded queue instead of growing it without limit', async ({
    assert,
  }) => {
    const gate = deferred<string>()
    const pool = new SsrRenderPool<string>({ concurrency: 1, maxQueue: 2, timeout: 5_000 })

    const first = pool.run(() => gate.promise)
    await new Promise((resolve) => setTimeout(resolve, 5))

    const second = pool.run(() => Promise.resolve('second'))
    const third = pool.run(() => Promise.resolve('third'))

    const overflowError = await pool.run(() => Promise.resolve('fourth')).catch((error) => error)
    assert.instanceOf(overflowError, SsrQueueOverflowError)
    assert.equal((overflowError as SsrQueueOverflowError).maxQueue, 2)
    assert.equal(pool.getStats().queued, 2)
    assert.equal(pool.getStats().totalRejections, 1)

    gate.resolve('first')
    assert.equal(await first, 'first')
    assert.equal(await second, 'second')
    assert.equal(await third, 'third')
    assert.equal(pool.getStats().queued, 0)
  })

  test('closes a slow render at its time ceiling and frees the slot immediately', async ({
    assert,
  }) => {
    const pool = new SsrRenderPool<string>({ concurrency: 1, timeout: 40 })

    const slow = pool.run(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200))
    )

    const timeoutError = await slow.catch((error) => error)
    assert.instanceOf(timeoutError, SsrRenderTimeoutError)
    assert.equal((timeoutError as SsrRenderTimeoutError).timeoutMs, 40)

    /**
     * The slot is freed at the timeout tick even though the slow call is
     * still running in the background.
     */
    const fast = await pool.run(() => Promise.resolve('fast'))
    assert.equal(fast, 'fast')
    assert.equal(pool.getStats().totalTimeouts, 1)

    await new Promise((resolve) => setTimeout(resolve, 220))
  })

  test('opens the circuit after consecutive failures and drains queued waiters', async ({
    assert,
  }) => {
    const pool = new SsrRenderPool<string>({
      concurrency: 1,
      maxQueue: 10,
      failureThreshold: 1,
      cooldown: 60_000,
      timeout: 5_000,
    })

    const dying = pool.run(
      () =>
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('renderer killed')), 20)
        )
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    const waiting = pool.run(() => Promise.resolve('queued'))

    await assert.rejects(() => dying, 'renderer killed')
    const drainedError = await waiting.catch((error) => error)
    assert.instanceOf(drainedError, SsrCircuitOpenError)
    assert.equal((drainedError as SsrCircuitOpenError).state, 'open')

    const rejected = await pool.run(() => Promise.resolve('nope')).catch((error) => error)
    assert.instanceOf(rejected, SsrCircuitOpenError)
    assert.equal(pool.getStats().state, 'open')
  })

  test('admits exactly one probe after cooldown and closes on its success', async ({ assert }) => {
    let clock = 0
    const pool = new SsrRenderPool<string>(
      { failureThreshold: 1, cooldown: 100, timeout: 5_000 },
      { now: () => clock }
    )

    await assert.rejects(() => pool.run(() => Promise.reject(new Error('boom'))), 'boom')
    assert.equal(pool.getStats().state, 'open')

    /**
     * Cooldown has not elapsed on the injected clock.
     */
    const tooEarly = await pool.run(() => Promise.resolve('x')).catch((error) => error)
    assert.instanceOf(tooEarly, SsrCircuitOpenError)

    clock = 1_000
    const probe = pool.run(() => Promise.resolve('probe-ok'))
    const secondProbe = await pool.run(() => Promise.resolve('probe-2')).catch((error) => error)

    assert.instanceOf(secondProbe, SsrCircuitOpenError)
    assert.equal((secondProbe as SsrCircuitOpenError).state, 'half-open')
    assert.equal(pool.getStats().probeInFlight, true)

    assert.equal(await probe, 'probe-ok')
    assert.equal(pool.getStats().state, 'closed')
    assert.equal(pool.getStats().probeInFlight, false)
    assert.equal(await pool.run(() => Promise.resolve('after-close')), 'after-close')
  })

  test('reopens the circuit when the single probe fails and retries after a fresh cooldown', async ({
    assert,
  }) => {
    let clock = 0
    const pool = new SsrRenderPool<string>(
      { failureThreshold: 1, cooldown: 100, timeout: 5_000 },
      { now: () => clock }
    )

    await assert.rejects(() => pool.run(() => Promise.reject(new Error('first'))), 'first')

    clock = 1_000
    const probeError = await pool
      .run(() => Promise.reject(new Error('probe still dead')))
      .catch((error) => error)
    assert.equal((probeError as Error).message, 'probe still dead')
    assert.equal(pool.getStats().state, 'open')

    /**
     * The failed probe reset the cooldown clock; the next admission is still open.
     */
    const immediate = await pool.run(() => Promise.resolve('x')).catch((error) => error)
    assert.instanceOf(immediate, SsrCircuitOpenError)

    clock = 2_000
    const recovery = await pool.run(() => Promise.resolve('recovered'))
    assert.equal(recovery, 'recovered')
    assert.equal(pool.getStats().state, 'closed')
  })

  test('close rejects queued and subsequent renders', async ({ assert }) => {
    const gate = deferred<string>()
    const pool = new SsrRenderPool<string>({ concurrency: 1, timeout: 5_000 })

    const active = pool.run(() => gate.promise)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const queued = pool.run(() => Promise.resolve('queued'))

    await pool.close()

    const queuedError = await queued.catch((error) => error)
    assert.instanceOf(queuedError, SsrPoolClosedError)
    const newError = await pool.run(() => Promise.resolve('new')).catch((error) => error)
    assert.instanceOf(newError, SsrPoolClosedError)

    gate.resolve('active-done')
    assert.equal(await active, 'active-done')
  })
})

test.group('SsrResultArchive', () => {
  test('derives distinct keys from page, build and canonical params digest', async ({ assert }) => {
    const keyA = createSsrCacheKey({
      component: 'reports/index',
      build: 'b1',
      params: { range: '7d', page: 1 },
    })
    const keySame = createSsrCacheKey({
      component: 'reports/index',
      build: 'b1',
      params: { page: 1, range: '7d' },
    })
    const keyOtherParams = createSsrCacheKey({
      component: 'reports/index',
      build: 'b1',
      params: { range: '30d' },
    })
    const keyOtherBuild = createSsrCacheKey({
      component: 'reports/index',
      build: 'b2',
      params: { range: '7d' },
    })
    const keyOtherPage = createSsrCacheKey({
      component: 'reports/show',
      build: 'b1',
      params: { range: '7d' },
    })

    assert.equal(keyA, keySame)
    assert.notEqual(keyA, keyOtherParams)
    assert.notEqual(keyA, keyOtherBuild)
    assert.notEqual(keyA, keyOtherPage)
    assert.equal(hashSsrParams({ a: 1, b: 2 }), hashSsrParams({ b: 2, a: 1 }))
  })

  test('stores valid snapshots and returns them by key', async ({ assert }) => {
    const archive = new SsrResultArchive()
    const key = createSsrCacheKey({ component: 'home', build: '1', params: {} })
    const snapshot: SsrRenderSnapshot = { head: ['<title>Home</title>'], body: '<div>home</div>' }
    const stored = archive.set(key, { component: 'home', build: '1' }, snapshot)

    assert.isDefined(stored)
    const hit = archive.get(key)
    assert.deepEqual(hit, snapshot)
    assert.equal(archive.size, 1)

    snapshot.head.push('mutated-by-caller')
    assert.notInclude(archive.get(key)!.head, 'mutated-by-caller')
  })

  test('discards a corrupt or mismatched entry entirely on read', async ({ assert }) => {
    const archive = new SsrResultArchive()
    archive.put({
      key: 'corrupt-key',
      component: 'home',
      build: '1',
      digest: 'd',
      result: { head: 'not-an-array' as unknown as string[], body: 123 as unknown as string },
      savedAt: 1,
    })

    assert.isUndefined(archive.get('corrupt-key'))
    assert.equal(archive.size, 0)
    assert.isFalse(isValidSsrRenderResult({ head: ['ok'], body: 42 }))
    assert.isTrue(isValidSsrRenderResult(goodResult))
  })

  test('purges entries of other builds so old results cannot back new pages', async ({
    assert,
  }) => {
    const archive = new SsrResultArchive()
    const oldKey = createSsrCacheKey({
      component: 'reports/index',
      build: 'build-1',
      params: { id: 1 },
    })
    const newKey = createSsrCacheKey({
      component: 'reports/index',
      build: 'build-2',
      params: { id: 1 },
    })
    archive.set(oldKey, { component: 'reports/index', build: 'build-1' }, { head: [], body: 'old' })
    archive.set(newKey, { component: 'reports/index', build: 'build-2' }, { head: [], body: 'new' })

    assert.equal(archive.pruneBuild('build-2'), 1)
    assert.isUndefined(archive.get(oldKey))
    assert.deepEqual(archive.get(newKey), { head: [], body: 'new' })
  })

  test('evicts the oldest entries when the capacity bound is reached', async ({ assert }) => {
    const archive = new SsrResultArchive({ maxEntries: 2 })
    archive.put({
      key: 'k1',
      component: 'p',
      build: 'b',
      digest: 'd1',
      result: goodResult,
      savedAt: 1,
    })
    archive.put({
      key: 'k2',
      component: 'p',
      build: 'b',
      digest: 'd2',
      result: goodResult,
      savedAt: 2,
    })
    archive.put({
      key: 'k3',
      component: 'p',
      build: 'b',
      digest: 'd3',
      result: goodResult,
      savedAt: 3,
    })

    assert.equal(archive.size, 2)
    assert.isUndefined(archive.get('k1'))
    assert.isDefined(archive.get('k2'))
    assert.isDefined(archive.get('k3'))
  })

  test('expires entries past maxAge', async ({ assert }) => {
    let clock = 0
    const archive = new SsrResultArchive({ maxAge: 1_000 }, { now: () => clock })
    const key = createSsrCacheKey({ component: 'home', build: '1', params: {} })
    archive.set(key, { component: 'home', build: '1' }, goodResult)

    clock = 500
    assert.isDefined(archive.get(key))
    clock = 1_001
    assert.isUndefined(archive.get(key))
    assert.equal(archive.size, 0)
  })
})

test.group('ServerRenderer | SSR resilience', () => {
  test('renders through the pool and archives each successful result', async ({ assert }) => {
    let calls = 0
    const vite = fakeVite(async () => {
      calls += 1
      return goodResult
    })
    const renderer = new ServerRenderer(
      defineConfig({ ssr: { enabled: true, entrypoint: 'ssr.tsx' } }),
      vite
    )

    const page = pageObject()
    const first = await renderer.render(page as any)
    const second = await renderer.render(page as any)

    assert.deepEqual(first, goodResult)
    assert.deepEqual(second, goodResult)
    assert.equal(calls, 2)
    assert.equal(renderer.getResilienceStats().pool.state, 'closed')
    assert.equal(renderer.getResilienceStats().archive.size, 1)
  })

  test('serves the archived previous result when the renderer dies and keeps shedding traffic', async ({
    assert,
  }) => {
    let calls = 0
    let renderImpl: (page: any) => Promise<SsrRenderSnapshot> = async () => {
      calls += 1
      return { head: ['<title>Reports</title>'], body: 'last-good-html' }
    }
    const vite = fakeVite((page) => renderImpl(page))
    const config = defineConfig({
      ssr: {
        enabled: true,
        entrypoint: 'ssr.tsx',
        resilience: { pool: { failureThreshold: 1, cooldown: 60_000, timeout: 2_000 } },
      },
    })
    const renderer = new ServerRenderer(config, vite)
    const page = pageObject()

    const previous = await renderer.render(page as any)
    assert.equal(previous.body, 'last-good-html')

    renderImpl = async () => {
      calls += 1
      throw new Error('render process killed')
    }

    /**
     * First failure opens the circuit; the archive still answers the page.
     */
    const fallback = await renderer.render(page as any)
    assert.equal(fallback.body, 'last-good-html')

    /**
     * While the circuit is open the pool rejects before invoking the dead
     * renderer again; the archive keeps serving.
     */
    const fallbackWhileOpen = await renderer.render(page as any)
    assert.equal(fallbackWhileOpen.body, 'last-good-html')
    assert.equal(calls, 2)
    assert.equal(renderer.getResilienceStats().pool.state, 'open')
  })

  test('times out a slow render and falls back to the archived result', async ({ assert }) => {
    let renderImpl: (page: any) => Promise<SsrRenderSnapshot> = async () => ({
      head: [],
      body: 'fast-archive',
    })
    const vite = fakeVite((page) => renderImpl(page))
    const config = defineConfig({
      ssr: { enabled: true, entrypoint: 'ssr.tsx', resilience: { pool: { timeout: 40 } } },
    })
    const renderer = new ServerRenderer(config, vite)
    const page = pageObject()

    const archived = await renderer.render(page as any)
    assert.equal(archived.body, 'fast-archive')

    renderImpl = () =>
      new Promise<SsrRenderSnapshot>((resolve) =>
        setTimeout(() => resolve({ head: [], body: 'too-slow' }), 200)
      )

    const startedAt = Date.now()
    const fallback = await renderer.render(page as any)
    const elapsed = Date.now() - startedAt

    assert.equal(fallback.body, 'fast-archive')
    assert.isBelow(elapsed, 150)
    assert.equal(renderer.getResilienceStats().pool.totalTimeouts, 1)
  })

  test('does not use an archive entry whose page, build or params differ', async ({ assert }) => {
    let renderImpl: (page: any) => Promise<SsrRenderSnapshot> = async (page) => ({
      head: [],
      body: `html-for-${page.version}-${JSON.stringify(page.props)}`,
    })
    const vite = fakeVite((page) => renderImpl(page))
    const renderer = new ServerRenderer(
      defineConfig({ ssr: { enabled: true, entrypoint: 'ssr.tsx' } }),
      vite
    )

    const buildOne = pageObject({ version: 'build-1', props: { range: '7d' } })
    const buildOneResult = await renderer.render(buildOne as any)
    assert.equal(buildOneResult.body, 'html-for-build-1-{"range":"7d"}')

    renderImpl = async () => {
      throw new Error('renderer down')
    }

    /**
     * Same page/params but a new build: the old entry must not back the new page.
     */
    const buildTwo = pageObject({ version: 'build-2', props: { range: '7d' } })
    await assert.rejects(() => renderer.render(buildTwo as any), 'renderer down')

    /**
     * Different params on the same build also miss the archive.
     */
    const otherParams = pageObject({ version: 'build-1', props: { range: '30d' } })
    await assert.rejects(() => renderer.render(otherParams as any), 'renderer down')

    /**
     * A successful new-build render refreshes the archive and purges the
     * residual build-1 entry.
     */
    renderImpl = async (page) => ({ head: [], body: `new-html-${page.version}` })
    const refreshed = await renderer.render(buildTwo as any)
    assert.equal(refreshed.body, 'new-html-build-2')
    assert.equal(renderer.getResilienceStats().archive.size, 1)

    renderImpl = async () => {
      throw new Error('renderer down again')
    }
    const recoveredFallback = await renderer.render(buildTwo as any)
    assert.equal(recoveredFallback.body, 'new-html-build-2')
  })

  test('rejects with the original error when no previous result is archived', async ({
    assert,
  }) => {
    const vite = fakeVite(async () => {
      throw new Error('nothing rendered')
    })
    const renderer = new ServerRenderer(
      defineConfig({ ssr: { enabled: true, entrypoint: 'ssr.tsx' } }),
      vite
    )

    await assert.rejects(() => renderer.render(pageObject() as any), 'nothing rendered')
  })

  test('serves an archived result when the bounded queue overflows', async ({ assert }) => {
    const gate = deferred<SsrRenderSnapshot>()
    let renderImpl: (page: any) => Promise<SsrRenderSnapshot> = () => gate.promise
    const vite = fakeVite((page) => renderImpl(page))
    const config = defineConfig({
      ssr: {
        enabled: true,
        entrypoint: 'ssr.tsx',
        resilience: { pool: { concurrency: 1, maxQueue: 1, timeout: 5_000 } },
      },
    })
    const renderer = new ServerRenderer(config, vite)
    const page = pageObject()

    /**
     * Seed the archive with a known-good result for this exact key.
     */
    renderImpl = async () => ({ head: [], body: 'seed-good' })
    const seeded = await renderer.render(page as any)
    assert.equal(seeded.body, 'seed-good')

    /**
     * Now block the single slot and fill the one waiting place.
     */
    renderImpl = () => gate.promise
    const inFlight = renderer.render(page as any)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const queued = renderer.render(page as any)
    await new Promise((resolve) => setTimeout(resolve, 10))

    const overflowed = await renderer.render(page as any)
    assert.equal(overflowed.body, 'seed-good')
    assert.equal(renderer.getResilienceStats().pool.totalRejections, 1)

    gate.resolve({ head: [], body: 'fresh-after-release' })
    const inFlightResult = await inFlight
    const queuedResult = await queued
    assert.equal(inFlightResult.body, 'fresh-after-release')
    assert.equal(queuedResult.body, 'fresh-after-release')
  })
})
