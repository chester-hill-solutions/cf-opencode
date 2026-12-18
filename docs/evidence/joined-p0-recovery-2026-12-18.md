# Joined P0 recovery and workspace rehearsal (#695 / #464 / #485)

Base: `80f7fb0533fa0181f5de45c89130617d3863f333`, rebased onto `abc7a759a8d7186c5326f8fa79f1d81d72ad6535`, on
`delivery/695-464-485-recovery-p0` (2026-12-18). Synthetic local fixture and
evidence only. This is not a deployed or hosted host qualification and does not
advance any roadmap gate or authority hold (#456/#455/#452/#459 remain in force;
current store authoritative).

## Scope

The fixture [joined-p0-proof.mjs](../../bench/hybrid/standalone/joined-p0-proof.mjs)
composes existing primitives without adding a parallel authority:

- **Original approval -> controller association.** One fixed pilot approval
  binds objective ID/revision, goal, criteria, assignment, creator, owner hash,
  conversation key, tenant/agent, repository receipt (binding ID, base/working
  branch, base commit), permission (read/write paths), target slot and monetary
  limit into an approval digest. The synthetic loopback
  [controller service](../../scripts/repository-runtime/controller-service.ts)
  and [client](../../scripts/repository-runtime/controller-client.ts) admit it
  once through the authenticated `admit` operation, return the existing
  association on duplicate admission, resolve only that identity/binding, and
  refuse changed owner, turn, or approval identities.
- **Approved turn -> operation/effect IDs -> fencing.** The
  [fencing reference](../../bench/hybrid/standalone/fencing-reference.mjs)
  allocates owner generation 1, starts the operation with a Settings hold and
  `prompt`, `workspace-edit`, `usage` effects, marks dispatch before each
  effect, records the committed Stow parent/selected pair for `workspace-edit`,
  and retires the hold once all effects are committed. A separate unknown-usage
  operation leaves its hold and `unknown` effect intact across authority
  reopen; a successor generation 2 refuses stale-fence dispatch, after which
  the fixture re-reads and asserts the same hold row and `unknown` effect.
- **Stow parent/selected -> independent Git/check evidence.**
  [continuity](../../scripts/repository-runtime/continuity.ts) commits the
  approved turn's `patch_contract` operation through the pinned native Stow
  0.4.4 workspace. The fixture deliberately retires the terminal SQLite receipt
  writer after Stow publishes, restarts Stow and the ledger, and recovers the
  original committed outcome by operation ID. `verifyStowSource` reconstructs
  the Stow parent and selected revision against the clean Git base, tree,
  modes, bytes and retained patch; an in-process independent Ed25519 checker
  verifies the original snapshot and its signature. The fixture records a
  checkpoint/export at the selected revision before competing identical-content
  writes advance HEAD and keep a readable loser.
- **Read-only owner recovery after lost acknowledgement and head movement.**
  The launch directory is deleted before opening a fresh in-process reader handle. Repeated
  recovery returns the original committed selection with the advanced HEAD,
  `recoveryWrites: 0`, and the original checker verdict. It refuses a
  substituted later revision with identical bytes, wrong operation/parent,
  changed turn/objective/approval, and changed tree/patch fields. Changed
  owner/turn/approval identity lookups fail at the controller mapping. `openRecovery` is a read-only handle with no prompt or dispatch path; the
  fixture does not invoke a prompt-dispatch API during recovery (structural
  property, not a separately instrumented dispatch counter).
- **#464 / #485 on the same joined Stow store and ledger.**
  [workspace-lifetime](../../bench/hybrid/storage/workspace-lifetime.ts)
  acquires Stow owner generation 1 on the exact Objective ledger/data
  directory. A workspace-tool conflict from the joined parent retains exact
  executable bytes (mode 0755) while immutable artifact HEAD remains the
  advanced revision; inspection/discard/replay issue zero Stow writes and keep
  the candidate readable. A generation-2 takeover refuses the old handle
  without moving HEAD. A lost-acknowledgement edit with withheld inspection
  returns `unknown`; disposal transitions the workspace to `draining`, refuses
  later writes, and releases once after the terminal committed receipt is
  recorded, with one disconnect and no repeated release. Review rejects the
  conflict candidate against the current head, and a clean restore from the
  selected revision checkpoint restores exact tree/mode/bytes, excludes the
  later head/candidate/pending revisions, and matches Review head.
- **Minimal fixture seam.** [objective-stow.mjs](../../bench/hybrid/storage/objective-stow.mjs)
  exposes a read-only `backup(workspaceID)` (checkpoint + export at current
  head); [continuity.ts](../../scripts/repository-runtime/continuity.ts)
  forwards it so the fixture can retain the exact joined selected revision
  checkpoint before HEAD moves. No production runtime, route, binding or schema
  is changed.

## Local verification

Run from the repository root with cache-backed installs already present:

```sh
bun --no-env-file --no-install test tests/joined-p0-recovery.test.ts
bun --no-env-file --no-install bench/hybrid/standalone/joined-p0-proof.mjs
bun --no-env-file --no-install test tests/joined-p0-recovery.test.ts \
  tests/repository-runtime-proof.test.ts tests/repository-stow-source.test.ts \
  tests/repository-store-map.test.ts tests/repository-controller-service.test.ts \
  bench/hybrid/storage/objective-stow.test.ts \
  tests/standalone-workspace-ledger.test.ts tests/work-register.test.ts
bun --no-env-file --no-install scripts/smoke-repository-runtime.ts
bun --no-env-file --no-install run test:workers \
  test/repository-result.test.ts test/repository-cold-recovery.test.ts \
  test/repository-result-ledger.test.ts test/workspace-file-tools.test.ts --maxWorkers=1
```

Observed locally on Darwin arm64 Bun 1.4.4 / Node 26.3.1:
- New joined test passed six observed runs including twice in a row
  (deterministic repeat), 1 pass / 20 expect calls each run; CLI fixture
  emitted the same field set and exit 0.
- Focused 8-file Bun suite: 55 pass, 0 fail (2,509 expect calls).
- Repository runtime OpenCode/vitest smoke: 6/6 scenarios passed (complete,
  failed, stop, late, settling, unknown), including the continuity backup
  addition.
- Focused Worker suites (repository-result, repository-cold-recovery,
  repository-result-ledger, workspace-file-tools): 36 pass, 0 fail across 4
  files with `--maxWorkers=1`.
- Quality: `bun run check:strict-types` passed (189 existing gold diagnostics,
  no baseline changes); `bunx tsc -p tsconfig.tests.json --noEmit` and
  `bunx tsc -p tsconfig.worker-tests.json --noEmit` passed; scoped ESLint on
  the changed files produced 0 errors (2 ignored-file warnings for `.d.mts`);
  `check:lint-ratchet` 1,675 files / 868 existing identities, no new debt; `check:dry` 51/433 and 30/270 clones
  and duplicated lines (within existing 51/433 and 30/270 baseline); telemetry
  8 spans / 38 lifecycle events, no Sentry; `check:file-size` 4 existing files
  over 800 lines and no growth; `check:config` configs agree; work-register
  tests 5 pass / 2,033 expect calls. `git diff --check` clean. Generated probe
  bundles were built locally before strict-types (no generated files are
  committed).

## Limits and open questions

- **Synthetic local only.** The fixture uses a loopback controller root with
  owner-only filesystem permissions, a shared bearer token, unkeyed digests, a
  local in-process Ed25519 checker and a local pinned Stow process. It is not a
  deployed or hosted controller, independent signer/custody, hosted CI, Linux
  guest, QEMU, or whole-host power-loss/power-reset proof. #456 authority,
  #455 custody, #452/#459 fencing and #475 activation holds stand; no gate
  transition.
- **Reader resolution seam.** The fresh in-process reader handle still resolves
  through `resolveObjectiveStore(controller, ...)` from its configured
  controller root; this fixture uses the authenticated controller service/client
  for admission and resolution checks, but does not wire the reader process
  itself (or spawn a separate OS process here; the runtime smoke covers the
  child-process reader) to the client. That remains the next small production-boundary decision (and the
  same root ownership/unkeyed-map limits apply).
- **Synthetic request descriptor.** The `workspace-edit` effect request carries
  the fixture placeholder `parent: "seeded-base"` plus operation ID; the real
  Stow parent/selected revision pair is recorded in the effect completion
  result and independently checked through continuity/Git reconstruction.
- **Fixture ownership only.** Stow owner generation and disposal come from the
  fixture `workspace-lifetime.ts` over the Objective ledger, not a production
  admission/ownership record. #485 discard runs through the existing embedded
  workspace-tool/ledger contract without the full standalone composer
  conversation admission/cancellation retirement matrix, and restore uses a
  bounded in-memory destination object set rather than a fresh pinned Stow
  service.
- **Scope limits retained.** The fixed two-file mills exercise remains
  hard-wired; no symlink/rename/large/binary policy, multi-attempt/multi-result
  conversation model, external publication, browser exposure, deployed
  recovery or acceptance decision is added. Unknown billing is represented by
  the synthetic fencing effect/hold path, not live provider/Settings pricing.
- **Open questions.** Should the reader resolve through the authenticated
  controller client next, or should the controller map gain keyed integrity and
  crash-safe fsync first? Should the fixture owner/disposal state machine move
  into the shared #457 ledger adapter and participate in #485 terminal
  dispositions by default? Where will the production independent checker key
  live and how is rotation/custody proven under #455/#461?
