# Blood backend

Aboiteau uses [Blood](https://github.com/anomalyco/blood) for synchronous
decisions compiled to WebAssembly. TypeScript gathers inputs, enforces host
policy and owns effects: clocks, locks, transactions, network calls, streams,
cryptography, platform conversions and native errors. A decision can go stale.
For example, when forgetting a memory, the host must compare the previewed ID
at the requested index again inside the storage transaction.

Standalone observation uses the SDK's execution terminal notifications as
wake hints. [Blood](../blood/backend/session_host.blood) decides whether a
lease renewal may restore a missing observation and whether an existing
poll may run early. Settling turns, missing turn IDs and pending retries
allow repair only. A terminal event can advance only a recognized poll on
a running turn. The [host](../scripts/standalone-session-recovery.ts)
checks the actual owner, cancellation, event time and current token inside
the transaction. If no event arrives, the durable wake remains scheduled.
See the [offline comparison](../bench/RESULTS.md#standalone-observation).

Standalone recovery and tool ownership use the [session history decision](../blood/backend/session_host.blood).
After the saved assistant baseline, recovery requires exactly one user message
with the dispatched prompt ID. Tool ownership looks for the expected assistant
reply between that prompt and the next user message. The [adapter](../src/blood/api-session-host.ts)
passes only role and ID comparison flags. The host still validates the session
and rechecks the stored owner after reading the context.

## Integration with main `4749fd61` — 2026-12-26

The [integration record](evidence/blood/integration.md) covers the merge into
`1ff451e1`, contract changes, comparison matrices and regression results.
Use its strict tenancy, publication approval, memory and reservation rules
when interpreting older migration notes. The Workers total combined runs
across builds. The macOS fixture did not establish Linux network denial.
Workflow registration left all 54 workflows blocked on both evidence profiles.
Disposable Stow rehearsals did not qualify a release or a live migration.

For current work and gate decisions see the [register](../TODO.md) and
[roadmap](roadmap.md). The evidence below records earlier revisions.

## How the instance loads

The [build script](../scripts/build-blood.ts) produces the committed
`blood/backend/aboiteau_backend.wasm` with zero imports. The
[runtime](../src/blood/runtime.ts) instantiates the precompiled module on
Workers and in the Vite worker pool. Bun resolves a path or URL and reads
the bytes. Single-string host packages can inline the bytes with
[inline-wasm](../scripts/lib/inline-wasm.ts). Calls are synchronous after
module initialization.

## Changing a decision

1. Trace the caller through its domain adapter in [src/blood](../src/blood/)
   to the export in [blood/backend](../blood/backend/). Prefer a focused
   import such as the [job descriptor adapter](../src/blood/api-job-descriptors.ts)
   to keep unrelated dependencies out of the offline storage bundle.
2. Match the public schema, rejection behavior and ordering. Keep cancellation,
   deadlines, permission checks and transaction fences with the host. Send
   only the information needed for a decision, such as equality markers for
   two tokens. Shared scratch memory persists across calls.
3. Workspace check parsers default to concrete response types. Leave the
   legacy explicit result parameter unset in new code; it overrides inference.
4. Update the export types and adapter together. Exercise success, malformed
   inputs, refusals and boundary values through the caller as well as Blood.
   Rebuild the committed binary and review its diff with the source change.

## ABI conventions

| Direction | Convention |
| --- | --- |
| Scalars | `i32` (booleans are `0`/`1`), `f64` for JavaScript numbers, `[u8]` slices as `(ptr, len)` |
| Text in | UTF-8 bytes from `TextEncoder`; malformed UTF-8 is refused, never decoded lossily |
| JSON in | Objects/arrays are `JSON.stringify`-encoded; non-finite numbers are replaced by a marker object so Blood can distinguish them from `null` |
| Text/JSON out | The caller passes a writable slice; Blood returns bytes written. `-1` means "grow the buffer and retry"; other negative codes are domain refusals mapped by the loader |
| Multiple inputs | Written into one contiguous scratch region so growing the input region can never invalidate an earlier pointer |
| Errors | Pure Blood returns an explicit result (detail struct, code or error text). Blood `@export` functions never panic for domain errors; `blood test` also covers trap-free edges |

The runtime takes fresh views of `memory.buffer` after calls that can grow
memory. It reuses input and output allocations. For contracts that require
private JSON processing, `isolatedJson` clears the separate instance’s memory
on exit. See the [token handling examples](evidence/blood/dispatch.md#slack-destination-token-projection).

## Host allocation measurements

Run `bun bench/blood-runtime.ts` from the root. The harness uses synthetic
values and reports median microseconds per call over nine batches after
warm-up. Each batch has 20,000 calls (500 for 64 KiB). The table gives the
range of two medians per revision in an alternating baseline, candidate,
candidate, baseline run on the same Linux x64 test host with Bun 1.4.4.
Both revisions used the Wasm from `585337f6`.

| Operation | 585337f6 (µs) | Direct writes (µs) |
| --- | ---: | ---: |
| 45-byte key | 0.132–0.135 | 0.062–0.063 |
| Pair | 0.180–0.182 | 0.145–0.148 |
| Triple | 0.241–0.242 | 0.206–0.211 |
| Mixed Unicode | 0.728–0.732 | 0.639 |
| 64 KiB ASCII | 8.105–8.221 | 1.740–1.741 |
| D1 `changedRows` | 1.664–1.699 | 0.010–0.011 |
| JSON `changed_rows` ABI | 1.622–1.623 | 1.522–1.537 |
| Tenant prefix | 1.447–1.466 | 1.292–1.308 |
| Turn URL | 1.013–1.039 | 0.956–0.965 |

`changedRows` now projects the numeric field directly from the D1 result.
The compatible Blood operation remains separately tested. The microbenchmark
excludes database, network and Worker scheduling time. The checksum matched
in all four runs. Wasm grew once by 64 KiB to 1,441,792 bytes during warm-up,
with no growth during timed batches. Linear memory records a high-water mark;
it cannot measure JavaScript allocations or prove that all workloads plateau.

`encodeInto` writes into a borrowed region. Use pointers synchronously before
another write; reserve every field together. A single field can retry after
growth. Multi-field writes count UTF-8 bytes only if the worst case exceeds
available space. Turn URLs no longer need four intermediate encoded arrays
and a joined array. Six thousand generated single, pair and triple inputs
matched the previous bytes, including malformed UTF-16. The runtime rejects
oversized output lengths before decoding. Sensitive calls still use a new
instance and clear its entire memory in `finally`.

See the [streaming, turn, cold-start and saturation measurements](../bench/RESULTS.md#blood-streaming-and-turn-decisions) for the subsequent changes and limitations.

## Build and test

Use Blood 0.0.26 with Homebrew's **macOS 15 arm64** builds of LLVM and
LLD 23.1.8. The macOS release used to package LLVM affects code generation
even at the same compiler version. The [CI job](../.github/workflows/ci.yml) verifies the
compiler archive checksum and tool versions. Set `BLOOD_BIN`, `BLOOD_CC`
and `BLOOD_WASM_LD` to override executable discovery.

On the macOS 15 arm64 runner, install `llvm@23` and `lld@23` with fresh
Homebrew metadata. On newer Macs, use the same `arm64_sequoia` bottles
in a temporary prefix. The reference SHA-256 digests from Homebrew are:

- LLVM: `a5ff1288cd2bcfbc23d809ff2622aaf34f4ed73fbf9f9d433d128cc50732a164`
- LLD: `967537689627593b04c9e1caa9b3df54da7870262af57de6850e99bfce235234`

The build script passes `--compress-relocations --strip-debug` to the pinned
Wasm linker through a temporary executable. This removes padding in the code
section without changing the optimization level or the exported interface.
The script deletes the executable with the build directory. See the
[paired measurements](../bench/RESULTS.md#fragmentation-portals-and-wasm-linking).

Point `BLOOD_CC` and `BLOOD_WASM_LD` at the extracted `bin/clang` and
`bin/wasm-ld`. For an unrelocated bottle, set `DYLD_LIBRARY_PATH` for
the build only to the LLVM and LLD `lib` directories followed by the
Homebrew Z3 and Zstd `lib` directories. Remove the temporary prefix afterwards.

```sh
bun run build:blood --check
bun run build:ui && bun run check:client-bundle
bun run check:quality
bun run test
bun run test:workers
```

`--check` loads the workspace into a fresh temporary database, checks,
lints, runs the native suite, builds, [validates signatures](../scripts/blood-abi.ts)
and compares every byte with the committed binary. To replace the binary
after an intentional source change, use `bun run build:blood`, then rerun
`--check`. Ordinary host tests use the committed artifact.

Blood 0.0.26 requires the temporary database outside the checkout. Use
an external system temporary directory for the build. The retry status
now owns its reason string under the compiler's stricter borrow checks.
At `8e33f498`, the artifact was 13,878,671 bytes
(4,098,386 with macOS `gzip -nc`), down from 18,800,888 bytes on
`ebc36b85`. SHA-256:
`756ff76e49c0f0e559c495a4c04522899d74c439f5e1e517203a4576690f30a2`.

At `1649eb4a`, `session_host_history` brought the module to 13,879,038
bytes with 2,582 exports and zero imports. SHA-256:
`8d7f2526325815b66f5e5ebd3b7ed36fb41a11359c2b198bb32a7406213af665`.

`session_host_observation` and `session_host_poll_reason` add 940 bytes
and two exports. The pinned build reproduced 13,879,978 bytes, 2,584
exports, zero imports and SHA-256:
`a449e546f5aaf5a09c633f47c3fba1ee2b27b6c0f9b0657f705dd73dfbbd397d`.
All 1,792 native tests passed with zero Blood lint findings.

## Structural verification against main b7039e5e

- The aggregate remains available for compatibility. Production code imports
  domain adapters directly. Browser entry points use shared declarations and
  [browser contracts](../web/shared/contracts/README.md). The UI build checks
  dependencies; the client gate checks all emitted files, including binaries.
- The 800-line check covers backend Blood sources and tests. Splitting 64
  files preserved the prior bytes with the original local toolchain. The
  macOS 15 reference build after the SSE changes is 19,677,118
  bytes (5,267,079 with macOS `gzip -nc`), 2,581 exports, zero imports,
  SHA-256 `9277004d235d0e0d8e928011ecde6dee92ef796f83edcacffbf99a02d36055e1`.
  All 1,785 native tests passed with zero lint findings.
- Local comparison with main matched 5,015 tenancy outcomes: 25 × 25 ID
  combinations across eight checks, including invalid Unicode, plus 15 row
  counts. Unrelated cyclic and BigInt fields stayed outside the ABI.
  Three local Bun runs of 50,000 `changedRows` calls on a reused result
  measured 1.00–1.04 µs per call through Blood versus 0.007–0.014 µs for
  main's direct field read. This measures adapter overhead, excluding D1.
- Consent, delegation, quota, owner checks, review, cancellation and settlement
  still have TypeScript policy. Keep transactional rechecks and host effects
  in place. Separating further pure decisions requires independent parity
  evidence, particularly for stale grants and cancellation racing settlement.

## Historical evidence

The records follow the original section order. Each file gives the source
revision and line range, including failed attempts and qualification limits.
Timing comparisons use the baselines and machines named in each record.

### Integration and inventories

- [Integration with main and regression limits](evidence/blood/integration.md)
- [Source layout and loading paths](evidence/blood/layout.md)
- [Ported modules and host responsibilities](evidence/blood/ports.md)
- [Portability, verification and Stow rehearsals](evidence/blood/verification.md)

### Performance and migration records

- [Boundary costs, batching and early migrations](evidence/blood/boundary.md)
- [Mailbox, provider, session and native writer](evidence/blood/lifecycle.md)
- [Workspace sync, turn control and accounting](evidence/blood/turns.md)
- [Workspace review, publication, checks and access](evidence/blood/workspace.md)
- [Messages, checkpoints, Slack and control plane](evidence/blood/ingress.md)
- [Repository routes, GitHub review and execution checks](evidence/blood/review.md)
- [Runtime gates, footprint, setup and GitHub ingress](evidence/blood/runtime.md)
- [Slack ingress, telemetry, jobs and memory](evidence/blood/events.md)
- [Session host, transfers, teams and access](evidence/blood/transfer.md)
- [Alerts, commands, automation and Slack intake](evidence/blood/automation.md)
- [Workspace authority, agent routes and browser grants](evidence/blood/agents.md)
- [Identity, tenancy, sign-in and vault](evidence/blood/identity.md)
- [Stow, browser supervision, channels and brokers](evidence/blood/brokers.md)
- [Objectives, feedback, settings and Worker ingress](evidence/blood/objectives.md)
- [Dispatch, queue recovery, settings and token handling](evidence/blood/dispatch.md)
