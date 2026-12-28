# Graceful Conversation eviction after operator review

2026-12-27 · [#1132](https://github.com/chester-hill-solutions/cf-opencode/issues/1132) ·
Synthetic offline Worker tests on `ef1b1b9a` ([#1133](https://github.com/chester-hill-solutions/cf-opencode/pull/1133)).

Pending timeout signals can delay graceful eviction of the first Conversation
instance beyond the five-second test deadline. The delay reproduced after
preview alone, before the operator accepted unknown usage. These measurements
establish a sufficient cause in this harness. Other outstanding work and
production behavior remain unverified.

## Reproduce the comparison

Use an isolated checkout with outbound traffic disabled, loopback available and
the [locked dependencies](../../bun.lock). The [Worker harness](../../vitest.config.ts)
used Vitest 4.1.12, `@cloudflare/vitest-plugin` 1.10.2, Miniflare 5.20261129.0-beta
and workerd 1.20261129.1. The plugin delegates graceful eviction to workerd,
which waits for in-flight requests to drain.

```sh
VITEST_MAX_WORKERS=1 bun run test:workers test/operator-reconciliation-control.test.ts -t "exports the original hold"
```

In separate disposable copies of the [operator test](../../test/operator-reconciliation-control.test.ts#L280),
vary only the Conversation restart and the test-local Date pin. For graceful
eviction, replace the asserted interruption with
`await evictDurableObject(env.CONVERSATION.getByName(key))`. For real time,
omit the Date pin and its cleanup. Keep the 400 response check, confirmed
approval, persisted receipt and retirement checks, and Settings eviction.
Measure elapsed time from test entry with `performance.now()`.

| First Conversation restart | Date pinned | Real time |
| --- | --- | --- |
| Graceful eviction | Entered at 293 ms, timed out | Entered at 234 ms, timed out |
| Asserted interruption | Finished checks at 432 ms | Finished checks at 629 ms |

Neither graceful run reached Settings eviction. Eviction after setup alone
took 2 ms. A separate preview-only run consumed the response and stalled at
Conversation eviction. The instrumented Conversation registered no
`waitUntil` calls during that preview.

## Isolate the timer

In a disposable Worker test, use a fresh Conversation key for each row.
Call `await runInDurableObject(stub, () => { /* action */ })`, then time only
`await evictDurableObject(stub)`. No operator action or fetch is needed.

| Action inside the object | Eviction |
| --- | ---: |
| Empty callback | 0 ms |
| `clearTimeout(setTimeout(() => {}, 600))` | 0 ms |
| `void AbortSignal.timeout(600)` | 603 ms |
| Construct an unfetched Request with `signal: AbortSignal.timeout(600)` | 601 ms |
| `setTimeout(() => {}, 600)` | 604 ms |

## Diagnostic changes in disposable copies only

Trace the first `AbortSignal.timeout` at each of the following preview sites.
Record creation and abort times, then restore the native function before
submitting either decision. The [quiescence check](../../src/runtime-quiescence.ts#L111)
clears its separate timer in `finally`.

| Preview site | Original duration | Diagnostic duration |
| --- | ---: | ---: |
| [Container status](../../src/conversation/readiness.ts#L350) | 10,000 ms | 1,200 ms |
| [Container start](../../src/conversation/readiness.ts#L428) | 1,500,000 ms | 1,800 ms |
| [Port request](../../src/opencode.ts#L42) | 60,000 ms | 2,400 ms |

With all three diagnostic durations, graceful eviction returned 3 ms and
1 ms after the last signal fired in two runs. Keeping the port request at
60,000 ms while shortening the other two again exceeded the five-second
deadline. These probes changed signal lifetimes only in private copies.

## Recovery with original signal lifetimes

**Baseline at `ef1b1b9a`.** The unmodified test passed alone in 465 ms and
in 420 ms within the full file (12/12 passed). Both runs kept the
five-second deadline and asserted
one test-initiated Conversation interruption. Fresh handles recovered
the original receipt and retirement, with cost still unknown. Replaying
the approval left the ledger and verified metadata unchanged.

**Separate passive-instance trial.** A disposable copy kept the interruption,
graceful Settings eviction and all original checks. After the first verified
export, graceful eviction of the reopened Conversation took 1 ms. A fresh
handle with the unexpected-runtime-call guard reinstalled produced an identical
verified export within 63 ms of starting that eviction, before replay. The
case passed in 717 ms. The reinstalled guard observed no runtime calls.
This result applies only to the reopened instance that had served a passive read.

The regression checks graceful recovery of the reopened Conversation after
a passive read without timing assertions.
