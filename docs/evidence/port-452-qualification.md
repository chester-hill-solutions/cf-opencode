# #452 · Local controller qualification, 2026-12-17

**Blocked for parity and authority transfer.** Base 4d7a55d (#751), macOS
arm64, Bun 1.4.4. Only disposable local processes, synthetic identities,
session replies and amounts. No provider or hosted execution. The
[roadmap](../roadmap.md#hybrid-execution) retains all release decisions.

## #487 · Offline standalone workspace checkpoint

`bun test tests/standalone-checkpoint.test.ts` exercises the [writer](../../scripts/standalone-checkpoint.ts).
A trusted offline caller supplies an already bound session, turn and operation,
a scoped standalone ledger lease, the exclusive local workspace object API,
a trusted `readWorkspaceCheckpoint` pin and a nonextractable AES-GCM key.
The caller must fence all source writers through the same ledger. The writer
cannot establish exclusion against an unrelated process mutating the source.

The writer holds the conversation transaction while checking the active owner,
idle state and pending index, exporting the selected revision and ancestors,
and writing a fresh encrypted object to a **different** private SQLite directory.
It uses the `put`/`head`/`get` subset of #465's `ArchiveRepository`. The local
adapter uses the ciphertext digest as version. Readback must match size and
digest, decrypt and pass `verifyWorkspaceSnapshot` against the original pin.
The source head must still match before the receipt replaces the previous one.
An interruption can leave an unreferenced immutable object. No pruning here.

This is a workspace-only logical set (16 objects, 1 MiB aggregate backup limit,
2 MiB encrypted object cap). It is not a split runtime/session checkpoint.
No key is exported or persisted by the writer. The test retains its generated
key in process across database reopen. Independent key recovery, host-selected
source/key provisioning and quota remain open.

### Configured checkpoint retry

Only a trusted admission host with a `checkpointRetry` binding can call
`checkpointRetry().schedule(at)`, `cancel()` and `status()`. Supply the same
conversation, request UUID, bound turn, workspace pin, source, key and private
archive on reopen. A wake carries only epoch, request ID and deadline. It
cannot authorize a different operation. Without the binding the host refuses
the capability and leaves its wake untouched.

The timer and startup sweep use the same handler. The ledger counts each
attempt before I/O. Receipt publication and wake removal commit together.
After a lost reply, the handler verifies the original immutable object before
considering another upload. A final read-only archive check can recover the
third attempt without a fourth upload. Exhaustion retains the prior receipt.
The Worker shares the three-attempt limit and 30-second delay; its split
archive, quota handling and physical alarm are separate.

Local evidence: `bun test tests/standalone-checkpoint*.test.ts` and
`bun run test:workers test/checkpoint-manager.test.ts`. The host tests use
SQLite reopen and controlled time, not process death or production activation.

## Reproduce from frozen root and runtime dependencies

```sh
bun test tests/port-qualification.test.ts tests/standalone-bootstrap-restart.test.ts tests/conversation-job-descriptors.test.ts tests/qualification-ledger.test.ts tests/standalone-wake-startup.test.ts tests/standalone-fetch.test.ts tests/standalone-session-jobs.test.ts tests/lifecycle-handlers.test.ts tests/work-register.test.ts
bun run test:workers test/port-qualification.test.ts
bun run test:workers test/qualification-ledger.test.ts test/usage-ledger.test.ts test/budget-reservation-helper.test.ts
bun run check:strict-types
```

## Same ordinary request · 2026-12-20

Base `35f67a5a` includes [#458](https://github.com/chester-hill-solutions/cf-opencode/pull/948)
and [#459](https://github.com/chester-hill-solutions/cf-opencode/pull/946).
The old Worker trace used `replaceQueue`, which standalone refuses with
HTTP 400. Both now use the [same ordinary body and key](../../tests/fixtures/fetch-session.ts).
A one-shot maintenance block on the immediate claim makes each host persist
its own queue, turn and retry. The default scope is the common path.

| Transition | [Private Bun Fetch](../../tests/port-qualification.test.ts) | [Local Worker Fetch](../../test/port-qualification.test.ts) |
| --- | --- | --- |
| Admission and loss | Two configured bearers, SIGKILL after both HTTP 202 receipts before dispatch. | D1 key, HTTP 202, conversation actor eviction before dispatch. Not workerd death. |
| Wake | Reopen the full inventory. No traffic or clock changes until both outcomes exist. | The existing test driver opens the actor, makes the named admission or observation due and invokes the real alarm. Not unattended scheduling. |
| Unknown | Kill after both prompt accepts before return. Reopen with no receipt. Original holds and renewed observations survive. | Lose the prompt reply. Observe without a terminal log and reconnect while held. No resend. |
| Settlement | Separate clean dispatch run with a terminal log. The ambiguous run stays held. | Supply the terminal log on the **same interrupted turn**. Observe again and reconnect after settlement. |
| Isolation | Peer denied status and replay. Cursor-zero SSE returns tenant output or no settlement. | Peer denied replay. Authenticated HTTP status and retries. Cursor replay is [separate](../../test/conversation-events.test.ts). |
| Replacement only | Refused before ordinary admission with the same key. | Two distinct tenant receipts. Default tenant session-start refusal reaches the retry limit. The second queue is cancelled before eviction. A second tenant key does not provision another D1 agent with the same primary key. |

The [shared outcome check](../../test/helpers/qualification-ledger.ts)
compares the ordinary digest, original turn, one prompt tied to the dated
reservation, peer denial, replay, submit retry, public accounting and
exact Settings rows. Held: USD 0.10 reserved, no usage. Settled: one USD
0.01 source and aggregate, original retirement and no hold. Reconnect
must preserve even accounting timestamps. Runtime responses are fixtures.

### #458 · Retry and cancellation on the three shared jobs

| Job | Worker after actor eviction | Standalone after SQLite reopen |
| --- | --- | --- |
| `admission:retry` | [Named alarms](../../test/port-qualification.test.ts) match the original queue deadline and physical alarm at 5, 10, 15 and 20 seconds. Failure five ends that turn with `session_start_retry_limit`. A cancelled queue stays empty after alarm delivery. | [Fresh processes](../../tests/standalone-session-jobs.test.ts) use the same delays and terminal reason. A sixth open makes no session attempt. Cancellation while blocked cannot revive the head. Neither host sends a prompt on these paths. |
| `recovery:wake` | [Automatic recovery](../../test/conversation-jobs.test.ts) restores a missing observation, ignores a stale session and preserves a matching deferred observation. An explicit operator retry can still request an earlier check. | [Startup](../../tests/standalone-wake-startup.test.ts) preserves a matching later wake. The last unresolved receipt read retires the matching fallback in the same transaction so restart cannot reset the retry count. |
| `turn:observe` | Lost acknowledgement retains the hold until the original turn supplies terminal usage. Running turns use polling, backoff and deadlines. | An interrupted dispatch with no receipt gets five renewals at two seconds. The sixth unresolved read ends automatic lookup, not liability. A stale token cannot read again. |

Session-start failures are distinct from capacity or maintenance deferrals.
The five-renewal receipt limit is specific to standalone pre-acknowledgement
recovery. It is not a cutoff for observing a running provider turn.

**Standalone capability limit:** only `admission:retry`, `turn:observe`
and `recovery:wake` are supported by default. The [policy](../../src/conversation/job-policies.ts)
refuses `checkpoint:retry`, `legacy:bootstrap`, `lease:renew`, `container:idle`,
`check:notify`, `reply:deliver`, `workspace:sync`, `automation:run`,
`github-review:run` and `harness-feedback:verify`. **Bootstrap is unacknowledged.**
The [restart probe](../../tests/standalone-bootstrap-restart.test.ts)
checks that even an untyped ACK fails and the original scheduled marker
remains unconsumed. Its later synthetic transaction is not a host ACK.

The private host only supports configured keys. It does not scan arbitrary
directories. The [startup barrier](../../tests/standalone-wake-startup.test.ts)
uses seeded states separately: B reconciles while A waits, and a context
read held across wake replacement returns stale. A stalled prompt during
sibling startup failure timed out before b796c768. Independent re-review
accepted the fix for preconfigured SQLite bindings only: register the close
handle before waiting on remote recovery, retire both ready and pending
actors on failure, reopen, then release the original prompt. One dispatch;
the replacement observation survives the late reply. This failure-path
fixture explicitly advances an observation and is separate from the
no-traffic process-loss test. Two slots do not guarantee progress if both
stall. None of these tests establishes a persisted cross-process generation fence. The
ordinary queue is not a workspace revision, and an interrupted **immediate**
reservation without durable input remains unresolved.

### Retired usage reader (#757 review)

On d8ca25a a real session-log iterator stalled at a priced step. A sibling
failed startup, the host retired, and a replacement reopened and settled
the same turn. Releasing the old iterator then caused another `POST /usage`.
The [regression](../../tests/standalone-wake-startup.test.ts) waits for
iterator cleanup, not a timeout. With the activation's synchronous
[Settings dispatch check](../../scripts/standalone-session-admission.ts),
the replacement reports once, the retired reader sends zero requests, and
the complete scoped accounting inventory remains unchanged. This covers
new requests after local retirement, including reservation and observation
paths. It cannot retract requests already dispatched; their original
operation IDs and receipts still require reconciliation.

## Independent evidence and exclusions

- **#456 / #457:** [Storage fixture](../../bench/hybrid/standalone/pglite/README.md#misplaced-cluster-regression-457)
  checks cluster identity and supported revisions before owner callbacks.
  The storage owner's rerun after restoring disk headroom cleared the
  incidental ENOSPC (23 passed, Linux owner race skipped). The [#953 Linux run](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/50595983174) passed the owner race. This is separate from SQLite admission. The [reset counterexample](https://github.com/chester-hill-solutions/cf-opencode/issues/456#issuecomment-7679651873)
  lost acknowledged pairs on both PGlite NodeFS modes and plain SQLite
  DELETE/FULL. Neither process recovery nor journal smoke tests overturn it.
  No migration of jobs, spending or approvals.
- **#458 / #487:** Only admission retry, observation and recovery wake
  are supported (3/13). [Capabilities](../../scripts/standalone-session-jobs.ts)
  still exclude ten kinds. The [decision tests](../../tests/lifecycle-handlers.test.ts)
  reject inherited and extra v1 fields for sealed and open bootstrap. No
  bootstrap dispatch. Atomic marker consumption and ACK still require a
  typed stored record, embedded owner, generation, epoch, due time, token
  and live-at-commit guard in one transaction. Sealed state must never
  rehydrate. See [#481](https://github.com/chester-hill-solutions/cf-opencode/issues/481#issuecomment-7822309040).
- **#459:** The [shared oracle](../../test/helpers/qualification-ledger.ts)
  checks exact hold, reported source, aggregate and retirement rows across
  lost acknowledgement, retry, wrong-date release and unknown price on
  local Settings DO and injected SQLite transactions. The latter use the
  real accounting handler, not a provisioned production Settings host.
  Generation fencing upstream of reporting, workspace replacement and
  authority transfer remain open.
- **#460 / #461:** Identity team's separate handoff on 4d7a55d: 53 Bun
  Vault/tenancy/archive-policy tests and four Fetch tests passed; synthetic
  expiry and retained-key rotation across two processes rejected wrong
  workspace/key. No PG migration, session parity, forced reauthentication
  or concurrent transfer proof. Vault scope differs from legacy archive
  workspace. ABO1 lacks authenticated embedded original-scope mapping;
  independent recovery custody and interrupted re-encryption unproved.
- **#480 / #462:** #480 closed via #704 (11f7704). #462 closed for the
  private Fetch entry point via #751 ([main CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/50165702817)).
  These runs do not establish Linux host parity or deployment readiness.

## #487 · Worker legacy alarm delivery

#482 is closed. #458 remains open. Standalone has no checkpoint writer,
pre-Lifecycle physical alarm, container lease authority or idle supervisor.
The first group therefore adds **zero** standalone kinds. The shared inventory
remains three of thirteen. Workspace verification is not checkpoint creation.

The Worker translates its existing physical alarm to a scheduled v1 marker.
Delivery compares the SDK row and persisted epoch, validates the raw payload
and marker with `prepareLifecycleJob`, and honors the original deadline.
Open delivery repairs absent typed wakes; sealed delivery consumes only.
One local transaction records consumption and removes the row before reply.
Malformed input leaves the marker unconsumed and records a job error.
Cancellation and replacement prevent the old callback from consuming it.

Run `bun run test:workers test/lifecycle-startup.test.ts test/conversation-jobs.test.ts`
for cold catch-up, early, invalid, cancelled, replaced and stale deliveries,
lost callback reply and replay. Alarms are driven in the test runtime.
Run `bun test tests/standalone-bootstrap-restart.test.ts tests/lifecycle-handlers.test.ts`
for refusal on reopen and shared decisions. The separate synthetic token
probe demonstrates storage behavior only, not a standalone producer or ACK.
