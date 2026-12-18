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
  366-day range).
- [canonical.ts](../../src/accountability/canonical.ts): recursive canonical
  JSON, canonical NDJSON record bytes, SHA-256 record/source/envelope digests,
  rejection of non-finite or non-plain values.
- [redact.ts](../../src/accountability/redact.ts): redaction markers, bounded
  label/amount helpers, known-unknown derivation, forbidden-marker scanner.
- [export.ts](../../src/accountability/export.ts),
  [project.ts](../../src/accountability/project.ts),
  [project-settings.ts](../../src/accountability/project-settings.ts): pure
  redacted projection over existing `ConversationState`/`TurnRecord`,
  `HarnessSettings`, usage ledger/reservation/cutover/reconciliation,
  workspace check/review/publication receipt shapes, repository binding and
  supplied objective links. `metadata` mode omits decision-class fields
  (policy patterns, internet hosts, check argv, PR/comment URLs); `decisions`
  mode includes those bounded fields. Raw prompts/replies, queue text, turn
  error/settlement text, check logs, tool resources/paths, inspection paths,
  memory/team/API keys and credential values are never projected.
- [sources.ts](../../src/accountability/sources.ts): bounded passive readers
  for conversation-owned storage keys and Settings transaction keys (30-day
  usage retention, 1000-row inventory refusal, invalid-record counting).
- [verify.ts](../../src/accountability/verify.ts) and
  [verify-accountability.ts](../../scripts/verify-accountability.ts): offline
  verifier (envelope strictness, canonical record order/count/bytes/digests,
  source digest/count/scope, gap/complete consistency, unknowns consistency,
  range/scope checks, metadata leak and redaction declaration checks, pinned
  envelope digest, canary/forbidden-marker refusal) and a bounded `O_NOFOLLOW`
  CLI (`bun run accountability:verify <bundle.json> [--sha256 <digest>]`) that
  returns machine-readable JSON and never echoes bundle content on refusal.
- [permission-receipts.ts](../../src/accountability/permission-receipts.ts):
  source-owned `PermissionDecisionReceiptV1` writer in the Conversation DO
  storage prefix `permissionDecision:`, deterministic per conversation and
  requestID (idempotent replay), 64-receipt/30-day bound with prune on write,
  strict schema, unknown actor/route when context is not proven.
- [control-plane.ts](../../src/conversation/control-plane.ts),
  [conversation.ts](../../src/conversation.ts),
  [slack-ingress.ts](../../src/slack-ingress.ts), [index.ts](../../src/index.ts),
  [scheduler.ts](../../src/conversation/scheduler.ts): permissions answered
  through `/questions/:id` record browser/session or HTTP/unknown context;
  `/permission` reads only trusted internal route/actor headers set by Slack
  ingress (`slack/slack_user`) and the tenant API permission route
  (`api/api_key`); blocked/unknown/runtime-upgrade/upstream-failure outcomes
  are recorded; reset/delete clears the receipt prefix.

## Tests and checks (local)

- `bun test tests/accountability-bundle.test.ts tests/accountability-permission-receipts.test.ts`:
  12 passed (156 assertions) — deterministic canonical bytes/digests, pinned
  verifier, tamper/reorder/truncation/wrong-version/extra-field/missing-part/
  wrong-scope/wrong-pin refusal, metadata leaks/out-of-range/canary refusal
  without echo, marker-secret scans, decision/metadata redaction declarations,
  unknown cost/hold/unreconciled fidelity, source gap/invalid-record
  completeness, exporter missing-part/invalid-scope/range/wide-range/record-cap/
  byte-cap refusals, bounded readers and inventory refusal, receipt idempotence/
  retention/schema cleanup, and offline CLI valid/wrong-pin/tampered/invalid
  JSON behavior.
- Worker (`bunx vitest run test/accountability-permission-receipts.test.ts
  test/permission-reply.test.ts test/control-plane.test.ts
  test/questions.test.ts test/reset.test.ts test/interactivity.test.ts`): 46 passed
  (6 files) — genuine browser/HTTP/unknown answer receipt contents, duplicate
  no-op, reset/delete receipt cleanup, existing control-plane permission
  behavior, reset coverage and Slack interactivity.
- `bun run check:strict-types`: 189 existing gold compiler diagnostics, no new
  debt (after installing locked runtime dependencies and generating the two
  local probe bundles; local-only).
- `bun run check:lint-ratchet`: 1639 files, 868 existing identities, no new
  debt; scoped ESLint clean for new files and no new warnings in edited files.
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
- **Permission receipt coverage is partial by design.** Receipts start
  forward-only from deployment; older decisions and telemetry-only events are
  absent and not fabricated. Wired paths are `answerQuestion` permission
  decisions, `/permission` with trusted Slack/API headers, and scoped
  inspection decisions routed through `onPermission`. Not covered: the
  `/questions/:id` `kind: repository_inspection` direct branch, native/repo
  inspection grant applications, form answers (not permission decisions),
  historical policy change history, and audit actor IDs (only actor kind and
  proven route are recorded; `id` is explicitly null; `policyDigest` is null
  because no Settings read is made on the permission path).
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
  readings are not a global cross-store transaction.
