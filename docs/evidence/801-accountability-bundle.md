# #801 Accountability bundle · Slice 1 (2026-12-18)

Base `316815bd3638852751893c8580ef8aa520f90dca`, rebased onto
`7d514cf922d4fb72ed7e205edc2799abb1cb0964`, branch
`delivery/801-accountability-export`. Local, synthetic verification only. No
hosted CI, deployment, live data, paid call, credential or Cloudflare binding
change is claimed by this slice.

## Delivered slice

Passive conversation-scoped read model plus offline verifier, with one new
source-owned receipt in the Conversation Durable Object:

- [schema.ts](../../src/accountability/schema.ts): strict versioned
  `AccountabilityBundleV1` envelope (filters, source manifest, gaps, unknowns,
  redaction policy, record union), 15 record kinds, size/count limits
  (1000 records, 1 MiB canonical record NDJSON, 2 MiB canonical envelope,
  366-day bounded range). Usage model-call, aggregate and reconciliation
  payloads carry `conversationID`; permission actions are restricted to
  bounded action labels.
- [canonical.ts](../../src/accountability/canonical.ts): recursive canonical
  JSON (null-prototype objects, dangerous own keys `__proto__`/
  `constructor`/`prototype` refused, sparse array holes refused), canonical
  NDJSON bytes, SHA-256 record/source/envelope digests, code-unit ordering, and
  C0/C1/DEL plus Unicode line-separator/bidi/zero-width control rejection.
- [redact.ts](../../src/accountability/redact.ts): redaction markers, bounded
  label/amount helpers, known-unknown derivation, status/complete helpers and
  expanded forbidden-marker scanning (authorization/bearer headers, GitHub,
  Slack user/app tokens, OpenAI/Anthropic keys, AWS access keys, JWTs, private
  keys).
- [export.ts](../../src/accountability/export.ts),
  [project.ts](../../src/accountability/project.ts),
  [project-policy.ts](../../src/accountability/project-policy.ts),
  [project-settings.ts](../../src/accountability/project-settings.ts): pure
  redacted projection over existing `ConversationState`/`TurnRecord`,
  `HarnessSettings`, usage ledger/reservation/cutover/reconciliation,
  workspace check/review/publication receipt shapes, repository binding and
  supplied objective links. `metadata` mode omits decision-class fields
  (policy patterns, internet hosts, check argv, PR/comment URLs, permission
  action) with explicit redaction markers (permission action marker is
  unconditional in metadata); `decisions` mode includes bounded action labels
  and those bounded fields. Raw prompts/replies, queue text, turn
  error/settlement text, check logs, tool resources/paths, inspection paths,
  memory/team/API keys and credential values are never projected. Publication,
  review-evidence and check sources are validated with their existing strict
  parsers; turn/settlement nested shapes, cutover opening balances (whole
  array, max 64, every item valid UTC date/shape/nonnegative amounts), strict
  argv/review-check lists and booleans reject malformed data as invalid-record
  gaps instead of throwing, slicing or coercing. Authoritative publication
  receipts are kept ahead of bounded history.
- **Scope and validity binding:** every embedded conversation ID (decision
  receipt, usage row/source, hold, retirement, reconciliation) must equal
  `scope.accountingConversationID`, otherwise it is counted invalid and the
  bundle is incomplete; readers can also filter receipts by the expected
  conversation ID. Candidates are validated against the per-record schema;
  malformed fields (invalid policy values, bad dates, corrupt turn delivery,
  invalid check/review timestamps, long/slash IDs) become explicit
  `invalid_source_record` gaps instead of aborting as `missing_part`.
  Duplicate record IDs (including conflicting objective links/turns) are
  conflict-counted and emitted once. Optional source failures and invalid/
  truncated reader entries produce explicit gaps; gaps over the 64-total or
  32-per-source limits are refused with `bounds_exceeded` rather than clipped.
- [sources.ts](../../src/accountability/sources.ts): bounded passive readers
  for conversation-owned storage keys and Settings transaction keys (30-day
  usage retention, 1000-row inventory refusal). Malformed permission receipts,
  malformed/invalid publications, review evidence and check records, and
  over-limit publication/review/check rows are counted as invalid records so
  completeness reflects drops.
- [verify.ts](../../src/accountability/verify.ts) and
  [verify-accountability.ts](../../scripts/verify-accountability.ts): offline
  verifier (envelope strictness, canonical record order/count/bytes/digests,
  source digest/count/scope including objective scope, payload conversation-ID
  and record-scope binding, source-status/gap/completeness invariants,
  unknowns consistency, occurredAt or payload-date range checks with documented
  timeless record kinds, metadata leak and redaction declaration checks,
  pinned envelope digest, canary/forbidden-marker refusal) and a bounded
  `O_NOFOLLOW` CLI
  (`bun run accountability:verify <bundle.json> [--sha256 <digest>]
  [--tenant <id>] [--agent <id>] [--conversation-key <key>]
  [--accounting-conversation-id <id>]`) that returns machine-readable JSON
  including filters on success and never echoes bundle content on refusal.
- [permission-receipts.ts](../../src/accountability/permission-receipts.ts):
  source-owned `PermissionDecisionReceiptV1` writer in the Conversation DO
  storage prefix `permissionDecision:`, deterministic per conversation and
  requestID, 64-receipt/30-day default bound, strict action-label schema,
  single storage-transaction validate/prune/idempotency/write, malformed-row
  deletion with scan reporting, explicit refusal when a new receipt falls
  outside the retained window, and deterministic code-unit ordering.
- [approval-context.ts](../../src/conversation/approval-context.ts),
  [control-plane.ts](../../src/conversation/control-plane.ts),
  [conversation.ts](../../src/conversation.ts),
  [slack-ingress.ts](../../src/slack-ingress.ts), [index.ts](../../src/index.ts),
  [scheduler.ts](../../src/conversation/scheduler.ts): permissions answered
  through `/questions/:id` (including repository-inspection answers and
  `QuestionConflict` refusals) record browser/session or HTTP/unknown context;
  `/permission` trusts only exact internal producer header pairs from Slack
  ingress (`slack`/`slack_user`) and the tenant API route
  (`api`/`api_key`); missing, unknown, mismatched or non-producer pairs fall
  back to `unknown` route/actor; blocked/unknown/runtime-upgrade/upstream-
  failure outcomes and native inspection-grant applications are recorded; reset/
  delete clears the receipt prefix; receipt persistence failures emit
  permission telemetry without changing the decision result.

## Tests and checks (local)

- `bun test tests/accountability-bundle.test.ts tests/accountability-permission-receipts.test.ts`:
  29 passed (380 assertions) — deterministic canonical bytes/digests including
  dangerous keys/sparse arrays and code-unit-vs-locale ordering, pinned
  verifier, tamper/reorder/truncation/wrong-version/extra-field/missing-part/
  wrong-scope/wrong-pin/one-sided-range refusal, positive fixture marker-secret
  injection with absence scans, metadata/decisions redaction declarations
  including permission action and verifier rejection of non-null metadata
  payload action, missing required metadata action marker refusal, out-of-range
  occurredAt and null-occurredAt payload-date re-sign refusal plus embedded
  policy/settlement timestamp range and occurrence-consistency checks, metadata-leak/canary and multiple
  FORBIDDEN-marker refusals without echo, scope relabeling/embedded-ID binding
  including cutover, duplicate-ID conflict counting, malformed nested-object/array/cutover-opening-balance/field/boolean and
  long/slash-ID invalid gaps, non-array conversation collections/state.turns
  and malformed legacyOpening invalid gaps, strict argv/review-list and
  boolean rejection, status/completeness invariant
  and per-source/64-total gap-overflow refusals, distinct truncated-gap
  handling, publication latest precedence, unknown cost/hold/unreconciled
  fidelity, bounded readers including malformed permission/publication/review/
  check rows, over-limit history and >10 check intents/executions plus >8
  review-evidence entries, inventory refusal, transactional/idempotent
  concurrent receipt writes, malformed prune, outside-window refusal, default
  64-receipt/30-day bounds, strict action schema, and offline CLI valid/
  wrong-pin/scope/tampered/invalid JSON behavior.
- Worker (`bunx vitest run test/accountability-permission-receipts.test.ts
  test/permission-reply.test.ts test/control-plane.test.ts
  test/questions.test.ts test/reset.test.ts test/interactivity.test.ts
  test/repository-inspection.test.ts`): 64 passed (7 files) — genuine browser/
  HTTP/unknown answer receipt contents, duplicate no-op, repository-inspection
  allow/tools/refusal receipts, QuestionConflict refusal receipts, native
  repository-inspection grant receipts, receipt-persistence failure telemetry
  (`permission.reply.failed` / `receipt_persistence_failed`), trusted header
  provenance at the DO `/permission` route (api/api_key, slack/slack_user,
  absent/unknown/mismatched/non-producer headers), reset/delete receipt
  cleanup, existing control-plane permission/reset/repository-inspection
  behavior, reset coverage and Slack interactivity.
- `bun test tests/work-register.test.ts`: 5 passed (separate focused register check).
- `bun run check:strict-types`: 189 existing gold compiler diagnostics, no new
  debt (after installing locked runtime dependencies and generating the two
  local probe bundles; local-only).
- `bun run check:lint-ratchet`: 1657 files, 868 existing identities, no new
  debt; scoped ESLint has no new warnings in new or edited files.
- `bun run check:dry`: 51/30 clones and 433/270 duplicated lines (at baseline).
- `bun run check:telemetry`, `bun run check:file-size`,
  `bun run check:config`, `bun run check:tenancy-boundaries`,
  `git diff --check`: passed.
- `bunx tsc --noEmit -p tsconfig.json`, `tsconfig.tests.json` and
  `tsconfig.worker-tests.json`: clean locally after installing locked runtime
  dependencies and generating the two local probe bundles.

## Explicit limits and deferred gaps

- **HTTP export route and browser UI are deferred.** No new route/capability,
  workspace role (`accountability.read`), API key capability (`audit:read`),
  passive DO/settings HTTP snapshot endpoints or revocation recheck were added.
  Wiring them needs the access-control decision and cross-store read adapters,
  including the `conversationID` Worker-DO vs standalone-host mapping.
- **Standalone adapter parity, NDJSON streaming/preview, signatures,
  customer-held encryption and SIEM hooks are deferred** to later slices.
- **Tenant binding precondition:** the verifier enforces internal consistency
  between manifest filters, record scopes, source scopes and embedded payload
  conversation IDs, and refuses a mismatch when the caller supplies
  `--tenant`/`--agent`/`--conversation-key`/
  `--accounting-conversation-id` (or `expected` scope) or a pinned digest.
  The CLI only pins with `--sha256`; a downloaded bundle checked without an
  externally retained pin or supplied expected scope is not tenant-bound by
  the CLI. Timeless records (`policy.snapshot`, `repository.binding`,
  `objective.link`, `usage.settlement`) carry null `occurredAt`; date-only
  usage records use payload `date` for range checks, while `recordedAt` is
  metadata and not range-filtered. Ranges require both bounds or neither and
  are capped at 366 days.
- **Permission receipt coverage is partial by design.** Receipts start
  forward-only from deployment; older decisions and telemetry-only events are
  absent and not fabricated. Wired paths include `answerQuestion` permission
  and repository-inspection answers, `QuestionConflict` refusals, `/permission`
  with trusted producer headers, scoped inspection decisions routed through
  `onPermission`, and applied native inspection grants (recorded with unknown
  route/actor). `approval_required` remains an explicit future enum value and
  is not currently emitted; form answers are not permission decisions; audit
  actor IDs are not passed (only actor kind and proven route are recorded;
  `id` is explicitly null; `policyDigest` is null because no Settings read is
  made on the permission path); historical policy change history is absent.
- **Out of Slice 1:** memory write/delete tombstones, team membership and API
  key grant/revocation joins, credential-use rows, tenant/agent-wide fan-out,
  objective record/history export, tenant removal cascade (R2-5), and
  publication/review retention after conversation delete (unchanged; policy
  decision still open).
- **Integrity scope:** SHA-256 digests detect corruption/tampering relative to
  an externally retained digest; hash-only v1 does not prove issuer
  authenticity and downloaded copies cannot be revoked. No compliance or
  "tamper-proof" claim is made.
- **Known source limits are declared** in manifest source retention strings:
  turns 50/72h, events 200, checks 10, publication/review 8, decision receipts
  64/30d, usage 30d, holds/retirements/cutover retained until reconciled;
  readings are not a global cross-store transaction. Reader over-limit drops
  emit distinct `truncated` gaps (`permission_receipts_truncated`,
  `publication_history_truncated`, `check_rows_truncated`,
  `review_evidence_truncated`); malformed source rows emit
  `invalid_source_record` gaps. Cutover opening balances are strict whole-array
  validation; nested snapshot shapes/lists/booleans and non-array conversation
  collections/state.turns are validated per-record; malformed usage
  legacyOpening becomes an invalid settings gap rather than null; metadata
  permission records always carry the action redaction marker. Verifier
  occurrence consistency uses the exporter precedence (policy: updatedAt;
  settlement: first non-null pausedAt, lastAttemptAt, nextRetryAt, closedTurn.at,
  operatorReconciliation.createdAt, so a nextRetryAt-only settlement falls back
  to that timestamp).

## Conversation cleanup inventory · 2026-12-28

Control Plane EM · WP-04-RETENTION-INVENTORY · [#801, criterion 7](https://github.com/chester-hill-solutions/cf-opencode/issues/801)

**A successful conversation cleanup leaves some records available to a fresh
export.** Synthetic Worker tests call the Conversation handlers for both
`POST /reset` and `DELETE /delete`. They compare storage and verified metadata
exports before the request, immediately afterwards and after evicting and
reopening the Conversation object. Only the accounting cases also use and
reopen the Settings object. The other cases supply fixture Settings.

| Evidence | Stored after success (200) | Fresh metadata after success | Refused during settlement (409) |
|---|---|---|---|
| Permission decision | The original receipt is gone. A neighboring conversation keeps its own receipt. | No original decision. A later denial for the same request reuses the deterministic receipt ID with a new decision time. | The original allow-once receipt remains and appears once. |
| Repository binding and check | The active binding, check request and execution are gone. | No binding or check record. A new stored request with the same ID and a different revision has no execution result. | The binding, request and passing result remain. The export matches the earlier one. |
| Draft publication | The latest receipt and journal remain, including binding details, draft body and an older copy of the latest receipt. | Two distinct draft receipts appear once each. The latest version wins. The body and pull request URLs are omitted. | The same stored records and redacted receipts remain. |
| Turn and accounting | Local turn state is gone. Settings keeps one priced source event, its daily aggregate and the earlier reservation release record. | The completed turn disappears. The aggregate includes the same charge once. Retirement records the release and adds no charge. | The running turn, priced usage and original hold remain. Settlement is paused, the reason is redacted and no retirement appears. |

The accounting cases use the Conversation object's stable ID to scope Settings
reads. Reusing a retired reservation ID fails without changing the ledger.
A successor turn gets its own hold. The earlier charge stays with its original
session and source. The refused case reports one unresolved hold and marks
settlement unreconciled. Its recorded usage has a known price. Separate controls
distinguish a retained row with unknown cost (`null`) from no usage row.

**Reading gaps.** An empty check inventory can be complete for the retained
scope. A failed execution or journal read instead reports
`check_executions_unavailable` or `publication_unavailable` and marks the
bundle incomplete. The [expiry tests](../../tests/accountability-receipt-expiry.test.ts)
show `permission_receipts_expired` when the reader finds an expired receipt
whose decision time falls in the requested range. Absence alone cannot
establish why a record is missing.

**Saved copies.** Earlier bundles kept in memory retain identical canonical
bytes. Cleanup cannot recall a copy already delivered. The tests cover
sequential reads. They establish no global snapshot, public export endpoint,
concurrent deletion behavior, live deployment or tenant-wide erasure.

**Open for privacy review.** [R2-5](https://github.com/chester-hill-solutions/cf-opencode/blob/2d9b8437e34568296ee1d5316e47bc4089732951/docs/roadmap.md#L651)
still needs decisions on what to remove or retain for each data class at
conversation and tenant removal, for how long and with what access. These
include publication and review evidence, usage, unresolved holds and
retirements, memory, objectives and checkpoints. How should removal be
verified across stores and the limits on saved copies communicated?

### Merged test sources

- [Permission receipts](../../test/accountability-receipt-cleanup.test.ts) · [#1053 at e9c5ac76](https://github.com/chester-hill-solutions/cf-opencode/blob/e9c5ac761286507b81621a2fea2771c78a99b3ca/test/accountability-receipt-cleanup.test.ts)
- [Checks and draft receipts](../../test/accountability-check-publication.test.ts) · [#1147 at 73c8a84d](https://github.com/chester-hill-solutions/cf-opencode/blob/73c8a84d6aab0117b7994067bd57b4176e39ba36/test/accountability-check-publication.test.ts)
- [Turns, usage and holds](../../test/accountability-passive-holds.test.ts) · [#1149 at 2d9b8437](https://github.com/chester-hill-solutions/cf-opencode/blob/2d9b8437e34568296ee1d5316e47bc4089732951/test/accountability-passive-holds.test.ts)
