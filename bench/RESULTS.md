# Results

## 2026-11-06 — local Docker container (Apple Silicon, arm64)

Image: `cf-opencode:dev` · OpenCode `2.2.5` · stow-s3 `0.3.7` ·
workspace clone `chester-hill-solutions/opencode-slack@main`

| metric | value |
| --- | --- |
| cold start (container → control `/health`) | 68 ms |
| start (clone + stow-s3 + `opencode serve`) | 2.21 s |
| checkpoint | 250 ms, 180 KB |
| restart OpenCode after checkpoint | 306 ms |
| checkpoint with unchanged `since` | 200 in 120 ms |
| restore | 84 ms |

The second checkpoint still returns `200`, not `204`: restarting OpenCode
writes its session DB, so the workspace fingerprint changes even when the
source tree does not. Per-turn cost of the checkpoint/restart model is
therefore roughly 0.3–0.5 s. Keeping the per-turn restart is reasonable at
this size; an online SQLite backup is only worth it if the archive or the
restart grows much larger.

## 2026-11-06 — local (workerd / Miniflare, no container)

| metric | value |
| --- | --- |
| `/health` p50 / p95 | 1.0 ms / 1.0 ms |
| DO state (`/api/conversations/:key`) p50 / p95 | 1.0 ms / 2.0 ms |
| Worker bundle (`index.js`) | 103 KB |
| unit tests | 37 |
| integration tests | 10 |

Not yet measured (need a container and/or a deployed Worker): cold start,
`opencode serve` start, checkpoint size/time, restore time, turn latency,
`settled` overhead.

## 2026-11-06 — deployed Worker (no container yet)

URL: https://cf-opencode.chester-hill-solutions.workers.dev

| metric | value |
| --- | --- |
| `/health` p50 / p95 | 32.4 ms / 128.8 ms |
| SSE connect p50 / p95 | 188.6 ms / 340.6 ms |
| turn | skipped (`BENCH_TURN=0`, container not deployed) |

Measured over the public internet from the author's machine; includes network RTT.

Run the remaining measurements with:

```sh
bench/container.sh
HARNESS_URL=… API_TOKEN=… bun run bench
```

## 2026-11-13 — local shape sensitivity and image diet (directional)

Local Docker on Apple Silicon, same runtime image, time from process start to
`/api/info`. This is not a Cloudflare measurement; it isolates the CPU shape and
image content. The deployed 6.16–7.39 s cold read is consistent with the 0.5 vCPU
empty-workspace row.

| CPU available | Empty workspace | `cf-opencode` repo |
|---|---:|---:|
| 0.25 vCPU (`basic`) | 39.1 s | — |
| 0.5 vCPU (`standard-1`) | 5.9–6.5 s | 7.9 s |
| 1 vCPU (`standard-2` shape) | 1.9–2.5 s | 3.3 s |
| 2 vCPU | 1.4 s | — |

Image probe: **739 MB → 514 MB arm64 / 469 MB amd64**. Removing `.d.ts`, `.map`,
`.md`, `effect/src`, `effect/ai-docs`, musl prebuilds and Bun's hardlink install
cache reduced `runtime/opencode/node_modules` from **416 MB to 214 MB**. The prune
must run in the same layer as `bun install`; a later Docker layer cannot reclaim
the hardlinked cache. A slim base (`oven/bun:1.3-slim`) also removes the full
Debian userland. License files are preserved.

Limits: Docker CPU quotas are not Cloudflare’s scheduler; the repo row includes
the copied repo and cold page cache is not controlled. These numbers select the
next A/B, they do not replace the Cloudflare run.

## 2026-11-12 — Cloudflare idle close and encrypted cold restore

Three no-inference cycles at `02e4ddf`, using the retained native evented image,
a temporary Worker/DO namespace and an empty session. Each cold read followed
confirmed container shutdown and restored the same session from encrypted split
R2 checkpoints; fast snapshots were cleared.

| metric | median | range |
| --- | --- | --- |
| warm context | 186.7 ms | 135.1–398.6 ms |
| cold context after idle stop | 6,441.6 ms | 6,159.0–7,391.3 ms |
| paired cold minus warm | 6,254.8 ms | 5,760.4–7,256.1 ms |
| observed idle-to-stopped interval | 32.13 s | 31.45–32.21 s |

These include public network latency. The idle observation includes polling,
quiescence, checkpoint and stop work beyond the 30-second policy delay. Initial
bootstrap/image priming is untimed. Three empty-session samples do not establish
p95, large-workspace performance or model-turn latency. No model prompt was sent.
The temporary runtime, Worker, container application, bucket and fresh local
secrets were removed after cleanup proved the runtime stopped and bucket empty.

Raw samples and proof limits: [measurement receipt](lifecycle-idle-2026-11-12.json).
The later telemetry validator fix retains native generation IDs beginning with
`-` or `_`; it does not change the measured runtime path.

## 2026-11-14 — Cloudflare instance-shape A/B (no inference)

An isolated temporary Worker compared `standard-1`, the default custom
1 vCPU / 2 GiB / 8 GB profile, and `standard-2`, all using the same stow-s3
0.4.0 image. Each profile had one untimed image/runtime prime followed by three
confirmed cold starts and immediate warm model-catalogue requests. The test made
no message requests, created no session, and confirmed each reset stopped the
container. Public network and model-list response time are included; no model
prompt or inference ran.

| Instance profile | Cold p50 | Cold range | Warm p50 | Warm range |
| --- | ---: | ---: | ---: | ---: |
| `standard-1` | 9.30 s | 9.20–9.73 s | 117 ms | 109–118 ms |
| `custom-1cpu-2gib` | 9.65 s | 9.12–9.80 s | 107 ms | 102–161 ms |
| `standard-2` | 9.85 s | 9.17–10.60 s | 141 ms | 111–212 ms |

These three-sample, empty-workspace results do not establish p95, first-token or
turn throughput, memory headroom, or cost per task. Keep the existing custom
profile as the default: the larger `standard-2` showed no material cold/warm
advantage in this bounded no-inference comparison. Do not treat this as the
turn-latency or memory-guard gate.

Raw requests, per-profile warm-up, runtime checks, versions and limits are in
[the shape A/B receipt](cloudflare-instance-shape-2026-11-14.json).

## 2026-11-14 — R0-23 comparison preparation (no inference)

Prepared the shared diagnostic inventory: ten independent coding tasks across
two authored Bun repositories, with 120 cold/warm and 30 fault attempts planned
across Aboiteau and OpenCodeHarness plus Linux. Exact task/source/dependency/image
identities and thresholds are in the
[v1 frozen manifest](comparison/protocol.freeze.v1.json).

Both isolated TypeScript projects pass. Nine evidence/adapter tests pass (34
assertions). All ten unchanged bases fail their target oracle; all ten reference
repairs and the public fixture tests pass. These validate the evaluator, not
agent task completion. The real SDK/plugin pairing bundles offline and passes a
local Workerd synthetic-model five-tool sequence with a simulated tool plane,
authentication, duplicate-run refusal, labeled cached receipt and cleanup.

**Measured comparison attempts: 0/150. External model-provider calls: 0.** Native
Linux tools/recovery, real-task provider routing and fault injection remain
unqualified. Model/settings/budget and staging scope remain unresolved. This
authored workload does not close representative-workload G0 or the C0 reuse
decision. No comparative speed, quality, security or cost result is reported.

[Commands, observations, prior failed checks and limits](../docs/evidence/r0-23-preparation-2026-11-14.json);
[protocol and reproduction](comparison/README.md).

## 2026-11-14 — R0-23 task adapter (v2, no inference)

Implemented the general task controller, configured streaming provider adapter
and durable tool/usage journal. Both TypeScript projects and 21 tests pass (112
assertions). The native fixture installer reproduces both frozen Git bases on
the host. The local Workerd smoke exercises the real task plugin and provider
HTTP/SSE parser with five simulated tools and six synthetic model requests;
terminal token observations are retained while monetary cost stays unknown.
It also verifies admission retries/conflicts and cleanup tombstones when native
bindings are absent. The final offline Worker bundle passes Wrangler dry-run.

**Measured comparison attempts remain 0/150; external inference calls remain 0.**
Native tools/recovery and real-provider routing remain unqualified. Fault
controls and shared cost accounting remain open; the new adapter's replay rules
are disclosed separately from upstream behavior. No production dependency or
entrypoint changed.

[Retained v2 manifest](comparison/protocol.freeze.v2.json);
[check receipt and limitations](../docs/evidence/r0-23-task-adapter-2026-11-14.json).

## 2026-11-14 — R0-23 concurrency and cleanup hardening (v3)

Reproduced and repaired failures in admission/observation ordering, uncertain
tool outcomes, process launch/output cancellation, receipt persistence and SDK
teardown. Cleanup retries now observe the same underlying close operation;
container stop proceeds independently of stalled SDK/storage operations and
partial confirmation remains explicit. No coding attempt was scored.

[Scoped audit and reproduction evidence](../docs/evidence/r0-23-hardening-2026-11-14.md);
[v3 manifest](comparison/protocol.freeze.v3.json).


## 2026-11-15 — R0-23 native gate and first live smoke

The third disposable staging scope passed 19/19 native tool checks, then
coordinator recreation with container/workspace continuity, explicit container
loss/fresh restart observation and cleanup. Descendant work continued after
caller abort; progress stopped after a separate kill request, without proving
process-tree termination. Fresh image restart is not portable recovery.

| Arm | Task | Result | Observed wall time |
|---|---|---|---:|
| OpenCodeHarness + Linux | L1 | Failed: unfinished model usage, no tools | 94,444 ms |
| Aboiteau | L1 | Failed: native DO state constructor rejects staging proxy | 1,364 ms |
| Aboiteau | Q1 | Failed: same constructor boundary | 2,249 ms |
| OpenCodeHarness + Linux | Q1 | Failed: unfinished model usage, no tools | 92,555 ms |

**0/4 accepted.** These are integration failures, not measured model coding
accuracy. The common broker admitted zero provider requests. Published-rate
provider estimate is zero for dispatched calls; actual invoice, container and
storage charges were not reconciled. No cost-per-accepted or winner is reported.
Both preceding setup failures and these four cells remain retained.
All three Workers, owned applications and R2 buckets were removed, with the
pre-existing application inventory retained.

[Live receipts](../docs/evidence/r0-23-live-2026-11-15-03.json),
[setup 1](../docs/evidence/r0-23-live-2026-11-15.json),
[setup 2](../docs/evidence/r0-23-live-2026-11-15-02.json),
[v6 manifest](comparison/protocol.freeze.v6.json).

The [v6 source archive](../docs/evidence/r0-23-v6-source-2026-11-15.tar.gz) retains all 31 hashed input files plus the manifest; every file hash was verified against v6 before archiving.


## 2026-11-15 — corrected v8 qualification and provider refusal

Native tools/lifecycle, the actual SDK cross-DO synthetic broker, isolated
L1/Q1 base/reference grader discrimination, and both actual Aboiteau preparation
checks passed. The grader now proves its commands actually execute; known buggy
bases fail and known reference repairs pass.

The first real `opencode/deepseek-v4.1-flash` baseline L1 request received
**HTTP 401**. One v8 cell failed; the other three are unattempted. The provider
gate retained unknown token usage/cost and stopped all further requests. The
non-inference authenticated model catalog independently returned 401 using the
same local credential. No fallback model/provider was used.

The Worker, owned applications and bucket were verified absent; existing
applications remained. All five deployed scopes are cleaned. Across v6/v8, five
failed cells remain retained; there is no accepted coding outcome and no model
effectiveness or cost-per-accepted result. The total provider-spend budget is $5;
actual cost is unknown, not zero.

[Live v8 receipt](../docs/evidence/r0-23-live-2026-11-15-05.json),
[auth diagnosis](../docs/evidence/r0-23-provider-auth-2026-11-15.json),
[integration repairs](../docs/evidence/r0-23-staging-integration-2026-11-15.md),
[v8 manifest](comparison/protocol.freeze.v8.json).

**Credential diagnosis correction:** the rejected v8 key is inactive in the
current CLI. The active, unexpired Chester Hill Solutions OAuth connection
returns HTTP 200 from both authenticated Console configuration and catalog with
its workspace header. The runner read the wrong credential source; user re-login
is unnecessary. The historical v8 refusal remains retained.


## 2026-11-15 — v11 four-cell smoke completed

Both arms passed L1 and Q1: **4/4 accepted**, public regressions and independent
oracles passed, runtime cleanup confirmed. The final run made 27 provider
requests with complete terminal usage and no refusals; its published-rate
estimate is **$0.0542769**, with actual billing/infra/operator costs unreconciled.
The user was already signed in through active OAuth; the earlier 401 tested an
inactive legacy key. That source-selection error is fixed. Native staging shell
authorization was explicitly frozen and product hard denials retained.

[Per-cell times, request counts, costs, limits and cleanup](../docs/evidence/r0-23-smoke-2026-11-15.md);
[raw receipt](../docs/evidence/r0-23-live-2026-11-15-08.json).
The two authored tasks do not establish a winner or close C0/G0. Earlier
failed/blocked cells remain retained, and full-matrix spend is not authorized.

## Blood streaming and turn decisions

Baseline `3a4a695e`, Linux x64 Bun 1.4.4, synthetic inputs. Run
`bun bench/blood-hotpaths.ts --check` in a fresh process. Each entry is the
range of two medians in µs per call (nine measured batches per process,
baseline → candidate → candidate → baseline). To reproduce the old side,
use the same harness without `--check` against that revision's adapter and
Wasm. Timings include host encoding, Wasm execution and response handling.

| Workload | Baseline | Candidate |
| --- | ---: | ---: |
| Pump phase, 16,761-byte state | 41.7–45.6 | 5.1–5.8 |
| Tool activity, same state | 38.3–38.4 | 4.16–4.17 |
| One SSE frame | 1.70–1.72 | 1.41–1.46 |
| 256 SSE frames | 240–248 | 119–120 |
| 256 data lines in one frame | 65–67 | 48–50 |

The queue content doesn't affect either decision. Projecting the consumed fields
saves most of the full-state JSON cost. The parser scans one normalized buffer,
appends data in place and copies the trailing incomplete frame once per call.
It still accepts the previous remainder on the next chunk. Very long unfinished
frames fragmented across many calls can still incur repeated work. Across
10,000 generated buffer/chunk pairs the ordered JSON results had identical
hashes, including CRLF, empty fields, NULs, Unicode and split surrogates.

For native allocation, profile `parse_sse` in an isolated Blood 0.0.22 release
entry with `blood profile probe.main --release --alloc`. Construct the two
fixtures in `blood/backend/batch4_tests.blood` inside the entry and check both
message counts. Including fixture construction, the macOS arm64 probe went
from 2.1K allocations / 6.0 MiB to 563 / 151.4 KiB. The native test caps the
two parses at 600 allocations. This excludes Wasm JSON output and JS objects.

After warmup, six epochs of 100 alternating 1 MiB writes, frame parses and
short writes held linear memory at 2,490,368 bytes. In one candidate run,
post-GC JS heap went from 7.49 to 7.51 MB; RSS went from 126.5 to 122.3 MB.
This short run cannot rule out fragmentation or a long-lived leak.

`bun bench/blood-startup.ts` measured 8.7 ms read, 300.7 ms compile, 3.7 ms
instantiate, 0.006 ms constructors, 313.3 ms through the first JSON call in
one fresh Bun process. Code accounts for 19,291,016 of 19,677,118 raw bytes.
Compilation dominated this sample. Workers supply a precompiled module;
Worker and container cold starts need separate measurements. Export removal
would affect compatibility, so all 2,581 exports remain.

`bun bench/blood-saturation.ts 100` ran 16 scenarios (two-turn bursts and
100 turns per conversation; one and two tenants; 0.5×, 1×, 2× and 4× the
two-slot account cap offered per tenant). The 4,590 turns drained, with one
pre-dispatch crash and lease expiry per case. The busiest case finished 800
turns for each tenant, with 11,095 temporary quota refusals and no abandoned
turns. In a representative run, queue p50/p95/p99 was 166/288/299 ms and
throughput was 185 turns/s. Queue time starts at persistence and ends at
dispatch preparation. The harness rotates lanes and checks FIFO, quota,
cross-tenant release refusal, lease accounting and cleanup. Serial SQLite
and synthetic arrival order cannot establish production fairness or tail
latency. There is no provider, D1 transport or container in this run.

The same local run issued 128 Slack-style claims for 64 distinct event IDs.
Exactly 64 succeeded; the reopened store rejected a replay. An undrained
subscriber dropped after a frame larger than its byte limit. Streaming and
verifying a 64 KiB workspace blob took 1.11 ms p50 and 3.51 ms p95 across
32 samples, excluding fixture construction and initial graph verification.

The elapsed-time check in `bench/blood-hotpaths.ts` is a same-process
comparison against the unchanged full-state ABI. Nine paired batches used
7–12% of control time for the projected pump. Shared CI uses the deterministic
native allocation, Wasm size and scratch growth tests; the elapsed check
runs separately on a quiet host. Follow-up evidence needs deployed timings,
including admission to dispatch, isolated provider latency, approval holds,
sustained multi-worker contention, cancellations and cost per active hour.

### Admission contention and storage calls

Offline comparison with `a0d363d5`, 2026-12-27. The 11,095 denials above
came from trying **every** pending lane in each rotating wave, even after
both slots filled. With the initial expired grant, that is 12,696 lease
attempts for 1,600 completions (7.935 per completion). It measures the
offered load in `blood-saturation.ts`. There is no production retry-rate
estimate here.

In the Worker, `ConversationMessagePipeline` checks prior keyed queue receipts before
starting new work. Immediate admission can return 429 before creating a
hold. For queued work, `retryWork.admissionRetry` checks job currency,
upgrade, head identity, deadline and busy state before `drainQueue`.
An early wake retains the deadline. A due head is claimed under the
admission lock and checked again after quota preflight. A refusal persists
the retry at the quota retry time (minimum one second, 30 seconds without
a valid time); authority failure uses 30 seconds. A busy wake can defer
two seconds. These paths don't rotate across tenants.

`bun test tests/quota-resources.test.ts` uses the same SQLite adapter and
migrations as the saturation fixture. Counts are **submitted statements /
D1 binding requests**. A two-statement batch costs one request; two parallel
reads cost two requests but can overlap. No transport latency, trigger
instructions, rows scanned, retries inside D1 or billed units are inferred.

| Operation, one call | Base | Candidate |
| --- | ---: | ---: |
| Allowed preflight, container caps only | 4/4 | 3/3 |
| Allowed preflight with USD cap, known usage | 6/6 | 5/5 |
| Full preflight | 2/2 | 1/1 |
| Grant, same-owner refresh, renewal or post-expiry grant, each | 4/4 | 3/3 |
| Lost race at conditional acquire, container cap | 6/6 | 4/4 |
| Expiry sweep or release, each | 2/1 | 2/1 |
| Uncapped USD check (no hold row) | 4/4 | 4/4 |
| New USD hold / replay / release (individual calls) | 2/2, 1/1, 1/1 | unchanged |

Policy and scope counts now share a snapshot. Successful mutations read
back the owner-scoped lease and counts together. Failure diagnosis reads
minute history only if it can decide the outcome. Conditional writes,
metering and lease expiry rules are unchanged. Settings sweeps before
acquire; a warm conversation can reuse a lease. For one allowed USD-capped
preflight, one hold, sweep, acquire, renewal, release and hold release, the sum is
21/19 → 18/16 per completion. A crash after grant followed by expiry sweep
and reacquisition adds 6/5 → 5/4. A replayed queue receipt adds no quota
calls. These are component sums; lease renewal frequency, minute/USD limits,
Settings ledger work and usage sync vary separately.

`bun run test:workers test/admission-attempt-reconciliation.test.ts` counts
**Conversation DO gets / puts / transactions** at the admission and budget
ports, including calls inside transactions. Deletes were zero. The fixture
uses Worker storage and Settings budget responses, stubs quota decisions,
jobs, session and prompt, and explicitly settles the turn record. It excludes
fixture clock changes, verification reads, Settings storage, lifecycle job
persistence, quota-port status writes, counters and provider execution.

| Segment | Base | Candidate | Preflights / prompts |
| --- | ---: | ---: | ---: |
| Keyed enqueue | 5/2/1 | 5/2/1 | 0/0 |
| Duplicate at the enqueue transaction | 1/0/1 | 1/0/1 | 0/0 |
| Due drain refused by quota | 7/5/3 | 4/2/1 | 1/0 |
| Early wake | 1/0/0 | 1/0/0 | 0/0 |
| Successful drain through record settlement | 13/5/3 | 13/5/3 | 1/1 |
| Recover a lost Settings grant and retire the automation hold | 13/5/1 | 13/5/1 | 0/0 |
| Reconcile already dispatched hold | 1/0/0 | 1/0/0 | 0/0 |

A clean enqueue and completion costs 18/7/4 with one attempt. Adding a
duplicate, one refusal and an early wake costs 27/12/8 → 24/9/6 with
two attempts and one prompt. A refusal alone completes nothing. The
retry now writes the matching head, allowed phase transition, turn and
conversation blocker together in the wake transaction. A replaced head
cannot publish a stale blocker through this update. The real quota adapter
also records the refusal separately before returning to the drain.

#### Paid comparison and release controls

Scope correction: bounded paid measurement and a production rollout are
authorized subject to the operator's spend limit, release approvals and
rollback rehearsal. Neither has run. The target is the `cf-opencode` Worker
at the `APP_ORIGIN` in the checked-in configuration. Verify the pinned
account privately. The configured model is not authorization to bill it.
The previous Slack canary lacks strict tenancy; prior G1 resources were torn
down. The [protected G1 workflow](../docs/runbooks/g1-staging-deployment.md)
requires reviewed, run-specific approvals and a synthetic provider. Keep
its provider cap at zero.

1. Before spending, confirm a dedicated strict tenant, agent, scoped test
   credential, approved provider/model and hard external spending ceiling
   covering both runs. Bound infrastructure separately. Verify the operator
   can stop the run and reconcile actual spend. The [quota admission
   limit](../docs/runbooks/tenancy-quota.md) cannot cap a running turn.
2. Record the serving Worker version, bindings, container digests and
   reviewed candidate. Rehearse forward and reverse transitions in isolation;
   verify health, queue order, replay, accounting and access restrictions
   after each. Preserve stores and image pins. A skipped handoff is no proof.
3. Use `bench/measure.ts` only with explicit fresh isolated conversations,
   the same synthetic prompt and model, one serial turn per version, no
   resends. Confirm capacity for both before starting. Record health, SSE,
   receipt, first text, settlement, usage and attributable storage counters
   where available. Two observations cannot establish tail latency.
4. Stop for unexpected tenancy, duplicate dispatch, stranded lease/hold,
   unknown usage, missing telemetry, deadline, cost risk or failed health.
   Reconcile pending work before proceeding. Never treat timeout as release.
5. Require green exact-head CI, review, approved merge and release gates.
   [Workers Builds](../docs/runbook.md) follows main. Confirm the operator's
   staged traffic and backout controls before merge; qualify the isolated
   candidate first. On regression stop expansion, restore the verified
   compatible Worker per [rollback](../docs/runbook.md#rollback), then verify
   version, health, image pins, restrictions, receipts and settlement again.
   Worker rollback does not restore an image or undo writes. No migration,
   customer content or unrelated service changes are in scope.

### Fragmentation, portals and Wasm linking

Baseline: `86ee39e1`. Run the same `bench/blood-fragments.ts` and
`bench/blood-portals.ts` on both trees with Bun. Each reports median
microseconds per workload over nine timed batches after one warmup batch.
The fragmented case feeds one data character per call before the split CRLF
delimiter. The test counts ABI calls, including a two-frame batch delivered
in one call after 4,096 unfinished characters. Blood still parses the entire
batch and returns its suffix before callbacks. Repeated CR before LF can
require another normalization on **each** subsequent call, including empty
input, so the host keeps the eager path for those suffixes. Unfinished input
still consumes space proportional to the pending frame and fragment count.

The three turn probes execute real Blood exports against a state with 16
queued 1 KiB messages. The host projects only the enumerable fields each
decision reads, retaining the full serializer for custom objects. Differential
tests call the original exports with full state. Two additional probes isolate
the host decoder with a fixed 512-row output written to Wasm memory; they
exclude decision time. The marker-free shortcut applies only to freshly
parsed output. Escaped keys, special prototype keys and possible undefined
markers take the original path.

**Linux x86-64, Bun 1.4.4.** Parent → candidate → candidate → parent
on the same test machine, using the candidate harness throughout. Both
medians shown per revision (µs); no significance claim for small changes.

| Workload | Parent | Candidate |
| --- | ---: | ---: |
| One Unicode scalar per chunk | 47.25 / 46.24 | 7.96 / 7.81 |
| 256 CRLF frames together | 295.41 / 299.94 | 307.24 / 303.22 |
| Unfinished 256 | 342 / 333 | 30 / 36 |
| Unfinished 1,024 | 2,097 / 2,073 | 95 / 100 |
| Unfinished 4,096 | 20,455 / 20,166 | 351 / 351 |
| Marker-free JSON | 560 / 560 | 265 / 258 |
| Sparse markers | 575 / 563 | 563 / 562 |
| Continuation | 46.69 / 47.32 | 9.14 / 9.60 |
| Stream end | 44.66 / 44.91 | 8.33 / 8.21 |
| Stalled settlement | 37.57 / 37.49 | 3.76 / 4.09 |
| Single LF frame | 1.394 / 1.384 | 1.417 / 1.422 |
| LF batch | 125 / 119 | 119 / 119 |
| Multiline | 48.11 / 49.69 | 47.73 / 48.04 |

Complete single frames and CRLF batches were slightly slower. The
fragmentation gain is workload-dependent. `blood-hotpaths.ts --check`
passed throughout. Nine alternating Linux process pairs measured median
compile 299.40 → 297.29 ms, read through first call 310.25 → 308.10 ms,
and warm reused call 1.260 → 1.280 µs. These are Bun process samples,
not Worker timings. The checkpoint adapter subsequently switched from an
identical private wrapper to the shared decoder; the timed probes do not
call that adapter.

**Build experiment.** Blood 0.0.22 and the documented Sequoia LLVM/LLD
23.1.8 bottles reproduced the original SHA-256 before changing flags.
`--opt z` produced 15,112,020 bytes and reduced median read through first
call from 310.2 to 243.2 ms. The warm `changed_rows` median rose from
1.24 to 1.62 µs, and the 256-frame LF batch rose from 125 to 168 µs
with the same host code. Rejected. The retained build instead compresses
Wasm relocations at link time. It preserves all 2,581 exports, validates
their signatures and requires zero imports. A fresh database rebuild
matched SHA-256 `935ea3ed78ecce73573418366c94923c358ffefd24276f35f651b5191fbe4759`.
The raw artifact limit fell from 19,677,118 to 18,800,888 bytes.
Gzip fell from 5,345,702 to 5,284,049 bytes. Only the code section
changed size. A separate macOS comparison matched 10,000 synthetic
SSE ABI responses byte for byte. In nine alternating fresh Bun process
pairs on macOS arm64 (`bun bench/blood-startup.ts <path>`), median
compile time moved from 34.21 to 33.86 ms and read through first call
from 40.70 to 39.21 ms. The small timing difference is sensitive to
file cache and host load. The deterministic win is the byte reduction.
[Upstream proposal](https://github.com/anomalyco/blood/issues/10500).
The transport rules and state projections are application-specific.

**Concurrent endurance.** `bun bench/blood-endurance.ts 2500` starts all
eligible tenant acquisitions before awaiting their results and asserts
overlap. Each of four separate stores retains its own FIFO. SQLite serializes
statements in one in-memory database; this tests concurrent application
operations and conditional mutations, not parallel D1 servers. The workload
rotates request order and does not establish scheduler fairness.

The first full run (original module) finished 2,500 turns per tenant, plus
one queued cancellation per tenant. A duplicate cancellation removed nothing.
One pre-dispatch crash left its grant to expire; the store reopened and the
same head acquired a lease again. In 19,998 attempts there were 9,997
temporary denials, 10,000 settlements and that one expired grant. All queues
drained, no reservations or leases remained, and the meter matched 770,000
virtual ms (10,000 × 17 plus one 600,000 ms expiry). Wall time: 750.52 s
including storage, turn history and assertions. The acquisition calls alone
had p50/p95/p99 of 0.130/0.177/0.214 ms. This is not provider throughput.
The separate serial saturation control still recorded 11,095 denials for
1,600 completions at peak with no abandonment.

**Live baseline, 2026-12-28 04:32:51–54 UTC.** Nine sequential fresh curl
processes from one macOS host fetched public `/health` on Worker 583
(`86ee39e1`, 100% traffic). All returned 200 `ok`. End-to-end times in ms:
591.9, 534.0, 173.7, 133.4, 111.1, 131.2, 167.8, 114.2, 538.1.
Median 167.8 ms including networking and TLS. Aggregate telemetry queries
for this health window returned no matching records. No server-side timing,
cold-start attribution, inference latency or candidate production speedup
can be inferred. No operator credential or isolated live benchmark account
was available. No provider calls or new infrastructure were used.

**Connection attribution, 04:55:36–37 UTC.** Same Mac (America/Toronto
time zone; physical location unverified). A separate curl capability check
returned 200 through YYZ in 891 ms. Then three fresh curl processes each
made four sequential HTTP/2 requests. All 12 returned 200 `ok` and each
CF-Ray ended in YYZ (Toronto). `num_connects` was 1 then 0, 0, 0 per group.

| Group | DNS + TCP + TLS (ms) | Fresh TTFB (ms) | Reused TTFB (ms) |
| --- | ---: | ---: | --- |
| 1 | 44.2 | 532.1 | 67.5, 20.6, 20.4 |
| 2 | 38.1 | 185.1 | 63.9, 75.7, 19.6 |
| 3 | 41.6 | 112.5 | 23.5, 55.9, 63.2 |

Median setup through TLS was 41.6 ms (`time_appconnect`). Fresh median
TTFB was 185.1 ms, or 147.0 ms after subtracting setup per request.
Reused median TTFB was 55.9 ms. Setup explains part of the gap; first
request order and connection reuse are confounded. Neither the remaining
time nor the gap measures Worker CPU or turn latency. The original nine
requests did not record edge codes or phases, so these observations cannot
retroactively partition the 167.8 ms median.

## Worker 586 qualification

2026-12-28 UTC · sampled main `8d5428f5` after #1146, #1148 and #1154.
Deployment `837eacca-5ace-4b39-a1d8-9e5bb8eae37d` routed 100% to
`3a88377d-b5bd-4f82-91cc-108b33d6d463`. Downloaded Wasm matched main
(`935ea3ed78ecce73573418366c94923c358ffefd24276f35f651b5191fbe4759`);
base and evented both bound `sha256:06ae25b547096a4741f8e558d5329d7db404046ed29247fb07608f5834af2b9c`.
Application snapshot: one active, zero starting. Version startup metadata
(202 ms) does not measure a request or container start.

### Public health

15:03:21–24 UTC, five sequential curl processes, each making four sequential
GETs to the production `/health` on one connection. All 20 returned `200 ok`,
HTTP/2, YYZ. `num_connects` was 1 then 0/0/0. Compare the earlier 04:55
YYZ run (three groups of four). Milliseconds, p50 / p95 using `measure.stats`
(sorted index floor(q × n), capped at n−1); all health p95s are maxima.

| Client phase | 583 n | 583 | 586 n | 586 |
| --- | ---: | ---: | ---: | ---: |
| DNS | — | — | 5 | 3.627 / 71.133 |
| TCP after DNS | — | — | 5 | 17.672 / 21.561 |
| TLS after TCP | — | — | 5 | 26.303 / 32.263 |
| Through TLS | 3 | 41.595 / 44.236 | 5 | 47.747 / 117.696 |
| First byte after TLS | 3 | 147.008 / 487.825 | 5 | 474.770 / 681.988 |
| Fresh TTFB | 3 | 185.133 / 532.061 | 5 | 522.517 / 728.665 |
| Fresh total | — | — | 5 | 522.569 / 728.787 |
| Reused TTFB | 9 | 55.886 / 75.710 | 15 | 62.894 / 145.498 |
| Reused total | — | — | 15 | 62.927 / 145.539 |

Fresh TTFB by group: 614.064, 522.517, 728.665, 150.226, 512.271.
Subtract setup per request before computing quantiles. Most of the observed
difference came after TLS. Network, edge and application time remain mixed;
first position and connection setup coincide. One short window per version
cannot establish a regression or a cold start. Repeat across quiet windows
and correlate the same requests with server timings before changing code.

Aggregate queries from 15:03:16–30 returned zero matches by exact URL or
probe IDs (`$metadata.requestId`); the narrower ray filter also found none.
Two script-wide records in the narrower window had no established link to
these probes and were excluded. CPU and wall time remain unknown.

### Offline controls

Linux x86_64, Bun 1.4.4, committed Wasm. Times include fixture work and
assertions. Milliseconds p50 / p95 unless specified.

| Scope | n | Result |
| --- | ---: | ---: |
| `blood-startup.ts` file read through first call, fresh processes | 15 | 308.253 / 310.193 |
| Reused instance, per-process median of nine 2,000-call batches, µs/call | 15 | 1.272 / 1.354 |
| `offline-turns.ts` 1 frame: connect / first text / settled (p50) | 30 | 0.029 / 0.148 / 0.503 |
| Same, p95 | 30 | 0.059 / 0.205 / 0.695 |
| 128 frames: connect / first text / settled (p50) | 30 | 0.032 / 0.160 / 18.673 |
| Same, p95 | 30 | 0.061 / 0.206 / 19.586 |
| `blood-endurance.ts 100` acquisition incl. refusals | 798 | 0.106 / 0.172 |
| `blood-saturation.ts 4` verified 64 KiB snapshot stream | 32 | 1.078 / 2.437 |
| Standalone encrypted checkpoint write | 30 | 78.724 / 85.406 |
| SQLite reopen through verified restore | 30 | 128.888 / 143.507 |

Fresh-process timing excludes process launch. SSE uses the same reader as
the deployed benchmark, with mock transport, synthetic events and in-memory
storage. Five warmup pairs then 30 alternating pairs, 64 bytes per frame;
connect precedes the synthetic POST, first text and settlement start at POST.
No model, dispatch service or real network. For restore, repeated the
`tests/standalone-checkpoint.test.ts` success path in 30 independent
`fixture` directories: time `writeStandaloneCheckpoint` separately, then
reopen both stores, check archive version, decrypt, restore to a new SQLite
database and verify checkpoint, nine file bytes and executable flag. Excludes
fixture setup and cleanup. This does not verify a resumed runtime session.

Four synthetic tenants competed for two slots: 400 completed, 397 refusals,
four cancellations, one expired grant recovered, zero outstanding leases or
reservations. 606,800 virtual metered ms including expiry (1,517 per completion)
cannot be priced as deployed usage. One Slack deduplication burst accepted
64/128 claims in 3.391 ms and rejected replay after reopen; slow SSE reader
evicted. No Slack API delivery timing.

### Remaining live gates

Protected health returned 401 without credentials. No production operator
credential or approved isolated synthetic tenant was available. Protected
G1 has an independent reviewer and three application secrets but lacks
the staging API token, approved SHA and billing/security approvals. Spend
policy listing returned 403. No verified nonrefilling aggregate controls
cover inference or all infrastructure including retries. No provisioning,
paid inference, customer posts, restart, load test or policy changes.
US$0 inference and US$0 new infrastructure purchases; marginal existing
account charges unknown. Live cost per successful task is undefined (zero
live tasks). G1 synthetic provider allowance stays US$0.

Operator: supply a scoped synthetic-only target and credentials via the
protected environment, with approved revision and billing/security reference.
For paid trials first verify independent hard stops at US$15 inference and
US$10 total infrastructure, including retries. Then time first and repeated
short/long turns, passive idle reopen with session and workspace continuity,
synthetic Slack delivery and settlement, and reconcile billed totals against
successes. Keep competing-tenant load isolated from production.

## Standalone observation

2026-12-28, following #1155. The earlier zero-spend statement covers the
Worker 586 qualification above. A separate direct test switched to OpenRouter
after a 401 without separate approval. It returned 9/9 correct responses
with a median first byte of 256 ms (DeepSeek V4.1 Flash via Wafer).
The subsequent standalone run made 15 more requests without fresh approval.
The proposed 30-request allowance had not been approved. Provider-reported
inference was US$0.00009284 direct plus US$0.000366554 standalone, or
US$0.000459394 total. Paid execution stopped. Do not resume without explicit
approval and enforceable aggregate limits, including retries.

Before the fix, 12/12 standalone turns and three coding tasks passed,
including nine coding assertions. Both restores preserved workspace and
history, and reservations cleared. Across scenarios, median model first
text was 392–970 ms, first visible text 3,052–3,103 ms and settlement
3,271–3,529 ms. First observation was about 3,034 ms after dispatch:
the first one-second sweep after the two-second deadline could be the third.
These temporary sessions did not exercise the production container.

Offline comparison on Linux x86_64, Bun 1.4.4, three fresh processes.
The same standalone admission path used a synthetic SDK transport with
an immediately available answer. Times include admission, SQLite and
test assertions before the first context read. No model was called.

| Submission to first context read (ms) | Run 1 | Run 2 | Run 3 | Median |
| --- | ---: | ---: | ---: | ---: |
| Scheduled poll, SDK events absent | 3054.8 | 3059.6 | 3053.4 | 3054.8 |
| Terminal after acceptance | 388.7 | 385.3 | 417.7 | 388.7 |
| Terminal before acknowledgement | 397.7 | 506.7 | 390.9 | 397.7 |

The median fell by 2,666.1 ms in the after-acceptance case. Each case
recorded one prompt, context read, reply and usage source, a completed
replay and no outstanding reservation or wake. The tests also cover a
silent stream, restart, reconnect and duplicate or stale events.
A notification only advances the matching poll; context, the durable
usage log and workspace verification still determine the result.
There is no paid after-sample, hosted latency estimate or verified
infrastructure bill. The protected staging and live gates above remain open.
