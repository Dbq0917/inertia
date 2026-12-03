# 0026 — Bounded partial-reload scheduling

- **Status:** Accepted
- **Date:** 2026-12-04
- **Deciders:** AdonisJS core team

## Context and Problem Statement

The personal-center shell renders first; the profile, orders and messages
panels are deferred props batched into one group and back-filled by a single
partial reload. `buildPartialRequestProps` resolved every cherry-picked prop
through an unbounded `Promise.all`, which had two failure modes:

- **Upstream fan-out.** All panels fired at once, so a group of a dozen panels
  instantly put a dozen concurrent calls onto the same upstream.
- **One slow panel stalls the whole response.** `Promise.all` only settles when
  every prop settles. A single hanging upstream kept the entire partial
  response pending — the skeleton kept spinning and the panels that had already
  resolved were unreachable, because nothing was written to the response until
  the slowest call returned.

The requirements: reuse one request queue and one concurrency window per group,
give every panel a wait ceiling past which it closes out as a placeholder, make
the skipped panels visible in the response and account for them, guarantee a
slow panel never holds back data that already came back, and never account for
the same panel twice when its call settles after the timeout.

## Decision Drivers

- Slow panels must not delay already-resolved data; the response settles at the
  wait ceiling at the latest, not at the slowest call.
- Skipped panels must be visible on the wire using an existing v3 field rather
  than inventing a new one.
- Opt-in bounds with defaults that preserve the historical unbounded behavior.
- Exactly-once accounting regardless of how the timeout and the late call
  interleave.

## Considered Options

- **Keep `Promise.all` and only add a global timeout race** — bounds total wait
  time but provides no concurrency window, and a single timeout would either
  rescue the whole batch or leave which panel failed ambiguous.
- **Per-prop `Promise.race` without a queue** — adds wait ceilings but still
  fans out every call at once, leaving the fan-out problem unsolved.
- **A dedicated scheduler owning one FIFO queue, one concurrency window, and a
  per-task timeout** — addresses both failure modes in one place and keeps the
  prop builder focused on classification and serialization.

## Decision Outcome

Chosen: a dedicated `PropResolutionScheduler`
([`src/prop_scheduler.ts`](../../src/prop_scheduler.ts)) used only by the
partial-reload builder. Standard visits never resolve deferred props, so their
builder is untouched.

### One queue and one window per group

A partial reload constructs exactly one scheduler and hands it every
`UnpackEntry`. Tasks enter a FIFO queue and pass through a single concurrency
window (`partialReloads.concurrency`, default `Infinity`): at most N props
resolve at once and the rest wait for a freed slot. Because one group is one
partial request serviced by one scheduler, the queue and window are reused
across all the panels the group batches — no cross-request registry is needed.

### Per-panel wait ceiling

Each task carries an optional timeout resolved as: the prop's own
`defer(fn, { timeout })`, else the group/global `partialReloads.timeout`, else
no ceiling. Durations accept milliseconds or a duration string (parsed through
the same `@poppinss/utils/string` helper used by once-prop expiry); `false`
opts a prop out of a configured ceiling.

The task races the work against its ceiling. On timeout the task settles
**immediately** with a `PropTimeoutError` result and frees its window slot, so
the group never waits on the slow call. The underlying call keeps running in
the background and its late settlement is detached and discarded.

### Placeholder close-out reuses `rescuedProps`

A timed-out prop is omitted from `props` (never emitted as `null`) and its path
is pushed to `rescuedProps`, with the `PropTimeoutError` collected in
`rescuedErrors` and reported through the existing `Inertia.onRescue` listener
(logger fallback). This reuses the v3 `<Deferred>` rescue contract from
[ADR 0018](0018-rescued-deferred-props.md): an omitted prop listed in
`rescuedProps` renders its rescue slot instead of an endless skeleton. Timeout
close-out therefore applies whether or not the prop also set `rescue: true` —
`rescue` still only governs thrown errors, while the wait ceiling is an
independent bound. No new wire field is introduced.

### Exactly-once accounting

A `settled` guard makes the timeout path and the natural fulfillment/rejection
path mutually exclusive inside the scheduler, and the late work promise is
detached in a `finally` so it can neither reject unobserved nor overwrite the
placeholder. The builder records a rescued key once from the scheduler's
single result per task — a panel that settles after its timeout cannot be
counted twice.

### Preserved error semantics

Non-rescuable rejections keep their historical behavior and fail the whole
partial reload: the scheduler returns rejections as results rather than
throwing, and the builder rethrows the first non-timeout rejection. Rescuable
errors (`rescue: true`) are still swallowed inside the task and recorded once.

## Consequences

- **Good:** upstream fan-out is bounded by one window per group, and the
  response is bounded by the per-panel ceiling instead of the slowest call.
- **Good:** already-resolved panels are always delivered; skipped panels remain
  visible through `rescuedProps` with out-of-band error reporting.
- **Good:** defaults (`concurrency: Infinity`, no timeout) are byte-for-byte
  the old behavior, so adoption is opt-in and non-breaking.
- **Neutral:** a timed-out upstream call is not cancelled — JavaScript cannot
  abort an arbitrary promise — it merely runs detached and its result is
  ignored. Apps that need cancellation should pass an `AbortSignal` into their
  own `compute` closure.
- **Neutral:** the bounds live on the partial-reload path only; standard visits
  keep their existing builder.

## More Information

- Source: `src/prop_scheduler.ts` (`PropResolutionScheduler`,
  `PropTimeoutError`, `resolvePropResolutionConfig`), `src/props.ts`
  (`defer` timeout option, the scheduler-driven resolution in
  `buildPartialRequestProps`), `src/types.ts` (`DeferOptions.timeout`,
  `DeferProp.timeout`, `UnpackEntry.timeout`,
  `InertiaConfig.partialReloads`), `src/inertia.ts` (config threading)
- Tests: `tests/rescued_deferred_props.spec.ts` ("Rescued deferred props |
  scheduling" — timeout close-out, concurrency window, exactly-once late
  settlement, per-prop override, error propagation, defaults)
- Related: [ADR 0018](0018-rescued-deferred-props.md) (the `rescuedProps`
  contract this close-out reuses)
