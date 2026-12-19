# #134 structured delegation P0 slice — local evidence (2026-12-19)

- **Issue:** [#134](https://github.com/chester-hill-solutions/cf-opencode/issues/134) (R1-4f structured agent-to-Aboiteau delegation)
- **Base:** `1c5770439b7ccf3ae9e2c1ddc411942100b8b36a` (current main; includes merged #831 `6c1393e7` and #832 `1c577043`; originally authored on `b1d6832df42fcdfab10034d84743f30e030ee89e`)
- **Branch:** `delivery/134-delegation-p0` (dedicated worktree; rebased cleanly onto origin/main `1c5770439b7c`; parent opens PR; not pushed, no deployment)
- **Scope:** bounded first P0 slice on the existing Worker `/mcp` + HTTP public caller contract. No new Cloudflare bindings, routes, dependencies, credentials, live providers, spending, or gate/authority claim. #456/#455/#452 holds remain; current store remains authoritative.

## Maintainer decisions implemented

1. **Identity for this slice:** authenticated tenant API-key principal is the capability actor. The DO record stores key id (`actor.id`), `createdBy`, actor kind `api_key`, route and scope. It explicitly records `authority: { actorKind: "api_key", directorClaim: "not_claimed", delegationChain: "unsupported_pending_G1_805" }`. It never claims a human director. Per-principal OAuth/director/chain-of-delegation remains deferred to G1/#805. A browser session or missing trusted caller context is refused (`delegation_requires_api_key`), and the caller is minted from the Worker/MCP authenticated context over an internal header, never from tool arguments or prompt text.
2. **Envelope:** optional versioned `delegation` object (strict version 1) alongside legacy `workOrder`; both together are refused. Unknown fields, unsupported versions, host paths, repository/GitHub/base fields, budget amounts, publication grants and non-queue delivery/replacement/grant overrides are refused server-side. Goal must match request text. Digest adds `["delegation-v1", ...]` only when present; legacy plain and work-order digests are byte-compatible. A client idempotency key is mandatory for structured delegation; structured delegation always takes the durable queue-receipt path and never admits, dispatches, starts a session/container or acquires a reservation inside the MCP/HTTP request.
3. **Answer/cancel authorization:** any authenticated key with the same tenant/agent/channel scope and `conversations:control` may answer/cancel (current model). First-answer-wins, stale/foreign-turn/session/tenant refusals remain. Optional keyed answers return a scoped durable ack receipt (SHA-256 request digest + actor kind/id + request/turn/session + idempotency token; no answer content stored) and `x-aboiteau-answer-ack`. Same key/body/actor retries replay the same digest; another actor or changed body returns `409 idempotency_conflict`; another winner returns `409 not_pending`; unkeyed answers keep their existing `204`. An ambiguous runtime send still returns `503 permission_dispatch_unknown` and never mints an accepted receipt. No per-human director claim is made.
4. **Record home:** append-only versioned `delegationRecord:<turnID>` and `delegationEvent:<turnID>:<at>:<eventID>` entries in the owning Conversation DO storage, written with the turn/queue receipt batch for issuance and appended for accepted answers/cancel requests. Events hold actor, issuer/recipient, decision and policy revision only (no transcript, answer content, secrets or recovery data), with a bounded `exportDelegationLedger` helper ready for #801.
5. **Handle retention/expiry:** explicit safe handle with conversation reference, turn id/state, workspace class and scoped reference (never host path/R2/reservation id/digest/issuer key id/hidden transcript), lifecycle, blocker/attention, retention `{ turnCount: 50, turnWindowMs: 72h, keyWindowMs: 7d, expiresAt, keyWindowExpiresAt, permanent: false }` and one follow-up action/path. No new TTL authority; existing turn pruning (newest 50 / 72h) and 7-day key retention bound the handle. Missing turn with retained record returns `410 handle_expired`; unknown/pruned record returns `404 unknown_turn`. Records are pruned on later delegation writes while the turn schedule remains authoritative.
6. **Standalone parity:** implemented only on the existing Worker `/mcp` and HTTP path. Shared capability mapping is extracted in `src/api-key-scope.ts` (`mcpToolCapability`), and a fixture asserts every MCP tool maps to the same capability as its HTTP route. No standalone/PORT `/mcp` route is added; named follow-up/deferred and not advertised.

## Files changed

- New: `src/delegation.ts`, `src/delegation-ledger.ts`, `src/delegation-handle.ts`, `src/caller-context.ts`, `src/list-storage.ts`, `src/slack-control-provenance.ts`, `src/conversation/answer-receipts.ts`
- Modified: `src/mcp.ts`, `src/turn-policy.ts`, `src/conversation/message-pipeline.ts`, `src/conversation/turn-replies.ts`, `src/conversation/control-plane.ts`, `src/conversation/admissions.ts`, `src/conversation/requests.ts`, `src/conversation/browser-questions.ts`, `src/questions.ts`, `src/api-key-scope.ts`, `src/index-messages.ts`, `src/index.ts`, `src/worker-routes.ts`, `src/state.ts`, `src/turn-receipts.ts`, `src/conversation.ts` (line-neutral wiring)
- Tests: new `test/delegation.test.ts` (Worker MCP/HTTP integration) and `test/delegation-unit.test.ts` (pure contract/digest/handle/ledger/ack/capability), plus one structured-delegation ambiguous-queue case in `test/quota-admitting.test.ts`
- Docs/register: this evidence file and `TODO.md` row `WP-01-DELEGATION`
- Reviewed baselines:
  - `bench/hybrid/workflows/baseline.json`: routing signatures updated for `src/mcp.ts` (shared tool capability + delegation input/output fields, same tools), `src/api-key-scope.ts` (shared MCP capability map; read-only `workspace/automation/github/preview` aligned to `conversations:read`, matching its MCP read-only tool instead of the broader prefix fallback `settings:write`), and `src/worker-routes.ts` (internal caller-context header forwarding on existing POST routes, no new route). Mutation added for the preview capability. No route/permission removed or added.
  - `scripts/baselines/lint-ratchet.json`: tightened stale identities only (benign Slack provenance helper warnings moved/rewritten; no new identities; tool reports 861 existing identities, no new debt).

## Rebase resolution

Rebased without conflicts onto `origin/main` `1c5770439b7ccf3ae9e2c1ddc411942100b8b36a` (merged #831 migration adapter `6c1393e7` and #832 controller map/lifecycle `1c577043`). `TODO.md` auto-merged: both main register additions and `WP-01-DELEGATION` remain. The lockfile was unchanged (OpenCode 2.6.4 was already in the base); existing cache-backed root and `runtime/opencode` installs remained valid. Diff versus `origin/main` contains only the intended #134 files below; no #831/#832 changes were reverted.

## Verification (local)

| Check | Command | Result |
| --- | --- | --- |
| Focused Worker tests | `bunx vitest run test/delegation.test.ts test/delegation-unit.test.ts test/mcp.test.ts test/questions.test.ts test/quota-admitting.test.ts test/turns.test.ts test/message-replay.test.ts test/turn-cancel.test.ts test/turn-receipts.test.ts test/control-plane.test.ts test/api-key-enforcement.test.ts test/api-keys.test.ts test/browser-questions.test.ts` | 13 files, 139 tests passed |
| Bun tests | `bun test tests/work-register.test.ts tests/portable-workflows.test.ts tests/portable-conformance.test.ts tests/portable-authority.test.ts tests/portable-agent-host.test.ts tests/portable-provider-host.test.ts tests/portable-provider-proxy.test.ts` | 7 files, 147 tests passed |
| Typecheck | `bun run typecheck` | exit 0 (after cache-backed `bun install` at root and `runtime/opencode`; lockfiles unchanged) |
| Strict types | `bun run check:strict-types` | pass: 189 existing gold compiler diagnostics; no new debt |
| Lint ratchet | `bun run check:lint-ratchet` | pass: 1709 files, 861 existing identities; no new debt |
| Scoped ESLint | `bunx eslint <changed files>` | 0 errors; warnings are existing tracked identities only |
| DRY | `bun run check:dry` | pass: 40/48 clones, 406 duplicated lines; 50/30, 270 |
| Telemetry | `bun run check:telemetry` | pass |
| File size | `bun run check:file-size` | pass: 4 existing files over 800 lines; no growth |
| Config | `bun run check:config` | pass |
| Tenancy boundaries | `bun run check:tenancy-boundaries` | pass: 0 violations |
| Diff check | `git diff --check` | clean (no whitespace errors) |

## Acceptance coverage (synthetic fixtures only)

- Structured MCP/HTTP submit returns a durable queued turn and safe handle immediately; DO state has one queue entry/turn and no session, container start, reservation, workspace repository or local worktree. Plain and legacy work-order submissions keep their old receipt shape/digest.
- Same key + same digest replays; changed acceptance criteria/workspace/constraints/grants conflict before dispatch; missing key refused; DO eviction retains traceable turn/handle/record; read-only HTTP replay recovers the same turn after eviction; revoked key returns 401 without turn id.
- HTTP and MCP answer the same pending permission once; the second/client winner path returns 409; stale/foreign/session/tenant/capability cases refused; retry ack digest replay is identical and another actor/token conflicts; cancellation from MCP is reflected via HTTP/MCP status and event; unknown turn accounting remains `unknown`.
- Repository/GitHub/base fields are refused and repository-shaped goal text creates no checkout/push/PR/broker call or workspace repository; policy records existing accounting/retention authority and no publication authority.
- Retention fields expose exact 72h/7d boundaries; pruned/expired handle returns typed 410 `handle_expired`; unknown handle returns 404 `unknown_turn`; question secret-field metadata is redacted for non-browser/MCP callers.
- Shared HTTP/MCP conformance table covers accepted/replay/conflict/missing-key semantics; MCP tool capability parity is parameterized against the HTTP capability function.

## Limits, open decisions and follow-ups

- **No hosted/G1/G1-C qualification:** local Worker fixtures and unit tests only. No deployed/live evidence, no gate closure, no external tenancy launch, no credentials/spending. Per-principal OAuth/SSO, director identity, revocation by identity lifecycle and chain-of-delegation wait for G1/#805.
- **Workspace provisioning:** this slice deliberately does not start workspace/session/container beyond the existing queued admission path; the immediate handle reports `workspace.status: "not_provisioned"` and `reference: null`. The fixture proves no session/container/reservation work occurs inside the request and no persistent local worktree; actual remote workspace creation remains existing admission/runtime work and needs hosted qualification.
- **Repository/publication:** envelope v1 rejects repository/base/GitHub/publication fields. Authorized repository attachment, review package and PR publication remain R2-9/#804/#806; no implicit checkout/push/PR.
- **Budgets/actions:** `policy.actionGrants` is a requested policy hint only; `budget` pins `existing_accounting_policy`, `retention` pins `turn_retention` and `publishing` pins `none`. #802/#459 accounting/hold authority is unchanged; no second budget or spend cap is created.
- **Cross-client authority:** same-tenant/agent/channel key scope + `conversations:control` remains the answer/cancel rule; no per-human director or run-owner restriction is claimed. Keyed ack receipts require a client token; unkeyed 204 clients remain compatible but cannot distinguish retries beyond existing first-answer-wins/409/503 semantics.
- **Handle lifetime:** not permanent; bounded by existing turn (newest 50 / 72h) and 7-day key retention. One expired/unknown lookup is typed with no internal details; pruning of the retained record follows later delegation writes and existing storage cleanup.
- **Standalone/PORT:** Worker-only `/mcp` + HTTP path; standalone/PORT parity remains deferred and unreported.
- **Next:** parent review and exact-head PR CI. Later hosted #134/G1-C qualification; #801 can export `delegationRecord/delegationEvent` actor/issuer/decision/policy revision without private transcripts or recovery; #803 can extend selected-context provenance/answer redaction; #802/#459 remain authoritative.
