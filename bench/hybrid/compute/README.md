# Local count comparison · #488

**Decision: keep backend selection open.** This is a model-free computation probe.
It does not change routing, [hybrid acceptance](../acceptance.json), or a release gate.

From a clean checkout, with Bun and Git already present:

```sh
bun --no-env-file --no-install test bench/hybrid/compute/kernel.test.ts bench/hybrid/compat/count-transform.test.ts tests/work-register.test.ts
bun --no-env-file --no-install bench/hybrid/compute/run.ts > count-run.json
```

The compatibility tests additionally use the host's existing `python3`. The
measurement uses only owned fixtures, Bun built-ins and Git for the revision.
No module path, customer bytes, model, downloaded runtime or service is needed.
Keep the JSON, stderr and exit status together. Exit 1 invalidates the run.
A failed child counts as a failed pair, with no retry or warm credit. A failed
preflight or inconsistent receipt aborts rather than producing a comparison.

## Frozen scope

- `task` shares the [#479 source and JS increment](../compat/count.ts).
  Both arms decode `{"count":41}` plus LF and must return `{"count":42}` plus LF.
  The separate [compatibility fixture](../compat/README.md) retains responsibility
  for Stow, grants, Python and publication. None is inside these timings.
- `day` models a batch correction to per-minute request counts for 256 queues.
  1,440 minutes × 256 little-endian u32 values = 1,474,560 bytes. A deterministic
  idle period and hourly bursts exercise zeros and multi-byte carry. This is a
  synthetic array, not a customer traffic distribution. The independent expected
  array comes from the generation formula. Tests pin both input and output hashes.
- Shared JS framing validates and copies the input. JS scans the private vector
  backwards. Wasm does the same addition in a fixed 24-page memory, with one
  invocation and two additional copies. Both must preserve the original and
  match every expected output byte. Reject u32 overflow rather than wrapping.
  Neither accepts executable input. The 74-byte module is hand-encoded Wasm v1
  in [kernel.ts](kernel.ts); no compiler, WASI or host functions. The code and
  binary digest are review obligations if the module changes.
- Before sampling: reject imports before instantiation, independently try an
  unresolved function import, trap on an out-of-bounds access, deny memory growth,
  and reject oversized input and over-limit output. Output is checked before
  return, not during allocation. Host framing and buffers are outside guest memory.
  Each arm runs a separate owned endless loop in a disposable process. After its
  ready signal, the parent requests SIGKILL at 100 ms (deadline) or 10 ms (early
  cancellation) and checks process exit. A 10 s outer timeout is not a pass.
  This measures process termination, not in-engine preemption, confirmed loop
  iterations, process-tree cleanup or revocation of a real job.

## Measurement boundary

Borrow [#468's protocol](../acceptance.json) for ordering, denominators and
nearest-rank reporting. Freeze 30 repetitions per arm and size, JS first on
odd repetitions and Wasm first on even ones. One new Bun process per arm per
size per repetition. Each child runs twice: first use including engine setup,
then immediate reuse of that instance after correctness checks. Inputs and
expected bytes are generated before timing. Decode, validation, additional
Wasm copies, execution and output framing are included. Hashing and oracle
checks are outside the timed operation. No outlier removal. Withhold p95
below 20 valid values in that exact stratum.

`elapsedMs` includes preparation; `transformMs` excludes it. `compileMs` times
the Wasm module constructor only (the engine may defer work). JS loads before
timing. `copyInMs` and `copyOutMs` are additional Wasm transfers, not common
framing. `cpuUs` is process user plus system CPU delta, not fuel. `pairMs` is
parent wall time from launch through exit, including both calls, fixture creation
and verification. `peakRSSBytes` uses Bun child resource usage for that entire
process, not per-operation RSS or system footprint. Tiny timings are sensitive to
timer resolution, instrumentation, tiering and scheduling. Runtime executable and
source byte counts are not installed package or image sizes.

These are first-call and immediate-reuse samples on an unreserved host. They do
not satisfy #468's matched Linux hardware, empty/restored caches, independent
60/300-second idle trials, workflow matrix, descendant failures, cost, upgrade
or rollback criteria. No independent CPU/fuel quota, host-I/O sandbox or total
memory cap was established. #488 still needs the shared versioned operation,
revision, deadline, cancellation and bigint-safe receipt contract, the #484
supervision comparison, #483 adapter checks, packaging and operational evidence.
No Rust/Go comparison, cross-compile or production integration was attempted.
