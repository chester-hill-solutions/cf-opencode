# Portability, verification and Stow rehearsals

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](ports.md) · [Next](boundary.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 771–839, 864–1114.
Results and references to “current” apply to the revisions described below.

- [Integration inventory](#integration-inventory)
- [Native writer, recovery and delivery verification](#native-writer-recovery-and-delivery-verification)
- [Runtime and validation follow-up](#runtime-and-validation-follow-up)
- [Public contract follow-up](#public-contract-follow-up)
- [Stow RC5 qualification](#stow-rc5-qualification)
- [Cross-version controller and offline migration rehearsal](#cross-version-controller-and-offline-migration-rehearsal)

## Neutrality and open ticket alignment

The zero-import wasm module runs the same decision code on Workers and the
standalone Bun host, so ported policy no longer depends on Worker bindings or
transports. Relative to the open tickets:

- **PORT-5b.1 (#488)** — the Blood backend is a real pure-Wasm candidate with
  measured size, startup and per-call latency, no ambient imports and explicit
  output bounds. Process supervision and native execution remain separate
  native candidates.
- **PORT-2 / PORT-3 (#458, #459, #487)** — job vocabulary/payload/owner/
  coalescing, admission/turn state and budget/lease rules are already in Blood;
  scheduler, storage and transactional adapters remain TypeScript.
- **PORT-6 (#462)** — decision modules can compile without Worker globals; the
  Worker composition root still owns bindings, telemetry and transports.
- **Neutral caller surface / G1-C (#849)** — questions, permissions, turns,
  tenancy, approval, workspace checks and Slack/workspace command decisions
  share one implementation across clients and hosts; hosted isolation still
  requires brokering credentials and removing strict-mode fallbacks.
- **#459 / #695 / #802 / #458 / #487 / #803** — usage-ledger conflict/aggregation
  rules, conversation-usage replay decisions, ledger cutover snapshot
  assembly, conversation session lifecycle, cleanup-usage, idle-close,
  final-reply outbox, native execution usage, native-writer intent and
  settlement, `TurnNativeWriter` state-machine, Stow native-writer host and
  proof-store reference decisions, recovery/missing-session policy,
  native-check grant/admission and grant-request parsing policy, objective
  mailbox operations, agent-name quota, scheduler job/observation policy,
  provider request normalization, reply/stream construction, workspace
  lifecycle profile/discard/legacy-cleanup decisions, workspace-sync
  route/status/manual/record decisions, workspace repository-route
  route/preflight/default/selection/tombstone/storage-gate and reply decisions,
  turn-reply/queue/cancel/status/route/
  transfer-source decisions, same-turn retry decisions, conversation
  turn-observation decisions, conversation budget-reservation
  acquire/dispatch/release decisions, conversation accounting-cutover
  preview/proof/log/inspection/snapshot/plan/apply decisions and conversation
  runtime-upgrade pending/resume/plan/apply decisions, conversation
  delivery-control steer/stop/cancel/deferred-stop decisions,
  conversation-side lease intent/retry/acknowledgement decisions, conversation
  admission enqueue/drain/dispatch/accept decisions, immutable workspace-check
  turn-owner/freshness/upload/embedded/route/review decisions, workspace-access
  request/live-link/scope/observe/resume decisions, workspace-review
  selection/comparison/route/restore decisions, workspace-publish
  route/binding/access/stage/receipt/evidence decisions, workspace file-tool
  validation/intent/result/registration decisions, workspace-check dispatcher
  notification/usage/receipt/notify/claim/complete/reconcile decisions,
  message-pipeline intake/maintenance/delivery/queue/admit/replay/dispatch
  decisions, checkpoint archive/publication/retry/capture decisions,
  source-checkpoint capture/download/verification/status decisions, Slack
  adapter event/routing/brief/prompt/delivery/stop/card/API decisions,
  control-plane answer/form/permission/question/observation decisions,
  operator-reconciliation preview/apply/ack/clear decisions, container
  image-selection/start/freshness/snapshot decisions, startup-context
  selection/observation/metadata decisions, workspace project setup/offline
  setup source/report/route/store decisions, workspace-check
  registration/collector/source/stream/preflight/repository-route decisions,
  archive-key ring selection, branch-receipt projections, provider
  repair/onboarding, turn-execution streaming/pump/settlement/permission/
  question decisions, repository-import, GitHub review journal/automation/
  runner, turn-native-check, native-check registration/maintenance/revoke/passive-route,
  webhook delivery/settings, Slack adapter,
  workspace team directory/membership/invite/join/role/route/index decisions,
  alert source fan-out cap/concurrency/validation/legacy/aggregate decisions,
  conversation readiness, control-plane and conversation-automation decisions
  now run in Blood alongside accounting and reservations; `recovery-actions`
  is covered by `recovery_actions.blood`. GitHub review preview, Worker routing,
  authentication, settings and provider channels also use Blood plans.
  Transport parsing, SDK schema declarations and some host guards remain in TypeScript.

## Verification record

Integrated commit `2365da89` on macOS arm64. The individual measurements below
were taken on their respective branches and can differ from this build.

| Check | Result |
| --- | --- |
| Blood build, check and lint | Passed, zero lint findings |
| Blood tests | 1,781 passed |
| Bun tests | 1,701 passed in 226 files |
| Workers integration | 1,221 passed in 168 files |
| Typecheck, quality and configuration | Passed |
| UI build and client bundle | Passed |

The package has 549 Blood files, including 254 test suites, and
186,922 lines. There are 2,576 `@export` declarations and 2,581
Wasm exports, including memory and runtime symbols. The artifact has zero imports.

Four suites (workspace access, turn reply delivery,
workspace checks and container image) ran separately with one worker. The
other files ran in batches of up to twelve with two workers. Timeouts were
unchanged. ESLint excluded only the three unrelated `.eval.*` snapshots.
Two independent clean builds with Blood 0.0.22 matched byte for byte.

The remaining inventory includes 18 TypeScript files (456 lines)
under `src/` outside the Blood directory without a direct Blood import. This is
a search aid: type declarations, runtime adapters and modules that delegate
indirectly are included. Some files with an import still contain decisions.

### Integration inventory

The branch started at `167dc34f`. Against `main` at `4749fd61`, a
three-way trial merge reported 168 conflicting paths, including 149
under `src/`. The results above apply to the migration branch alone.
Reconcile changes to the controller, Worker, CI, tests and quality
baselines before repeating the public contract comparison and full suite
against the integrated tree. Compare new exports against current main too.

The 18 files without direct Blood imports break down as follows under `src/`:

- `agent-providers`, `slack-policy` and `workspace-team` supply types.
- `agent-preferences`, `workspace-review`, `workspace-automation`,
  `github-review-preview-contract` and `slack-automation-destination-contract`
  expose paths, types, browser rules or public schemas. Keep the exported
  Slack Zod oracle for compatibility; the backend uses `destinationExpectation`.
- `slack-actor`, `provider-egress-entrypoint` and `workspace-egress-entrypoint`
  delegate verdicts or routing and perform logging, binding or fetch effects.
- `agent-tool-token`, `conversation/mutation`, `log`, `opencode` and
  `opencode-proxy` wrap hashing, transactions, native error conversion,
  logging, SDK calls and transport.
- `branch-status-app` registers MCP resources; `soul` contains prompt text.

A synthetic local Bun probe returned `true` from an isolated callback in
1,601 µs per call, including instance setup and wiping. Decoding and parsing
the same four bytes alone took 0.045 µs (median of seven batches, 30 and
100,000 calls respectively). Keep the single JSON decoder and both wipes.
The useful optimization target remains the number of private calls.

[CHS #371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371)
and [#395](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/395)
merged. Both offline subsets, manifests and licenses matched the combined
revision `9efa3f31b20a1a98c86a7612c085075f99f80471` byte for byte.

### Native writer, recovery and delivery verification

The build with SHA-256 `233aa654496b05713663366d8f101f611ee6fc99726444f16afb8e8238ca8070`
added 37 Wasm exports and preserved all prior names and kinds. Against
`d80fd24a`, 57 proof-store traces (including storage keys and ordering),
198 offline fixture cases and 440 issuer responses matched. Another 3,926
outbox comparisons covered equal timestamps, pruning, acknowledgements,
capacity and wake times. All 7,200 graph comparisons matched the original
object ID, size, depth, duplicate and path predicates. Proof bytes,
hashing and storage calls remain on the host. Blood supplies the ordered
chunk ranges, validation decisions and refusal messages. Saving and
reading a 1 KiB synthetic proof in memory took 200 → 236 µs median over
23 trials; 48 KiB took 2.05 → 1.65 ms and 500,000 bytes took 18.1 → 15.7 ms.
These local timings exclude durable storage latency.

Automation rule and delivery projections matched 2,890 comparisons. A
detached snapshot preserves getter order before removing private task text
or projecting delivery flags. On the small fixture, the delivery-capacity
check dropped from 1.88 ms to 7.5 µs; the rule-enabled check went from
3.5 to 5.2 µs. Full private projections still use isolated memory.
The lint allowance fell from 686 to 673 identities, and the 40-token
duplication ceilings fell from 28 to 27 clones and 244 to 237 lines.

### Runtime and validation follow-up

At `0574a85f`, the zero-import module was 19,484,165 bytes with 2,517 exports
(SHA-256 `2223eed1f0062c2ed36ed65fc3e5670c085faa7f953e9a84204975bfd21acdbc`).
Seven fresh Bun imports took 171.3 ms median (169.3–198.7 ms). Blood ran
1,744 tests and Bun ran 1,666 across 225 files. Workers passed 1,202 tests in 166 files. The workspace-checks run
logged two `Network connection lost.` exceptions while all 21 tests passed.
Lint identities dropped from 689 to 686 and the conversation
file limit from 467 to 464 lines.

The CHS encoding subset at `b1f7ef39bbf697d83cb582b4bb0c592bb9f5d975`
provides UTF-16 ordering. Differential checks covered 4,096 blocker lists,
428 busy/error traces, 2,018 trace IDs, 8,072 archive projections, 256
readiness results and 128 warm-runtime combinations. Median times in ns
before and after: trace 8.7 → 8.5, archive metadata 14.7 → 18.1, cached
readiness 77.7 → 35.2, suffix labels 56.2 → 63.2. Canonicalizing empty
and singleton lists improved from 31 to 16 and 49 to 9 ns. Restoring
the original JS strings by index preserves lone surrogates but costs more
for larger lists: 0.152 → 1.383 µs for five, 2.266 → 19.357 µs for 64.

The provider request, reply, prompt, history and response-message calls
previously retained input in shared memory. Private instances matched all
220 comparisons including refusals. Small-call medians rose from 1.7–9.9 µs
to 1.25–1.69 ms, including clearing the private memory. Completion projection
uses shape and numeric observations so tool arguments and model output stay
in JavaScript. MCP receipt projection keeps extensions in their original
order and excludes `__proto__` at both levels. The SDK output schemas remain
available to clients. Wire-format projection, exported Zod schemas, Unicode
regex observations and Intl timezone probes still run on the host.

The validation tranche passed 1,758 native tests, 1,683 Bun tests across
225 files, and 88 focused Workers tests across 11 files. Configuration,
browser bundle, typecheck and quality passed. The zero-import artifact
had 2,536 exports, 19,590,240 bytes and SHA-256
`7bcd69daf7f4ac9df4d43223f087b3a947703cfb19fbed8255c4134430c87d85`.
Differentials against `0574a85f` matched 1,233 daily rule cases, 1,732
quota cases, 933 completions, 408 protocol requests and 100 MCP receipts.
Zod 4.6.7 counts Unicode code points for string limits. String iteration
keeps those limits in the standalone controller without a Zod dependency.
Transfer storage, offer and result projections that handle private text
now use short-lived instances. The provider isolation rerun measured
1.90–2.11 ms under concurrent verification load.

The next build added the branch grant limit, expiry and membership status
plan, objective slot and refusal checks, and the automation timing schema
and receipt mappings. It passed 1,760 native tests, 1,689 Bun tests across
226 files, 64 Workers tests across ten files and 420 timing comparisons.
The webhook test deliberately faulted a receipt write. Typecheck and quality
passed. The compiler found all 1,904 original exports; its mismatch list
gained no new symbol names. The seven follow-up structural checks passed.

Webhook creation previously left the generated secret and credential path
in the reusable instance. Settings, signed payload, and stored automation
calls now use private instances where those values or private task text can
appear. In 675 comparisons across 45 calls, results and refusals matched
the reusable ABI. Small delivery-capacity probes increased from 2.5 µs to
1.52 ms and settings application from 10.3 µs to 1.31 ms. This is a per-call
cost, including wiping parser memory. The focused webhook suite passed
11 Bun tests and 35 Workers tests across four files.

The calendar and provider policy follow-up matched 576 schedule comparisons
(including the sequence of Intl observations), 2,184 message-schema results
and 408 provider requests. Cases included the skipped day in Apia, the
half-hour transition on Lord Howe Island and the Toronto fold. Alternating
50 batches of ten local calls gave medians of 448.8 → 457.9 µs on an ordinary
Toronto date and 422.7 → 431.4 µs across the autumn fold. Blood chooses
which offset to try and when to stop. JavaScript retains native timezone
observations, Date round trips and RegExp coercion. Provider schemas use
a cached descriptor so the controller never imports Zod to load the portal.

### Public contract follow-up

Against `167dc34f`, the compiler found all 1,904 exports across 331 original
TypeScript files. Restored literal, tuple, predicate, parameter and method
return types. Separate class declarations with private members cannot be
compared directly: seven public member comparisons still failed assignability
despite identical printed signatures. This check does not prove full equivalence.
All 53 checked runtime constants and tables matched the original types.
The descriptor adapter again shares objects and preserves ordinary property
lookup, including undefined for unknown jobs. All 86 descriptor and reverse
lookup comparisons matched. The tenancy guard now checks direct use of the
Blood seed getter as well as literal paths. The follow-up tests are separate
from the full suite above.

### Stow RC5 qualification

[RC5](https://github.com/chester-hill-solutions/stow-s3/releases/tag/0.5.0-rc.5)
closed [#210](https://github.com/chester-hill-solutions/stow-s3/issues/210)
with checkpoint compatibility and an offline conversion command. Keep
0.4.4 pinned: existing stores require conversion on a separate working copy.
No existing store was migrated. Both Linux archives matched the published
checksums. Executable SHA-256:

- ARM64: `72a21ec32c0ee99477b06787db4ef1622e0ed5a5cb9de5f73f791cdbcadc8a26`
- AMD64: `23f5b97dca53918d9252d559234f0cca21dd667b6f3014c95dece4b771d16950`

With ARM64 Bun 1.4.5, both executables passed fresh prepare, readiness,
signed import, restart, secret rotation, retry, conflicting root refusal
and shutdown on isolated tmpfs. The AMD64 executable ran under emulation.
Emulated AMD64 Bun rejected both `ca1717a5` and `c0fcdaf8` at the same
`v128` local in function 50. A minimal SIMD probe crashed Bun 1.4.5 under
QEMU, which reported no AVX support.

Native Linux x86-64 (AVX2, Docker 29.7.2) passed at `dd03d10e`. Bun
1.4.5 imported the committed backend, ran the 4 MiB graph predicate and
reported zero imports and 2,581 exports. The Dockerfile build used the
tracked source tree with the optional Crab binary absent. Both images
passed the same 28 checks in `scripts/smoke-container.sh --existing-image`,
including native readiness, S3/file round trips, checkpoint and cold restore,
identity preservation, account seeding and startup serialization.

| Stow | Image bytes | Local Docker image ID (SHA-256) |
| --- | ---: | --- |
| 0.4.4 | 213,839,684 | `2dd4924f1170a057b3e6ed06ce116d87da5dec58a4b858425f7ec526b4916a69` |
| RC5 | 216,825,986 | `153c7027d87fc53cbf3225e8cd4ff74f3af1191f1dcc8fd5b1b1707f0263f217` |

The RC5 image replaced only the Stow executable in the stable image.
The temporary smoke script changed only the expected executable digest.
Each run used its own disposable stores and restored its own archives.
### Cross-version controller and offline migration rehearsal

At `62cbe3c3` on native AMD64, two runs of the smoke fixture changed
the recipient image and expected binary digest at cold restore. The
0.4.4 source stopped before recovery. Both runs restored its workspace
and state archives to fresh RC5 containers, wrote a new marker and
captured a second pair of archives. Fresh RC5 and 0.4.4 recipients each
restored the second pair, including the marker. Each recipient survived
SIGKILL and restart with the original workspace ID, file and S3 bytes
and content type. In both runs a fresh 0.4.4 recipient restored the
original pair without the later marker. Both original archive hashes
matched before and after rollback. These were local, sequential tests.

Separately, a disposable AMD64 filesystem store contained a 1,048,832-byte
binary object and a pending upload with one part. After stopping 0.4.4,
RC5 ran `migrate --from copy --to converted` on a copy in a private
directory. Signed reads on the read-only Blood destination and a fresh
read-only 0.4.4 rollback copy matched object bytes, SHA-256 response
header, ETag, content type, custom metadata, part number, size and ETag.
All original backup files retained their hashes.

Keep the stable pin pending release and a per-store eligibility review.
[RC5 restrictions](https://github.com/chester-hill-solutions/stow-s3/releases/tag/0.5.0-rc.5)
exclude capacity bindings, guarded saves, retained receipts and recovery
holds. Each framed record or part must fit in 512 MiB. Never convert or
roll back in place. Preserve later writes for reconciliation. The
workspace archive test does not establish filesystem format compatibility.
No production data, remote R2 restore or live cutover was tested.

The controller invokes `workspace prepare` and `workspace serve`.
Restore its paired workspace and state archives together; never point
the filesystem converter at these archives. Separately, the managed
importer in `scripts/managed-stow.ts` can run a persistent filesystem
store. Inventory each such scope and its authority records before
conversion. Verify deployed image digests and rehearse recovery from
representative R2 copies before authorizing a production change.

On Linux ARM64, a disposable 0.4.4 filesystem store held one binary
object with custom metadata and one pending multipart upload. With all
processes stopped, RC5 converted a separate copy to a new sibling directory.
Read-only signed requests verified object bytes, ETag, content type, custom
metadata and the pending part number and ETag. Starting 0.4.4 read-only
on another copy of the untouched backup reproduced the same results.
No live store was involved. This does not qualify guarded or capacity-bound
stores.
