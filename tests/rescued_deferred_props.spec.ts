/*
 * @adonisjs/inertia
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { test } from '@japa/runner'
import { HttpContextFactory } from '@adonisjs/core/factories/http'

import { Inertia } from '../src/inertia.ts'
import { InertiaFactory } from '../factories/inertia_factory.ts'

/**
 * The static rescue listener is shared across instances, so reset it after every
 * test to avoid leaking a listener registered by one test into the next.
 */
test.group('Rescued deferred props', (group) => {
  group.each.teardown(() => {
    Inertia.onRescue()
  })

  test('omit a rescuable deferred prop and list its path when resolution throws', async ({
    assert,
  }) => {
    const errors: { prop: string; error: unknown }[] = []
    Inertia.onRescue((error, { prop }) => errors.push({ prop, error }))

    const inertia = new InertiaFactory<{ home: { stats?: number[] } }>()
      .partialReload('home')
      .only(['stats'])
      .create()

    const page = await inertia.page('home', {
      stats: inertia.defer(
        () => {
          throw new Error('boom')
        },
        { rescue: true }
      ),
    })

    assert.notProperty(page.props, 'stats')
    assert.deepEqual(page.rescuedProps, ['stats'])
    assert.lengthOf(errors, 1)
    assert.equal(errors[0].prop, 'stats')
    assert.equal((errors[0].error as Error).message, 'boom')
  })

  test('resolve a rescuable deferred prop normally when it succeeds', async ({ assert }) => {
    const inertia = new InertiaFactory<{ home: { stats?: number[] } }>()
      .partialReload('home')
      .only(['stats'])
      .create()

    const page = await inertia.page('home', {
      stats: inertia.defer(() => [1, 2, 3], { rescue: true }),
    })

    assert.deepEqual(page.props, { stats: [1, 2, 3] })
    assert.deepEqual(page.rescuedProps, [])
  })

  test('let errors propagate for a deferred prop that is not rescuable', async ({ assert }) => {
    const inertia = new InertiaFactory<{ home: { stats?: number[] } }>()
      .partialReload('home')
      .only(['stats'])
      .create()

    await assert.rejects(
      () =>
        inertia.page('home', {
          stats: inertia.defer(() => {
            throw new Error('boom')
          }),
        }),
      'boom'
    )
  })

  test('rescue composes with .merge()', async ({ assert }) => {
    Inertia.onRescue(() => {})

    const inertia = new InertiaFactory<{ home: { feed?: number[] } }>()
      .partialReload('home')
      .only(['feed'])
      .create()

    const page = await inertia.page('home', {
      feed: inertia
        .defer(
          () => {
            throw new Error('boom')
          },
          { rescue: true }
        )
        .merge(),
    })

    assert.notProperty(page.props, 'feed')
    assert.deepEqual(page.rescuedProps, ['feed'])
    /**
     * The merge label is still emitted (classification happens before
     * resolution); the rescued omission is treated by the client as a no-op
     * against its cached data.
     */
    assert.deepEqual(page.mergeProps, ['feed'])
  })

  test('rescue composes with .once()', async ({ assert }) => {
    Inertia.onRescue(() => {})

    const inertia = new InertiaFactory<{ home: { stats?: number[] } }>()
      .partialReload('home')
      .only(['stats'])
      .create()

    const page = await inertia.page('home', {
      stats: inertia
        .defer(
          () => {
            throw new Error('boom')
          },
          { rescue: true }
        )
        .once(),
    })

    assert.notProperty(page.props, 'stats')
    assert.deepEqual(page.rescuedProps, ['stats'])
    assert.property(page.onceProps, 'stats')
  })

  test('emit an empty rescuedProps array on a standard visit', async ({ assert }) => {
    const inertia = new InertiaFactory<{ home: { stats?: number[] } }>().create()

    const page = await inertia.page('home', {
      stats: inertia.defer(
        () => {
          throw new Error('never called on a standard visit')
        },
        { rescue: true }
      ),
    })

    assert.notProperty(page.props, 'stats')
    assert.deepEqual(page.rescuedProps, [])
    assert.deepEqual(page.deferredProps, { default: ['stats'] })
  })

  test('fall back to ctx.logger.error when no listener is registered', async ({ assert }) => {
    const logged: any[] = []
    const ctx = new HttpContextFactory().create()
    ctx.logger.error = ((...args: any[]) => {
      logged.push(args)
    }) as any

    const inertia = new InertiaFactory<{ home: { stats?: number[] } }>()
      .merge({ ctx })
      .partialReload('home')
      .only(['stats'])
      .create()

    const page = await inertia.page('home', {
      stats: inertia.defer(
        () => {
          throw new Error('boom')
        },
        { rescue: true }
      ),
    })

    assert.deepEqual(page.rescuedProps, ['stats'])
    assert.lengthOf(logged, 1)
    assert.deepInclude(logged[0][0], { err: logged[0][0].err })
    assert.match(logged[0][1], /Rescued deferred prop "stats"/)
  })
})

test.group('Rescued deferred props | defer() signature', () => {
  test('defer(fn, "group") still groups deferred props', async ({ assert }) => {
    const inertia = new InertiaFactory<{ home: { a?: number; b?: number } }>().create()

    const page = await inertia.page('home', {
      a: inertia.defer(() => 1, 'group1'),
      b: inertia.defer(() => 2, 'group1'),
    })

    assert.deepEqual(page.deferredProps, { group1: ['a', 'b'] })
  })

  test('defer(fn, { group, rescue }) groups and marks rescuable', async ({ assert }) => {
    const errors: string[] = []
    Inertia.onRescue((_error, { prop }) => errors.push(prop))

    const inertia = new InertiaFactory<{ home: { a?: number } }>()
      .partialReload('home')
      .only(['a'])
      .create()

    const page = await inertia.page('home', {
      a: inertia.defer(
        () => {
          throw new Error('boom')
        },
        { group: 'g', rescue: true }
      ),
    })

    assert.deepEqual(page.rescuedProps, ['a'])
    assert.deepEqual(errors, ['a'])

    Inertia.onRescue()
  })
})

test.group('Rescued deferred props | scheduling', (group) => {
  group.each.teardown(() => {
    Inertia.onRescue()
  })

  test('a panel past its wait ceiling closes out as a placeholder without stalling the group', async ({
    assert,
  }) => {
    const errors: { prop: string; error: unknown }[] = []
    Inertia.onRescue((error, { prop }) => errors.push({ prop, error }))

    const inertia = new InertiaFactory<{
      home: { profile?: string; orders?: string; messages?: string }
    }>()
      .merge({ config: { partialReloads: { timeout: 40 } } })
      .partialReload('home')
      .only(['profile', 'orders', 'messages'])
      .create()

    const startedAt = Date.now()
    const page = await inertia.page('home', {
      profile: inertia.defer(async () => 'profile-data'),
      orders: inertia.defer(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve('orders-data'), 200)
          })
      ),
      messages: inertia.defer(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve('messages-data'), 30)
          })
      ),
    })
    const elapsed = Date.now() - startedAt

    /**
     * The slow panel returns around the wait ceiling, not when its upstream
     * call finally settles; the panels that came back early are still present.
     */
    assert.isBelow(elapsed, 120)
    assert.deepEqual(page.props, { profile: 'profile-data', messages: 'messages-data' })
    assert.deepEqual(page.rescuedProps, ['orders'])
    assert.lengthOf(errors, 1)
    assert.equal(errors[0].prop, 'orders')
    assert.equal((errors[0].error as Error).name, 'PropTimeoutError')
  })

  test('a timed out panel is recorded exactly once when its call settles late', async ({
    assert,
  }) => {
    Inertia.onRescue(() => {})

    let slowSettled = false
    const inertia = new InertiaFactory<{ home: { orders?: string } }>()
      .merge({ config: { partialReloads: { timeout: 30 } } })
      .partialReload('home')
      .only(['orders'])
      .create()

    const page = await inertia.page('home', {
      orders: inertia.defer(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              slowSettled = true
              resolve('orders-data')
            }, 100)
          })
      ),
    })

    assert.notProperty(page.props, 'orders')
    assert.deepEqual(page.rescuedProps, ['orders'])

    /**
     * Let the underlying call finish: the late settlement must not append a
     * second rescued entry or mutate the already-built response.
     */
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.isTrue(slowSettled)
    assert.deepEqual(page.rescuedProps, ['orders'])
    assert.notProperty(page.props, 'orders')
  })

  test('the concurrency window bounds how many panels resolve at once', async ({ assert }) => {
    const active: number[] = []
    let maxActive = 0

    const track = (label: string, delay: number) => () =>
      new Promise<string>((resolve) => {
        const current = active.push(1)
        maxActive = Math.max(maxActive, current)
        setTimeout(() => {
          active.pop()
          resolve(label)
        }, delay)
      })

    const inertia = new InertiaFactory<{
      home: { a?: string; b?: string; c?: string; d?: string }
    }>()
      .merge({ config: { partialReloads: { concurrency: 2 } } })
      .partialReload('home')
      .only(['a', 'b', 'c', 'd'])
      .create()

    const page = await inertia.page('home', {
      a: inertia.defer(track('a', 30)),
      b: inertia.defer(track('b', 30)),
      c: inertia.defer(track('c', 30)),
      d: inertia.defer(track('d', 30)),
    })

    assert.equal(maxActive, 2)
    assert.deepEqual(page.props, { a: 'a', b: 'b', c: 'c', d: 'd' })
    assert.deepEqual(page.rescuedProps, [])
  })

  test('a per-prop timeout overrides the group wait ceiling', async ({ assert }) => {
    Inertia.onRescue(() => {})

    const inertia = new InertiaFactory<{ home: { fast?: string; slow?: string } }>()
      .merge({ config: { partialReloads: { timeout: 25 } } })
      .partialReload('home')
      .only(['fast', 'slow'])
      .create()

    const page = await inertia.page('home', {
      fast: inertia.defer(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve('fast-data'), 45)
          }),
        { timeout: 100 }
      ),
      slow: inertia.defer(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve('slow-data'), 100)
          }),
        { timeout: false }
      ),
    })

    /**
     * The larger per-prop ceiling lets `fast` finish, and `false` opts `slow`
     * out of the global ceiling entirely — nothing is rescued.
     */
    assert.deepEqual(page.props, { fast: 'fast-data', slow: 'slow-data' })
    assert.deepEqual(page.rescuedProps, [])
  })

  test('a non-rescuable rejection still fails the whole partial reload', async ({ assert }) => {
    const inertia = new InertiaFactory<{ home: { good?: string; bad?: string } }>()
      .merge({ config: { partialReloads: { concurrency: 1, timeout: 500 } } })
      .partialReload('home')
      .only(['good', 'bad'])
      .create()

    await assert.rejects(
      () =>
        inertia.page('home', {
          good: inertia.defer(() => 'good-data'),
          bad: inertia.defer(() => {
            throw new Error('boom')
          }),
        }),
      'boom'
    )
  })

  test('defaults stay unbounded with no wait ceiling', async ({ assert }) => {
    const active: number[] = []
    let maxActive = 0
    const track = (label: string) => () =>
      new Promise<string>((resolve) => {
        const current = active.push(1)
        maxActive = Math.max(maxActive, current)
        setTimeout(() => {
          active.pop()
          resolve(label)
        }, 20)
      })

    const inertia = new InertiaFactory<{
      home: { a?: string; b?: string; c?: string }
    }>()
      .partialReload('home')
      .only(['a', 'b', 'c'])
      .create()

    const page = await inertia.page('home', {
      a: inertia.defer(track('a')),
      b: inertia.defer(track('b')),
      c: inertia.defer(track('c')),
    })

    assert.equal(maxActive, 3)
    assert.deepEqual(page.props, { a: 'a', b: 'b', c: 'c' })
    assert.deepEqual(page.rescuedProps, [])
  })

  test('queued panels start as soon as a window slot frees up', async ({ assert }) => {
    const started: string[] = []
    const track = (label: string, delay: number) => () =>
      new Promise<string>((resolve) => {
        started.push(label)
        setTimeout(() => resolve(label), delay)
      })

    const inertia = new InertiaFactory<{
      home: { a?: string; b?: string; c?: string }
    }>()
      .merge({ config: { partialReloads: { concurrency: 1 } } })
      .partialReload('home')
      .only(['a', 'b', 'c'])
      .create()

    const page = await inertia.page('home', {
      a: inertia.defer(track('a', 15)),
      b: inertia.defer(track('b', 15)),
      c: inertia.defer(track('c', 15)),
    })

    /**
     * With a window of one, each task starts only after the previous one
     * settles, so starts follow the FIFO enqueue order.
     */
    assert.deepEqual(started, ['a', 'b', 'c'])
    assert.deepEqual(page.props, { a: 'a', b: 'b', c: 'c' })
  })

  test('a timeout frees the window slot immediately instead of waiting on the slow call', async ({
    assert,
  }) => {
    Inertia.onRescue(() => {})

    const started: string[] = []
    const inertia = new InertiaFactory<{
      home: { slow?: string; queued?: string }
    }>()
      .merge({ config: { partialReloads: { concurrency: 1, timeout: 30 } } })
      .partialReload('home')
      .only(['slow', 'queued'])
      .create()

    const startedAt = Date.now()
    const page = await inertia.page('home', {
      slow: inertia.defer(
        () =>
          new Promise((resolve) => {
            started.push('slow')
            setTimeout(() => resolve('slow-data'), 150)
          })
      ),
      queued: inertia.defer(
        () =>
          new Promise((resolve) => {
            started.push('queued')
            setTimeout(() => resolve('queued-data'), 15)
          })
      ),
    })
    const elapsed = Date.now() - startedAt

    /**
     * With a window of one, the queued panel can only start once the slow
     * panel's timeout frees the slot. That happens at the ceiling (~30ms), not
     * when the slow call settles (~150ms), so the whole response stays well
     * under the slow call's duration.
     */
    assert.deepEqual(started, ['slow', 'queued'])
    assert.isBelow(elapsed, 110)
    assert.deepEqual(page.props, { queued: 'queued-data' })
    assert.deepEqual(page.rescuedProps, ['slow'])
  })
})
