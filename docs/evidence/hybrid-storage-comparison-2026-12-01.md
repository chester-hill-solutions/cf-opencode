# Hybrid storage comparison — 2026-12-01

This is a bounded local diagnostic for the user's request to compare lightweight
Stow with a persistent service. The [master plan](../roadmap.md#hybrid-execution)
owns decisions and gates. Scripts and raw object/boot receipts are retained in
[hybrid-storage-2026-12-01](hybrid-storage-2026-12-01/compare.mjs). No application
runtime was changed, dependency installed, model called, task VM started or
service deployed. Temporary native Stow and workerd processes ran on loopback
with synthetic data; the native service used explicit local mode, isolated
environment and synthetic credentials.

## Plan validation summary

**Adjust; lightweight persistence remains unqualified.** Native filesystem Stow
and embedded Go Wasm in Node each passed eight common object checks. The native
service retained committed bytes after orderly stop/restart; the embedded memory
runtime correctly did not. Packaged Go Wasm also booted and returned binary bytes
in local workerd. This supports testing a real persistent embedded adapter next;
it does not select the production backend or close PORT-4a/5b.

## What the plan already covers well

The independent storage authority, fenced publication and lazy native executor
are still the right boundaries. The two object implementations passed:

| Common operation | Native filesystem S3 | Embedded Go Wasm / Node |
|---|---|---|
| Binary bytes, Unicode key and metadata/content type | Pass | Pass |
| Byte range | Pass | Pass |
| Empty object | Pass | Pass |
| Prefix listing | Pass | Pass |
| Conditional create rejects existing object | Pass | Pass |
| Stale ETag overwrite rejected; newer bytes retained | Pass | Pass |
| Two competing conditional creates have one winner | Pass | Pass |
| Delete removes object | Pass | Pass |
| Bytes after orderly close/reopen | Retained | Absent, as declared by `persistent: false` |

The workerd probe used static Wasm/runtime modules, no Node compatibility flag,
and instantiated Go inside a request. It opened an in-memory Stow instance,
created a bucket, wrote/read `[0, 128, 255]`, closed Stow and shut down Go. HTTP
200 and exact bytes were observed. This is a workerd engine/ABI boot probe;
the eight-operation matrix above ran in Node, not workerd.

Twelve existing Stow tests also passed: seven across `node-wasm-host.test.ts`
and `host-backed-streams.test.ts`, plus five in `content-object-host.test.ts`.
They cover real Go host streams, pinned reads, interrupted upload cleanup,
bounded caches/reservations, failed release retries, guarded saves, conditional
publication and listing. Their `MemoryContentAdapter` is a test fixture;
reopening that adapter does not demonstrate disk, DO or blob-store durability.

## Gaps, conflicts, or redundancies to fix

1. **Persistent embedded adapter is missing from this proof.** The memory
   backend cannot be the workspace authority. Implement the smallest adapter
   against Stow's existing content contract, using real durable storage and
   generation-checked publication. Avoid creating another object catalogue.
2. **Restart is narrower than crash recovery.** The native probe stopped and
   restarted the service cleanly using the same disposable data directory.
   Neither backend was qualified for power loss, abrupt process death, lost
   acknowledgement, backup/restore, multi-owner fencing or stale lease holders.
3. **Object parity is narrower than development workspace parity.** Modes,
   symlinks, directory semantics, Git metadata, dependency trees and native
   materialization/publication remain separate acceptance work. Do not infer
   POSIX semantics from the eight successful object checks.
4. **No performance result.** Raw receipts include one startup-plus-contract
   elapsed observation per implementation. They use different transports and
   include different initialization work. They are not cold/warm distributions
   or evidence of a speed ratio. Production limits and cost remain unmeasured.
5. **Artifact scope matters.** This tested local Stow package 0.4.3 assets, not
   the application's pinned 0.4.4 native artifact. Workerd was local Miniflare;
   hosted limits, eviction, CPU, memory and persistent-adapter behavior remain
   open. Requalify the exact selected release artifacts.

## Existing code/product references to reuse or extend

The clean sibling Stow checkout was
`140829f0e9a4e3eb960a750c4c1f0a24f37decf0`; its package manifest declares
`@chester-hill-solutions/stow-s3` 0.4.3. Assets were already built; these hashes
identify tested bytes without asserting a reproducible build provenance:

| Asset under Stow checkout | Bytes | SHA-256 |
|---|---:|---|
| `bin/stow-s3` | 15,186,642 | `c75f46eadfbc3d872e070b6490714d3e2ed55c7753e5ff1ec81d9db126253394` |
| `packages/stow-s3/dist/stow-runtime.wasm` | 4,711,952 | `4ce745af23cce43a515d9e50b2c682fbc5fe65fea49fbc02e0e993d84192d7df` |
| `packages/stow-s3/dist/wasm_exec.js` | 16,992 | `0c949f4996f9a89698e4b5c586de32249c3b69b7baadb64d220073cc04acba14` |

The comparison reused `Stow.start`, AWS SDK v3, `loadNodeWasmHost` and
`AsyncEmbeddedStow`. Extend `ContentStore`, `ContentObjectHost` and
`ContentAdapter` for persistent embedding. The retained
[comparison script](hybrid-storage-2026-12-01/compare.mjs) and
[workerd script](hybrid-storage-2026-12-01/workerd-probe.mjs) import those assets
from an explicitly selected built checkout; they do not modify it.

Measured environment: macOS 27.2.1 arm64, Node 26.3.1, Miniflare
`5.20261127.0-beta` package directory
`miniflare@5.20261127.0-beta+5e10526c4bd1f370`, compatibility date `2026-11-01`.
The original probes used a disposable copy of Stow source/dist/tests; retained
scripts were then verified against the same read-only sibling assets. No cloud
account or credential file was needed. Initial restricted loopback attempts
failed to bind; the same probes passed with local networking permitted.

## API impact and validation notes

No public API or production contract changed. The future adapter must honor
Stow's existing asynchronous content contract, including generation checks,
immutable chunks/records, staged publication, bounded streams, recovery holds
and explicit error outcomes. Persistent job/effect receipts and workspace
publication identities remain application authority responsibilities.

The selected first-release recovery policy is bounded CodeMode programs with
durable effect/job receipts and explicit reconciliation. Full interpreter
resume under R0-24 follows later. The initial workspace flow has one working
tree per task and one writer; mutations queue behind a native writer, while
readers can inspect clearly identified committed revisions. Separate parallel
worktrees are a later extension with ordinary merge/conflict handling.

## Final adjusted plan, summarized

1. Align and prove the current OpenCode harness with a deterministic provider.
2. Test one real persistent embedded Stow adapter against the native reference,
   using identical publication/restart/metadata fixtures; choose one authority
   from results. Keep the independent native service as the reference/fallback
   candidate without making its use an assumed decision.
3. Prove bounded CodeMode calls, durable effect/job receipts and explicit
   interrupted recovery without requiring arbitrary interpreter snapshots.
4. Add one lazy native job, fenced working-tree handoff and return to light
   work under the same session, turn and accounting owner.
5. Qualify declared workload/limits/recovery on exact shipment artifacts;
   only then ship. Full interpreter resume remains later R0-24 work.

## Handover items for engineering, enumerated

1. **Retained diagnostic reproduction.** Set `STOW_CHECKOUT` to the built Stow
   checkout, then run `node docs/evidence/hybrid-storage-2026-12-01/compare.mjs`.
   Set `MINIFLARE_MODULE` to the installed Miniflare v5 `dist/src/index.js`, then
   run `node docs/evidence/hybrid-storage-2026-12-01/workerd-probe.mjs`. Both
   require loopback networking, print a temporary receipt path and retain data
   only in newly created temporary directories. The Miniflare script uses the
   v5 `workers[].config.manifest` API; no version compatibility is implied.
2. **Raw receipts.** Inspect [common object results](hybrid-storage-2026-12-01/comparison.json)
   and [workerd result](hybrid-storage-2026-12-01/workerd.json). Their scope is
   exactly the checks described above. Both original and retained scripts
   passed; the JSON records the retained-script verification.
3. **PORT-4a storage maintainer.** Add the real persistent adapter and compare
   conditional publication, termination before/after commit, lost acknowledgement,
   competing writers, backup/restore and bounded large streams. Run the same
   fixtures on the exact native reference artifact. Record unsupported metadata
   explicitly and freeze resource/performance thresholds before measurement.
4. **PORT-5b.2 runtime maintainer.** Use the existing permission, scheduler,
   accounting and public recovery seams to persist effect/job identities. Fault
   the program boundaries and prove explicit recovery without blind replay.
5. **Release owner.** Keep PORT-4a/5b, PORT-G and product security/task gates
   open. These diagnostics neither qualify the full hybrid nor change existing
   publication holds, native-image receipts or hosted evidence.
