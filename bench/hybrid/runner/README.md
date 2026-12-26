# #488 · offline supervisor comparison

**Measurement protocol v2, not a production interface or #468 qualification.** Compare the
actual `boundedDockerRunner` from `scripts/workspace-check-docker.ts` with a
Go standard-library supervisor using the process-group approach from
`bench/hybrid/vm/guest-init.go`. No Docker invocation, guest, secret, provider,
network workload, shared authority or caller-selected command. The same Go
executable supplies both arms' fixed payload and leaf. It is built locally
with Go 1.25.6, CGO off, auto toolchains and proxies disabled, fresh build
cache and `-trimpath`. The harness runs in private temporary directories.

```sh
bun --no-env-file --no-install test bench/hybrid/runner/contract.test.ts tests/workspace-check-docker.test.ts tests/work-register.test.ts
bun --no-env-file --no-install bench/hybrid/runner/run.ts
```

## Frozen comparison and oracle

- 30 alternating pairs (Bun first on even repetitions), then three alternating
  pairs per fault. Both arms receive byte-identical v1 JSON per pair. Each
  fresh supervisor runs two distinct successful operations in order; each
  fault runs in its own supervisor. No warm-up removal, retries or discarded
  failures. Nonzero run exit on any unexpected result. Record nearest-rank
  p50/p95 for successes only with at least 20 valid samples. Keep all raw
  timings and failure counts. No performance threshold selects a backend.
- `contract.ts` binds operation ID, payload revision, decimal generation above
  2^53, fixed wall timeout and stream bounds. Cancellation is the exact
  operation ID and generation in an owned marker. JSON receipts echo the
  request, outcome, nullable exit code, decimal nanoseconds and binary frames
  (observed byte count and canonical base64 prefix). Check every returned
  byte and both counts before recording or accepting a recovered receipt.
  This is a closed fixture, not a parser for arbitrary jobs.
- Complete and exit-7 payloads stream cyclic 0..255 bytes (65,537 stdout,
  257 stderr); capture at most 65,536 per stream. Overflow writes 1 MiB + 1
  stdout bytes then waits. Require the overflow stop and exact prefix.
  Timeout (500 ms) and cancellation (4 s backstop) run a process with a
  same-group descendant holding pipes. Cancellation follows observed leaf
  startup. Go stops the group and waits; Bun has no cancellation API, so
  withdraw its input stream with a distinguished error and exercise the
  runner's existing teardown. This discards any partial capture; the fixed
  cancelled workload emits no bytes. Both arms must leave no observed PID
  or delayed marker. The leaf naturally terminates at six seconds. Check
  absence within 1.5 s of the deadline or cancellation request. The outer
  harness uses a single monotonic clock: timeout starts conservatively at
  controller launch + 500 ms; cancellation starts immediately before writing
  the marker (including after owner loss). `stopMs` ends only when supervisor,
  payload and leaf are observed absent, including any controller reply delay.
  After owner loss the harness observes absence directly before reconciling
  again. Even an already-absent tree observed late fails. A timeout receipt
  must also report 490–2,000 ms. Do not infer that the supervisor itself reaped
  adopted descendants. No PID scans or signalling recovered PIDs.
- Shared Bun controller: reuse `durableCreate` for an exclusive batch claim
  and result, following the collector's no-relaunch rule. Kill the controller
  after durable result but before acknowledgement; a new process must validate
  and recover it. Separately kill it with a live supervisor, child and leaf;
  the replacement must return `unknown` while live and after the harness
  cancels the surviving job. Count supervisor starts, payload starts and
  synthetic completion effects. One owner per private trial, no duplicate
  effects. No assertion about distributed fencing, machine failure or spend.
- Measure first and immediate-reuse **operation** time inside each supervisor,
  including child spawn, stream capture and outcome. Both stop before
  conversion of captured bytes to base64, receipt JSON encoding and independent
  cleanup checks. Pair wall, CPU and peak RSS are the Bun
  controller's observations of the supervisor process via `Bun.spawnSync`
  (includes startup and JSON transport; not whole-tree sampled metrics).
  Exclude controller launch, validation and journal I/O. Fresh processes do
  not imply empty OS caches. No idle, restored-cache, fault percentiles,
  operator, cost or promotion claim.

## Decision and measured evidence · 2026-12-16

**Retain the TypeScript baseline.** Go merits further Linux measurement for
process startup and resource use. It had lower whole-pair wall p50 and p95,
CPU and RSS here, while Bun had the lower immediate-reuse median. Pair p95
reversed direction between runs. These shared-host samples cannot establish
a stable tail advantage or isolate language speed. A second binary would
also require per-target builds, wire compatibility and independent upgrades.

[Raw samples](../../../docs/evidence/hybrid-runner-488.json) from
[frozen code](https://github.com/chester-hill-solutions/cf-opencode/commit/2a2ace47c8744e1dbe493b741a272466f0b259b1)
supersede 9c11b09, which timed Bun encoding and allowed a fresh cleanup
window after completion. Same 96 inputs and order, no retries. SHA-256:
`0b4ac755d4f83f3c3bdabed2bce93384660d31eb1f71b0b2c4cddbf63484331c`.

| Successful pairs (30 per arm), p50 / p95 | Bun 1.4.4 | Go 1.25.6 |
|---|---:|---:|
| First operation, ms | 4.474 / 44.342 | 4.653 / 15.139 |
| Immediate reuse, ms | 3.765 / 4.781 | 4.300 / 7.514 |
| Whole pair wall, ms | 30.555 / 69.927 | 13.386 / 35.887 |
| Whole pair CPU, ms | 31.668 / 37.446 | 12.099 / 18.171 |
| Peak RSS, MiB | 28.656 / 28.766 | 5.781 / 6.047 |

All 18 tree observations met the 1,500 ms bound. Maximum `stopMs` for
Bun / Go: deadline 62.799 / 72.368, cancellation 7.020 / 5.799, cancellation
after owner loss 6.685 / 6.562. These include observation overhead.

Bun's slowest first operation took 503.934 ms (maximum pair 528.203 ms).
It remains in the data. Host scheduling and filesystem caches were not
controlled. Hardware: shared Apple M1 Pro, Darwin arm64, macOS 27.2.1,
8 logical CPUs, 16 GiB. Shell limits: 1,048,576 descriptors, 2,666 processes,
8,176 KiB stack, core files disabled, CPU time and virtual memory unlimited.
No CPU quota, memory isolation or descriptor-leak test. A 10 s outer
supervisor timeout is a harness backstop, not a resource sandbox.

| Fault, three trials per arm | Observed on both |
|---|---|
| Nonzero | Exit 7, exact binary prefixes, no completion marker |
| Flood | 1,048,577 bytes detected, 65,536 retained, group stopped |
| Deadline | Timeout reported, leader and leaf absent |
| Withdrawal | Live child and leaf before cancellation, both absent afterward |
| Reply loss | Recover the sealed result with one original completion effect |
| Owner loss | Replacement reports `unknown` both before and after teardown; no relaunch |

Zero unexpected failures. Each arm recorded 78 payload starts, 63 completion
effects and 9 observed descendant exits. The six unknown results across both
arms remain unresolved: no fabricated exit code or resource sample. The
harness, not the replacement controller, sends cancellation after owner
loss. The private claim prevents a second dispatch in these cases; no spend
ledger, usage settlement, hostile process, escaping process group, power loss
or production collector was exercised.

The installed Bun executable was 88,660,864 bytes; Go built the combined
supervisor/payload in 3.841 s (3,166,050 bytes). Both arms need that synthetic
payload. These are not incremental deployment sizes. The same source also
cross-compiled once with `GOTOOLCHAIN=local GO111MODULE=off GOPROXY=off
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o <private-output>
bench/hybrid/runner/supervisor.go` (3,312,574 bytes, SHA-256
`8c70ca4ec8d181a4299998984847570c1c2a3472469fe8059541f833ca5b4afd`).
**Linux execution is pending.** Require matched Linux supervision and resource
limits, #483/#484 adapter conformance, accounting, deployment/rollback and
the separate #468 task and fault protocol before any selection.

## #484 · replacing the Go supervisor locally

```sh
cd bench/hybrid/runner
GOTOOLCHAIN=local GOPROXY=off GO111MODULE=off CGO_ENABLED=0 go test -v -timeout 15s supervisor.go supervisor_test.go
```

`TestReplaceSupervisor` invokes the existing Go entry point with a fixed,
self-limiting payload in a private directory. The normal comparison uses
in-memory pipes. For this probe only, the child inherits two exclusive files
and bounds its own output and lifetime. The test saves offsets 513 and 37,
kills the actual parent supervisor, permits more writes during the gap, and
opens the same executable in read-only `resume` mode. It checks the missing
suffixes before permitting the last writes. The child records its own PID at
each barrier. The test requires one start, unchanged PID, exact binary output
(49,152 stdout and 24,579 stderr bytes), and rejection of a stale generation,
foreign operation, out-of-range offset and second launch.

This proves output continuity for a cooperative local fixture. The replacement
does not inherit parenthood, a wait status, process control or usage evidence.
Exit remains `unknown`; no terminal receipt is written. The files are trusted
fixture state, not a shared authenticated handle or general disk quota. Linux
isolation, hostile output, redaction, descendant cleanup and settlement remain
open. This probe is separate from the frozen comparison and collector restart.
