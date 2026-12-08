# Now 2 / #142 recovery-evidence map — Slot 2 (2026-12-07)

Base: origin/main `bbefb56`. Lane: SLOT 2 EM (Now 2 residual / #142 scoping).
Gates unchanged by this map: G0/G1/G1-C OPEN, G2 NOT STARTED. Hosted
publication HOLD stands; nothing here authorizes a hosted, credential-loading
or paid run.

## What already existed at tip (verified, not assumed)

- E20 Work rendering shipped in #203 (`bab1a9c`): `work-data.ts`
  `PermissionDecision` includes `allow_repository_inspection` /
  `use_repository_tools`; `question-card.tsx` labels exactly the advertised
  supported options and hides unknown ones; `tests/ui-workspace.test.ts`
  asserts exact label lists per request kind via `renderToStaticMarkup`.
- E19 dotenv floor shipped in #204 (`2bf5751`): shell `*.env*` deny after
  settings allows; `tests/permissions.test.ts` drives the installed
  `@opencode/core` parser/evaluator (6 shell cases + direct read).
- Worker grant machinery (`src/conversation/repository-inspection.ts`,
  `test/repository-inspection.test.ts`): turn/session/binding fences,
  30-minute expiry, 200-use audit bound, restart survival via DO abort,
  shell-request refusal, `use_repository_tools` redirect, next-turn and
  binding-change isolation. Structured capability exists:
  `repository_inspect` tool (`runtime/opencode/repository-inspection/`)
  with protected-path validation and fd-checked reads (`files.test.ts` passes).

## Item-by-item map vs Now 2 exit criteria

| # | Exit item | Evidence at tip | Gap | Cheapest valid path | Owner |
|---|---|---|---|---|---|
| 1 | Installed-parser/evaluator regressions (E19) | 6 naming cases pass; probe 2026-12-07: relative/quoted/`$PWD`/traversal-in-name all deny | Quote-concatenation `cat /workspace/.e''nv` evaluated **allow** (bypass) | **Executed (this lane):** split-quote deny patterns + 3 regression cases in `tests/permissions.test.ts` | Security maintainer |
| 2 | Protected-file denial — indirection | Traversal vectors evaluate allow by design class: `rg --hidden --no-ignore SECRET /workspace`, `find /workspace -exec cat {} +`, `find / -name opencode.json -exec cat {} \;` (E1) | Glob guardrail cannot close; `rg *`/`find *` remain in DEFAULT_ALLOW | Native R1-7 matrix on current image (synthetic files, repo-controlled code) — CoS decision below re defaults | Security + platform |
| 3 | Exact expected choices (E20) | `projectQuestions` options exact per action; card renders advertised only; SSR tests assert exact labels | No interactive browser proof that radio+submit sends the scoped decision | Browser fixture on frozen bundle (existing work-reply qualification harness pattern) once hosted HOLD lifts for a disposable fixture; interim: SSR + `sendAnswer` unit evidence (exists) | Caller maintainer + UX |
| 4 | Ownership (turn/session/binding) | Worker tests: next-turn, binding-change, foreign-turn fences (questions.test.ts) | Foreign-**session** apply untested | **Executed:** foreign-session apply assertion in new fence test | Caller maintainer |
| 5 | Expiry (30 min) | Code enforces `expiresAt`; test manipulates stored expiry past-due | Grant creation bounds (30-min TTL, binding/session stamps) unasserted | **Executed:** receipt bound assertions in new fence test | Caller maintainer |
| 6 | Audited use (200-use bound) | Uses recorded with acknowledgedAt; restart test asserts receipt | Limit boundary untested | **Executed:** seeded 200-use refusal in new fence test | Caller maintainer |
| 7 | Persistent generic approval bypass | **Gap found by audit:** HTTP/Slack `always` on a `repository_inspection` request created an OpenCode persistent rule outside the audited grant (Work card hid it; server did not fence it) | Server fence + Slack button parity | **Executed (fence + Slack always-button omission).** Full Slack scoped button needs turnID on the permission event (planned, below) | Caller maintainer |
| 8 | Reconnect | Hosted §5.7.4 receipt covers generic permission after SSE reconnect; DO-abort restart covers grant persistence | Scoped grant answered **after browser reconnect** unproven end-to-end | Hosted disposable-fixture case mirroring §5.7.4, gated on HOLD lift for that fixture class | Caller + connector |
| 9 | Rendered/browser conformance | SSR static markup only | Interactive browser (selection, stale outcome, expiry UX) | Same fixture as #3/#8 — one case covers all three | UX/UI + caller |

## Executed in this lane (branch `slot2/now2-142-scoping`, 6 files)

1. `src/permissions.ts` — deny quote-split dotenv forms (`''`/`""` at each
   intra-name position). Guardrail only; comment records the R1-7 residual.
2. `tests/permissions.test.ts` — 3 installed-evaluator cases (quote-split x2,
   bare `tail .env`).
3. `src/conversation/control-plane.ts` — `alwaysInspectionRefused` fence in
   `onPermission` (common funnel for HTTP generic + Slack + MCP answers):
   409 `repository_inspection_requires_turn_grant`, telemetry-blocked.
4. `src/conversation/slack-adapter.ts` — no "Always allow" button for
   `repository_inspection` permission posts (server would refuse it).
5. `test/repository-inspection.test.ts` — fence test: always->409 with zero
   runtime replies; grant bounds (TTL/binding/session); foreign-session
   apply refusal; 200-use limit refusal.
6. This evidence map.

Checks on `bbefb56`+diff: bun `tests/permissions.test.ts tests/ui-workspace.test.ts`
26 pass; vitest repository-inspection+questions+control-plane 25 pass;
vitest slack-adapter+interaction-feedback 27 pass; tsc (main, tests,
worker-tests) 0; eslint touched files 0 errors (pre-existing warnings only);
`check:lint-ratchet` no new debt (fence extracted to helper after first pass
flagged complexity 11>10).

## Planned (sequenced, not executed)

1. **Slack scoped-grant button** (owner: connector maintainer via Slot 3 EM /
   CoS integration). Acceptance: permission event carries turnID; Slack offers
   "Allow repository inspection" for `repository_inspection` and
   "Use repository tools" redirect for shell; answers route through
   `ConversationRepositoryInspection` with the same fences; Worker test +
   slack-adapter test. Blocked on: event-shape decision (Slot 3 owns Slack
   delivery surface — not staffed in Slot 2 beyond the executed omission).
2. **Browser/hosted conformance case** (owner: caller + UX). Browser-local
   grade executed 2026-12-07 — see "Browser conformance fixture" below;
   hosted full-stack grade remains open under G1-C. One disposable
   fixture: pending inspection -> browser disconnect/reconnect -> exact scoped
   choice sent -> grant receipt audited -> second structured request auto-applied
   -> expiry refusal after clock advance. Acceptance: recorded run on frozen
   bundle + Worker version, cleanup receipt. Gated on HOLD scope for
   disposable non-publication fixtures (CoS decision).
3. **Native R1-7 traversal matrix on current image** (owner: security +
   platform). Acceptance: synthetic-marker probes for `rg`/`find`/repo-code
   reads of state-root and `.env` files as agent UID, recorded allow/deny per
   vector; G1 stays OPEN regardless of outcome until egress/tenant proof.
4. **DEFAULT_ALLOW `find *` — DECIDED 2026-12-07 (user, via CoS): leave
   `find *` in DEFAULT_ALLOW.** Slot 2 recommendation (move to ask) was not
   adopted; PR #234 contains no find-policy change (verified in diff). Rationale
   on record: user call; rg/find posture revisited only with native R1-7 matrix
   evidence (planned item 3). Effect accepted: E1/`find` vector remains
   evaluator-allowed at guardrail level; no gate impact (G1 already OPEN).

## Browser conformance fixture — executed 2026-12-07 (authorized scope)

One disposable, synthetic-only, non-publication fixture
(`scripts/smoke-work-inspection.ts`, repo intercept pattern after
`smoke-work-submit.ts`): real Chromium (system Chrome via
`SMOKE_CHROMIUM_PATH`; Playwright-managed browser not downloaded in this
worktree) + real built Work bundle, all API traffic intercepted with canned
synthetic responses. No deployment, no network, no real credentials.

- PASS "exact scoped choices survive reconnect and send turn-checked answer":
  inspection card offers exactly [Allow once, Allow repository inspection,
  Reject]; full reload + reopen conversation re-presents identical choices
  with no answer sent; selecting the scoped choice sends
  `{decision:"allow_repository_inspection", turnID}` once.
- PASS "stale (expired) answer surfaces notice and reconciles": 409
  `not_pending` answer shows the no-longer-pending notice.

Owners: UX (reconnect/choice-surfacing evidence) — Slot 2 EM direct;
caller maintainer (grant/audit/auto-apply/expiry enforcement) — Worker
evidence in `test/repository-inspection.test.ts` (restart survival, audited
uses, expiry, binding/session fences), unchanged by this fixture.

Grade: **browser-local** (real browser + real bundle, mocked transport).
This closes evidence-map items 3/8/9 at that grade. Hosted full-stack
(deployed Worker + runtime issuing real `repository_inspection` requests)
remains owed under G1-C and was not part of this authorization. G1 stays
OPEN regardless of outcome.

## Parallel credential track R1-7a/R1-7 remainders (scoping only)

Verified at tip; no hosted credential work performed.

- **Hosted intake:** implemented (arbitrary text fields -> Settings vault,
  `vault:<key>` receipts; Slack refuses secret answers -> Work). Remainder:
  operator panel for credential lifecycle — no surface found; owner:
  caller maintainer. Acceptance for any build: panel never renders values,
  rotation/revocation audited.
- **Renewal/expiry:** `vault-records.ts` schema has `expiresAt` but creation
  always writes `null` (line 134); no renewal/refresh path in broker or
  operations. OAuth2 explicitly refused 501 (`credential-broker.ts:203`,
  regression exists). Cheapest valid slice: settable expiry at intake +
  broker refusal past expiry + renewal-by-reintake receipt (no silent refresh).
  Owner: security maintainer.
- **Per-credential grants:** broker enforces per-provider method/path policy
  and audits attempts without values (13 broker tests pass at tip). Remainder
  per roadmap: per-credential (not per-provider) grant scope. Owner: security.
- **Native exposure/egress matrix:** provider-proxy feasibility passed on
  recorded artifact `ac5f9bf` only. Remainder: re-probe current runtime/image
  (provider SSE, clone/fetch, packages; default-deny; no direct
  credential-bearing fallback; archived-state secret scan). Owner: security +
  platform. This is the same matrix as planned item 3 — run once, both uses.

## Proposed §5.3 patch text (for CoS; roadmap.md board-claimed, not edited)

Now 2 row, Exit evidence cell — append after existing text:
"Guardrail and Work-rendering implementations landed (#203/#204) with
installed-evaluator and SSR regressions at `bbefb56`; Slot 2 added the
quote-split deny floor, the server-side persistent-approval fence, and
grant-bound/limit Worker regressions. Remaining exit evidence: interactive
browser + reconnect-of-scoped-grant conformance on a disposable fixture,
Slack scoped-choice parity, and the native R1-7 traversal matrix. G1 stays open."

E19 ledger row disposition — replace "OPEN; extends E1…" with:
"Guardrail repaired locally (#204 + quote-split floor); installed-evaluator
regressions pass. Indirection/traversal vectors remain R1-7 native-matrix
evidence; G1 stays OPEN."

E20 ledger row disposition — replace "OPEN; R1-4b/c and #142…" with:
"Work rendering implemented locally (#203: exact advertised choices incl.
`allow_repository_inspection`/`use_repository_tools`); server fence refuses
generic persistent approval for inspection requests. Interactive-browser and
Slack parity evidence remains; G1-C stays OPEN."

## Staffing

- PM (evidence map): EM direct (no separate worker spawn in this session).
- Security + caller maintainers: EM direct for scoping + executed fence/
  guardrail changes.
- UX/UI consultative: EM direct file-level review of
  `web/workspace/question-card.tsx` + `work-data.ts` (no defects found in
  Work surface; Slack surface gap recorded as planned item 1).
- Not staffed: separate browser-fixture operator (hosted HOLD), native-image
  probe operator (no Docker/native run in this lane), Slack scoped-button
  implementer (Slot 3 surface; omission executed instead).