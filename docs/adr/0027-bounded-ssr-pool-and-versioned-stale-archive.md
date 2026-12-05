# 0027 — Bounded SSR render pool with a versioned previous-result archive

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** AdonisJS core team

## Context and Problem Statement

The first screen of every Inertia page is server-rendered through the shared
`ServerRenderer`, which loads the SSR entrypoint via `vite.loadServerModule`
and invokes its default export. In production the SSR runtime behaves like a
render process: it can become slow, be restarted by a deploy or crash, and a
single report page can saturate it when a few users open heavy reports at once.

The failure modes observed around that path were:

- **One slow render stalls the whole page.** `render()` awaited the SSR call
  with no per-render ceiling of its own, so a hung render made the request wait
  until the upstream/proxy timeout and the visitor saw a white screen.
- **Restart windows white-screened every page.** While the render runtime was
  down for tens of seconds, the previous build's rendered HTML was still usable
  but nothing kept or served it.
- **The request queue was unbounded.** Concurrent reports filled the render
  capacity and every additional request queued behind the others with no upper
  bound, so backlog grew without limit and latency compounded.
- **New packages served old render results.** A deploy changed the page/prop
  field structure, but previously rendered output remained in memory/caches
  keyed without the build number, so old-structure HTML was matched against new
  pages.
- **A killed render runtime kept receiving traffic.** Health state lived inside
  the render runtime itself; when it was killed the state was lost, timers and
  handles were not released, and the process-facing wrapper kept forwarding
  requests into a dead renderer.

The required behaviour: one slow render must not drag down a page; the previous
result must carry the page while the renderer recovers; the queue must have a
floor; a new build must never serve old results and residual entries must be
cleaned; and after a renderer failure traffic must stop flowing into it until a
single probe proves recovery.

## Decision Drivers

- Bounds must be active by default, not opt-in: leaving `Infinity` concurrency
  and no timeout reproduces the outage for every application that does not
  read the docs.
- The fallback identity must be exactly `(page component, build number, params
  digest)`; all three must match before a previous result is reused, and a
  structurally invalid entry is discarded wholesale.
- Recovery probing must be exclusive: at most one probe may be in flight after
  a cooldown.
- Health/queue state must live in the request-serving process (the shared
  `ServerRenderer` owned by `InertiaManager`), not inside the render runtime
  that can die.
- Happy-path rendering and the `render(pageObject): { head, body }` contract
  must remain unchanged; the archive is a fallback, never a read-through cache.

## Considered Options

- **Add a `Promise.race` timeout around the existing call only** — caps wait
  time but provides no concurrency window, no queue bound and no health state;
  a dead renderer is still hit by every request.
- **Put a generic cache in front of every render (stale-while-revalidate)** —
  removes wait time for repeated pages but would serve cached HTML even for
  successful fresh renders, changes response semantics, and needs explicit
  build isolation and corruption handling anyway.
- **Spawn and supervise real worker processes** — matches the "render process"
  wording literally but cannot run through `vite.loadServerModule` (the dev
  module runner and the production bundle are loaded in the Adonis process),
  would duplicate module loading and complicate the Japa/Vite test harness;
  the bounded pool already models the finite render capacity.
- **A dedicated bounded pool plus a versioned archive inside `ServerRenderer`**
  — one place owns admission, concurrency, timeouts, circuit state and
  fallback storage; the underlying entrypoint call stays the only render
  mechanism. Chosen.

## Decision Outcome

Two cooperating layers were added around the existing entrypoint call.

### `SsrRenderPool` (`src/ssr_render_pool.ts`)

A generic, single-instance admission pool used by the shared `ServerRenderer`:

- **Concurrency window** (`ssr.resilience.pool.concurrency`, default `4`): at
  most N renders run at once; others wait in one FIFO queue.
- **Bounded queue** (`maxQueue`, default `100`): once all slots are busy and
  the waiting queue is full, new admissions reject with
  `SsrQueueOverflowError` instead of accumulating. Total outstanding work is
  bounded by `concurrency + maxQueue`.
- **Per-render time ceiling** (`timeout`, default `10_000ms`, duration string
  or `false`): the task races its work against a timer; on timeout it settles
  with `SsrRenderTimeoutError` and frees its slot immediately. The underlying
  promise is detached and its late settlement is observed-and-discarded; the
  `settled` guard makes timeout and natural settlement mutually exclusive.
  Every timer is cleared on settlement, so no handles leak.
- **Circuit breaker** (`failureThreshold`, default `3`; `cooldown`, default
  `10_000ms`): consecutive failures (including timeouts) open the circuit,
  reject admissions fast with `SsrCircuitOpenError` and immediately reject all
  requests still waiting in the queue (they fall back to the archive). After
  the cooldown the pool moves to half-open and claims **exactly one probe**;
  the probe claim is taken at admission, so a probe waiting for a free slot
  still excludes a second probe. A successful probe closes the circuit and
  resets the failure count; a failed probe reopens it with a fresh cooldown.
  A late success while open does not close the circuit.
- `getStats()` exposes state, active/queued counts, failures and counters;
  `close()` rejects queued renders and blocks new admissions on shutdown.

### `SsrResultArchive` (`src/ssr_result_archive.ts`)

An in-memory archive of the last successful `{ head, body }` per identity:

- **Key** = `component` + NUL + `String(pageObject.version)` (the build number
  from the asset-version resolver / explicit `assetsVersion`) + NUL + sha256 of
  a canonical, key-sorted serialization of `pageObject.props` (the params
  digest). Key order of props does not change the digest.
- **Write-through**: every successful pool render is validated
  (`head: string[]`, `body: string`) and stored; the head array is cloned.
- **Fallback read**: when the pool rejects (render error, timeout,
  circuit-open, queue-overflow, closed), `ServerRenderer` looks up the exact
  key; a valid entry is returned as `{ head, body }`. Misses or invalid
  entries rethrow the original error. Expired (optional `maxAge`),
  key-mismatched or structurally invalid entries are deleted on read — a bad
  record is never used ("坏了就整条不用").
- **Build isolation and residual cleanup**: the build segment makes old-build
  entries unmatchable for new pages; after archiving a successful render of
  the current build the archive calls `pruneBuild(build)`, deleting every
  entry written under another build. Capacity is bounded by `maxEntries`
  (default `200`) with oldest-entry eviction; optional `maxAge` TTL is
  supported.
- `ssr.resilience.cache.enabled: false` disables archive reads/writes while
  keeping the pool bounds.

### Wiring and lifecycle

`ServerRenderer` owns one pool and one archive for its lifetime.
`InertiaManager` already creates a single shared `ServerRenderer` per process
and hands it to every per-request `Inertia`, so queue, circuit and archive
state are cross-request and survive individual render failures.
`InertiaManager.shutdown()` / `InertiaProvider.shutdown()` close the pool on
graceful stop. Configuration is typed under `InertiaConfig.ssr.resilience` and
normalized with the same duration-string helper used by once-prop expiry.

## Consequences

- **Good:** a slow render is capped and never blocks the response past its
  ceiling; during a restart/crash the identical previous result keeps the page
  alive; overload sheds at a hard queue bound with fast rejection + stale
  fallback; deploys invalidate old output by build identity and purge
  residuals; a dead renderer receives no traffic while open and recovery is
  gated by a single exclusive probe; timers and queue entries are settled and
  the pool closes on shutdown.
- **Good:** defaults are conservative and active, so the guarantees apply
  without application configuration; the happy path still invokes the SSR
  entrypoint on every request and returns the same `{ head, body }` shape.
- **Neutral:** timeouts do not cancel the underlying render promise
  (JavaScript cannot abort arbitrary work); a timed-out call runs detached
  until it settles and its result is ignored, matching the scheduler pattern
  in the partial-reload path. Applications that need cancellation should pass
  an `AbortSignal` into their own data loading.
- **Neutral:** the archive is per-process memory (consistent with the adapter's
  in-process Vite module runner); multi-process deployments each keep their own
  last result, which is sufficient for restart fallback because every process
  served the previous build before the deploy.

## More Information

- Source: `src/ssr_render_pool.ts` (`SsrRenderPool` and the
  `SsrQueueOverflowError` / `SsrCircuitOpenError` / `SsrRenderTimeoutError` /
  `SsrPoolClosedError` types), `src/ssr_result_archive.ts`
  (`SsrResultArchive`, `createSsrCacheKey`, `hashSsrParams`,
  `isValidSsrRenderResult`), `src/server_renderer.ts` (composition and
  fallback), `src/types.ts` (`SsrResilienceConfig`),
  `src/inertia_manager.ts` and `providers/inertia_provider.ts` (shutdown).
- Tests: `tests/ssr_resilience.spec.ts` (window/queue/timeout/circuit/probe
  interleavings, keying, validation, build purge, eviction, TTL and
  `ServerRenderer` fallback scenarios) and the added case in the existing
  `Inertia | Ssr` group of `tests/inertia.spec.ts`
  ("falls back to the archived previous render and never reuses another build").
- Related: [ADR 0010](0010-ssr-separate-bundle-per-page-optin.md) (SSR bundle
  entrypoint), [ADR 0006](0006-asset-versioning-via-manifest-hash.md) (the
  build number used as the cache key), [ADR 0004](0004-per-request-instance-via-manager.md)
  (the shared manager owning the renderer).
