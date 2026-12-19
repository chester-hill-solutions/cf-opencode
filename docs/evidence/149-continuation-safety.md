# #149 continuation safety — fenced retry, steering and rejection dispatch

Date: 2026-12-19
Base: originally `7b0faafd3029800a9d7abcc671e27e376f09e01d`; rebased onto
`dcaaa97817a786e61875c0ae218b4f6df629b880` (`origin/main`, includes #836;
verified again before final checks).
Branch: `delivery/149-continuation-p0`
Post-rebase implementation head: `e4d8910c69556ba9849c9c00a251b626e9d0b906`
(this evidence/TODO refresh is a follow-on docs commit).
Scope: bounded P0 continuation-correctness slice. Synthetic/local Worker and Bun
evidence only. No deployment, hosted or browser journey, live provider call,
credential, spending, new Cloudflare binding, dependency or public surface. No
gate transition or authority claim; current store remains authoritative;
#456/#455/#452 holds remain.

## What changed

### 1. Typed failure classification (bounded)

- `src/messages.ts`: `TurnFailure` now carries an optional `kind`:
  `denied_tool` | `intentional_end` | `transient_interruption` | `failure`.
  It is derived only from structured runtime error tags (`type`, `name`,
  `code`, `reason`) when present; legacy message-only payloads leave `kind`
  absent so their existing message/status contracts and bounded text fallback
  are unchanged.
- `src/conversation/failure-policy.ts`: `isRetryableTurnFailure` trusts an
  explicit structured kind before falling back to the existing terminal/retryable
  message patterns. Denial and intentional end are terminal; an explicit
  transient interruption is retryable; unrecognised/generic structured failures
  are terminal.
- Boundary: real hosted runtime payloads that emit these tags were not captured
  in this slice. The mapping is the conservative synthetic contract; the legacy
  text fallback still covers payloads that provide only a display message.

### 2. Fenced, ownership-checked retry delivery

- `src/conversation-state.ts`: `turnRetry` gains an internal durable
  `delivery` fence (`dispatching` / `unknown` token + timestamp) and
  `supersededAt`.
- `src/conversation/turn-retry-state.ts`: atomic serialized transitions on the
  existing `ConversationStore`:
  `beginTurnRetryDelivery` rechecks running phase, current turn/session,
  dispatched budget hold, turn terminal/cancellation state, pending retry
  identity and steering supersession before writing the `dispatching` fence;
  `completeTurnRetryDelivery` records `promptedAt` only for that token;
  `markTurnRetryDeliveryUnknown` transitions to typed `unknown` without a
  resend; `supersedeTurnRetry` and `recordTurnRetryPromptFailure` avoid stale
  overwrites. `ConversationStore.update` exposes only the serialized state
  transition used by these helpers.
- `src/conversation/turn-retry.ts`: runtime preparation runs before the shared
  admission/control lock so stop can still win during startup without inverting
  admission and runtime lock order. Under the same lock used by stop, cancel and
  steer, retry claims the fence, sends one continuation prompt and records
  `promptedAt`. A post-claim send or post-send bookkeeping failure becomes typed
  `unknown`, emits one error once and never schedules a duplicate prompt; the
  hold, turn, session, work order, acceptance criteria and workspace binding are
  untouched. A failure before a claim still backs off safely. A crash leaving a
  `dispatching` fence recovers as `unknown` on observation.
- `src/conversation.ts` and `src/conversation/turn-execution.ts`: production
  passes the existing admissions lock to retry; focused test harnesses may omit
  it only in unit seams.
- `src/conversation/turn-observation.ts`, `src/work-progress.ts`,
  `src/slack-commands.ts`: ambiguous/superseded retries poll normally, stop
  reporting an automatic retry milestone, and `TurnRetryStatus` exposes additive
  `delivery: "unknown"` with an explicit not-resending status line.

### 3. Steering during retry backoff

- `src/conversation/delivery-controls.ts`: after the runtime accepts steering,
  `supersedeTurnRetry` marks an unprompted automatic continuation for that turn
  superseded. An ambiguous/rejected steer does not supersede it. Accepted
  steering keeps its existing acknowledgement, idempotency receipt, event and
  budget hold.
- `ConversationTurnRetry.resume` returns the failed-step baseline without
  prompting for a superseded retry, so the steered step owns the turn and a new
  failure after steering may schedule a fresh bounded retry.

### 4. Durable rejection fence

- `src/conversation/control-plane.ts`: normal `reject` decisions, like
  `once`/`always`, now go through `dispatchApproval` and its durable
  `dispatching` / stop fence. Successful rejection keeps the existing
  `operator_deny` reason code and denial feedback contract; blocked, lost-ack
  and ambiguous outcomes keep the existing 409/503 contracts.
- `src/conversation/repository-inspection.ts`: the shell-to-structured-tools
  rejection redirect also uses `dispatchApproval`, preserving the existing
  success response and returning `permission_dispatch_unknown` on ambiguity.

### 5. Resumed reply excludes interrupted-step narration

- `src/conversation/turn-execution.ts`: observation now computes
  `latestAssistantReply(messages, baseline)` from the resumed baseline as well
  as settlement/failure classification. A retried or steered continuation's
  retained public reply contains only post-resume output; earlier turn history
  remains in the runtime messages. Normal turns are unchanged because their
  baseline equals `state.turnBaseline`.

## Tests and local checks

All checks were run in the dedicated worktree on the branch above; dependencies
were installed with `bun install --frozen-lockfile` and
`bun install --cwd runtime/opencode --frozen-lockfile`.

- Bun focused suite:
  `bun test tests/delivery-controls.test.ts tests/messages.test.ts tests/turn-retry-policy.test.ts tests/turn-retry-safety.test.ts tests/slack-commands.test.ts tests/work-register.test.ts`
  — 6 files, 93 passed, 0 failed (2,541 expect calls). New coverage includes:
  structured failure kinds and status, steering supersedes only on accepted
  steer, stop during runtime preparation, stop after prompt, successor/superseded
  isolation, send failure and post-send persistence failure typed unknown with no
  resend, and crash-recovered dispatching fence.
- Worker focused suite (including new/changed cases):
  `bun run test:workers test/questions.test.ts test/permission-reply.test.ts test/turn-retry.test.ts test/repository-inspection.test.ts test/quota-admitting.test.ts test/turn-receipts.test.ts test/turn-cancel.test.ts test/turn-reply-delivery.test.ts test/turn-permission-delivery.test.ts test/turn-question-delivery.test.ts test/slack-commands.test.ts test/slack-interaction-feedback.test.ts test/turn-events.test.ts test/quota-lease-stop.test.ts --maxWorkers=1`
  — 14 files, 169 passed, 0 failed. New Worker coverage includes steering
  during backoff preserving turn/session/work order/workspace/hold with no
  duplicate prompt and no pre-resume narration, post-send storage fault with one
  prompt and typed unknown, reject lost-ack fence across eviction/restart, stop
  fenced reject without runtime call, and repository shell-redirect lost-ack
  fence.
- Worker privacy diagnostics: `bun run test:workers test/privacy-diagnostics.test.ts --maxWorkers=1`
  — 1 file, 2 passed.
- Portable workflows/conformance (run because permission dispatch changed):
  `bun test tests/portable-workflows.test.ts tests/portable-conformance.test.ts`
  — 2 files, 90 passed, 0 failed (569 expect calls);
  `bun run test:workers test/cli-conformance.test.ts --maxWorkers=1`
  — 1 file, 9 passed, 0 failed.
- `bun run typecheck` — passed (root, tests, worker-tests, UI, qualification
  configs and runtime/opencode).
- Scoped ESLint on all changed/new TypeScript files — 0 errors (existing
  warnings only).
- `bun run check:strict-types` — 189 existing diagnostics, no new debt.
- `bun run check:lint-ratchet` — 1,715 files, 861 existing identities, no new
  debt.
- `bun run check:dry` — 48/30 clones, 406/270 duplicated lines (within
  baseline); `check:telemetry` passed (8 spans, 38 lifecycle events);
  `check:file-size` passed (4 existing files over 800 lines, no growth; the
  baseline was tightened for `src/conversation.ts` 535 -> 533);
  `check:config`, `check:tenancy-boundaries` (453 files, 0 violations) and
  `git diff --check` passed.
- Not run here: full offline CI, PR CI, main verification, synthetic Work/Chat
  browser journeys, hosted replay, deployment or any live provider call.

## Remaining acceptance boundary / open decisions

- **Hosted runtime interruption after steering is unverified.** No hosted or
  browser rehearsal was run. The required outstanding evidence remains a genuine
  non-user runtime interruption after acknowledged steering followed by one
  continuation on the original session/turn with preserved task/acceptance
  criteria/workspace binding/hold, no permission write, retained final reply,
  single settlement and Stop affecting only an active successor.
- **First-class caller continuation is not added.** There is still no
  HTTP/MCP/CLI "continue this exact turn" operation. The internal same-turn
  bounded retry is now safer and preserves identity/hold, but a caller after
  exhaustion or terminal classification still starts a fresh turn (apart from
  the existing Slack-specific workspace-access synthetic continuation). A
  bounded follow-on API slice needs an owner decision on route/tool name,
  request shape, idempotency key, allowed states (running, terminal, exhausted),
  whether it consumes a retry attempt or hold, and exact preservation/refusal
  responses.
- **Hosted structured error tags need capture.** The typed classifier accepts
  canonical structured tags and leaves legacy regex fallback intact; a hosted
  capture is still needed to confirm which tags the real runtime emits for
  denial, intentional client end and transient interruption before claiming the
  regex policy is fully replaced.
- **Exactly-once provider delivery is not claimed.** The local durable fence
  prevents Controller-side duplicate prompts after ambiguity; if a prompt was
  accepted by the runtime but local bookkeeping was lost, the outcome stays
  typed unknown with the reservation retained for an operator rather than
  blindly resending. No runtime prompt dedupe ID was added.
- **Steering supersession write is best-effort after runtime acceptance.** If
  the local supersession write fails after an accepted steer, steering remains
  acknowledged under the existing contract; no new failure/retry surface was
  added for that storage fault.
