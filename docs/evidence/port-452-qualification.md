# #452 · Local controller qualification, 2026-12-17

**Blocked for parity and authority transfer.** Base 4d7a55d (#751), macOS
arm64, Bun 1.4.4. Only disposable local processes, synthetic identities,
session replies and amounts. No provider or hosted execution. The
[roadmap](../roadmap.md#hybrid-execution) retains all release decisions.

## Reproduce from frozen root and runtime dependencies

```sh
bun test tests/port-qualification.test.ts tests/qualification-ledger.test.ts tests/standalone-wake-startup.test.ts tests/standalone-fetch.test.ts tests/standalone-session-jobs.test.ts tests/lifecycle-handlers.test.ts tests/work-register.test.ts
bun run test:workers test/port-qualification.test.ts
bun run test:workers test/qualification-ledger.test.ts test/usage-ledger.test.ts test/budget-reservation-helper.test.ts
bun run check:strict-types
```

| Transition | [Private Bun Fetch](../../tests/port-qualification.test.ts) | [Local Worker Fetch](../../test/port-qualification.test.ts) |
| --- | --- | --- |
| Ingress | Two configured bearer bindings. Maintenance clears between the immediate claim and enqueue. Each HTTP 202 receipt matches its stored turn, queue and retry. | Two D1 tenant keys. Explicit queue replacement requests force durable enqueue. HTTP 202, queued turn and scheduled retry row checked. |
| Isolation | Same local agent, thread, input and idempotency key. Different tenant, bearer, address, turn, operation and scoped ledger. Peer bearer denied. | Same local agent, thread and key; distinct turn IDs. Peer tenant denied replay. Tenant-scoped keys do not prove duplicate agent primary keys in D1. |
| Loss before dispatch | [Child](../../tests/fixtures/port-host.ts) dies by SIGKILL after both receipts, before either prompt. No queue seeding or clock changes. | Actor eviction only. No workerd process death. |
| No traffic | Launch opens the same full binding inventory. The scheduler alone drives due retries and observation. Read-only witnesses wait for **both** outcomes before reconnect. Original turn ID, digest, reservation and external message ID checked. | Blocked: replay wakes the actor. No unattended alarm, external accept or settlement observed in this trace. |
| Result | One prompt, one retained reply, one settled SSE event and one exact usage source and aggregate per tenant (USD 0.01 synthetic). | Blocked beyond the queue. Separate Settings evidence below is not a completion of this request. |
| Ambiguity | Second run kills another child after both synthetic accepts but before return. Fresh launch renews observation with unknown reason. Public status shows held, internal recovery names the original operation, USD 0.10 held with no usage. | No paired interrupted-effect run. |
| Reconnect | Authenticated replay and submit retry return the original turn. SSE from cursor 0 checks tenant-specific output or absence of settlement. | Replay and retry preserve the queued receipt and intent after eviction. Cursor replay is a [separate seeded Worker test](../../test/conversation-events.test.ts). |
| Late delivery | Replay of captured observation and original queue ACK rejected, full accounting inventory unchanged. In the ambiguity case the observation belongs to the killed dispatcher. Token rejection may precede reading the receipt. | No delayed prior-owner completion on the submitted turn. |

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
  incidental ENOSPC (23 passed, Linux owner race skipped). The unmodified
  Linux race still needs CI. This is separate from SQLite admission. The [reset counterexample](https://github.com/chester-hill-solutions/cf-opencode/issues/456#issuecomment-7679651873)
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
