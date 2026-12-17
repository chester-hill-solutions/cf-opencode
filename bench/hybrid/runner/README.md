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

## Measurement status

The timings at 9c11b09 are superseded. Bun included base64 conversion in
operation time and the old cleanup grace began after supervisor completion.
Re-measure from this corrected freeze before using the comparison.
