# #149 continuation safety — fenced retry, steering and rejection dispatch

Date: 2026-12-19
Base: originally `7b0faafd3029800a9d7abcc671e27e376f09e01d`; rebased onto
`db01b5f2d1a8b60497dbbe0b07fa96b3ecf5ff01` and then
`d573a91e17a6fcc85c2468fcdf3a36f9e3ba7ddd` (`origin/main`, includes
#836/#838/#841; verified before final checks).
Branch: `delivery/149-continuation-p0`
Latest rebased commits: `8b1062a` (continuation safety), `ed8947e`
(post-rebase facts), `b01a021` (PR #843 event-contract/rejection fix),
`f3992b8` (evidence refresh), `7f3ca79` (first review-fix commit),
`4eb5fa2` (timestamp/classifier follow-up); the message-delivery steering-prompt
assertion fix is the current branch tip over `4eb5fa2`.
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
  `code`, `reason`) when present; tags split camelCase boundaries and tokenize
  delimiter/underscore reason values (e.g. `PermissionDeniedError` ->
  `denied_tool`, `session.execution.interrupted` + `reason:"user_cancelled"`
  -> `intentional_end`, both terminal). Reason tokens also classify
  `stopped`/`stopping` as intentional; `runtime`/`shutdown` only trigger
  transient classification through reason semantics or paired runtime/activity
  tokens (so `runtime_shutdown` is transient while `RuntimeError` with
  terminal text and `runtime.invalid_request`/`unauthorized`/`policy_violation`
  remain terminal via generic failures taking precedence). Legacy message-only
  payloads leave `kind` absent so existing message/status contracts and
  bounded text fallback are unchanged.
- `src/conversation/failure-policy.ts`: `isRetryableTurnFailure` trusts a
  recognised structured kind before falling back to the existing
  terminal/retryable message patterns. Denial and intentional end are terminal;
  an explicit transient interruption is retryable; recognised generic-failure
  tags (`failure`) are terminal. Unrecognised structured tags leave `kind`
  absent and conservatively keep the bounded legacy text fallback (tested with
  `{ type: "provider.no-route", message: "Service unavailable" }`); an unknown
  structured payload is not forced terminal while hosted tags remain unknown.
- Boundary: real hosted runtime payloads that emit these tags were not captured
  in this slice. The mapping is the conservative synthetic contract; the legacy
  text fallback still covers payloads that provide only a display message or an
  unrecognised structured tag.

### 2. Fenced, ownership-checked retry delivery

- `src/conversation-state.ts`: `turnRetry` gains an internal durable
  `delivery` fence (`dispatching` / `unknown` token + timestamp) and
  `supersededAt`; `turnSteering` records the most recent accepted steering
  turn/session/timestamp and generated steering prompt `messageID` even when
  no retry exists yet.
- `src/conversation/turn-retry-state.ts`: atomic serialized transitions on the
  existing `ConversationStore`. `recordAcceptedSteering` persists the durable
  steering marker and supersedes an unprompted pending retry; it works with or
  without a pending retry. `scheduleTurnRetry` runs under the steering lock and
  fences pre-steer failures with a superseded observation fence instead of
  scheduling a prompt (pump does not settle the old failure). Ordering prefers
  observed runtime message order when both the steering prompt id and failure
  id are present. Otherwise it normalizes failure/accepted/observation times
  through the shared `toMillis` helper and treats absent/invalid timestamps
  conservatively as pre-steer; future-dated timestamps are clamped to controller
  observation time and failures within a bounded 500 ms skew window around
  accepted steering are fenced. This fallback is explicitly bounded: when
  message ordering is unavailable, a pre-steer timestamp more than the skew
  window ahead and already in the past at observation cannot be distinguished
  from a late post-steer failure. `beginTurnRetryDelivery` verifies the exact
  locked phase, turn/session, dispatched reservation ID/date and `runStartedAt`
  before writing the `dispatching` fence and returns the locked session and
  reservation metadata for prompt startup. `completeTurnRetryDelivery` records
  `promptedAt` only for that token; `markTurnRetryDeliveryUnknown` transitions
  to typed `unknown` without a resend; `recordTurnRetryPromptFailure` refuses
  to record 5-minute backoff when the current turn is stopped, terminal,
  non-running or the retry is superseded/fenced.
- `src/conversation/turn-retry.ts`: runtime preparation runs before the shared
  admission/control lock so stop can still win during startup without inverting
  admission and runtime lock order. Retry scheduling and its `turn:observe`
  wake job run inside the same lock as steering, so a steering re-arm cannot be
  overwritten by a late retry job. Under that lock retry claims the fence, sends
  one continuation prompt using the locked claim session/reservation metadata and
  records `promptedAt`. A post-claim send or post-send bookkeeping failure
  becomes typed `unknown`, emits one error once and never schedules a duplicate
  prompt; hold, turn, session, work order, acceptance criteria and workspace
  binding are untouched. A failure before a claim still backs off safely unless
  the turn is stopped/terminal/superseded. A crash-left `dispatching` fence
  recovers as `unknown` on observation and is presented the same as unknown.
- `src/conversation.ts` and `src/conversation/turn-execution.ts`: production
  passes the existing admissions lock to retry; `completeOrRetry` treats a
  superseded schedule outcome as still-running observation rather than failure.
- `src/conversation/turn-observation.ts`, `src/work-progress.ts`,
  `src/slack-commands.ts`: ambiguous/superseded retries poll normally; both
  `dispatching` and `unknown` fences map to `delivery: "unknown"`, suppress the
  retrying milestone and show the explicit not-resending status line.

### 3. Steering during retry backoff

- `src/conversation/delivery-controls.ts`: after the runtime accepts steering,
  `recordAcceptedSteering` persists the steering marker and marks an unprompted
  automatic continuation superseded. Ambiguous or pre-transport refused steers
  set neither marker nor `supersededAt`. When steering supersedes a pending
  retry, the delivery control calls `schedule()` to re-arm a normal
  `turn:observe` wake instead of leaving the old backoff job. Accepted steering
  keeps its acknowledgement, idempotency receipt, event and budget hold; its
  generated `msg_steer_` prompt id is stored in the marker and sent to the
  runtime for message-order fencing.
- `ConversationTurnRetry.resume` returns the failed-step baseline without
  prompting for a superseded retry; a new failure after accepted steering may
  schedule a fresh bounded retry. A pre-steer failure observed before any retry
  exists is fenced as superseded and never schedules a duplicate prompt.

### 4. Durable rejection fence (distinct from effectful approvals)

- `src/conversation/permission-dispatch.ts`: adds `rejectionRefusal` and
  `dispatchRejection` (sharing the durable fence/delete mechanics with
  `dispatchApproval`). Rejections are non-effectful, so a prior `stopped`
  fence does not block them: they still require the matching session and pending
  request, write a durable `dispatching` marker before sending, delete it after
  success, and leave it as typed `unknown` if the send acknowledgement is lost
  (retries/restart return 503 `permission_dispatch_unknown`, never a second
  runtime reply). Once/always approvals keep the stricter `dispatchApproval`
  refusal on stopped/stop-fenced requests (409 `not_pending`).
- `src/conversation/control-plane.ts`: normal `reject` decisions use
  `dispatchRejection`, preserving the existing `operator_deny` reason code and
  denial feedback contract. This restores the pinned #463/#742 contract verified
  by the event-contract probe: after stop/terminal, rejecting a pending
  permission reaches the runtime, returns 200 on `onPermission` (204 on the
  questions route), clears pending and records zero effects; once/always return
  409 `not_pending`. A lost rejection acknowledgement still stays durably
  unknown across retry/restart.
- `src/conversation/repository-inspection.ts`: the shell-to-structured-tools
  redirect is also a non-effectful rejection and uses `rejectionRefusal` /
  `dispatchRejection`, so a stopped pending redirect may clear pending when the
  bound repository and live turn still match (200 `{ok:true}` through the
  internal route), while approval/grant paths remain blocked after stop. Its
  lost-ack fence stays unknown (503) across retries.

### 5. Resumed reply excludes interrupted-step narration

- `src/conversation/turn-execution.ts`: observation now computes
  `latestAssistantReply(messages, baseline)` from the resumed baseline as well
  as settlement/failure classification. A retried or steered continuation's
  retained public reply contains only post-resume output; earlier turn history
  remains in the runtime messages. Normal turns are unchanged because their
  baseline equals `state.turnBaseline`.

## Tests and local checks

All checks were run in the dedicated worktree on the branch above; dependencies
were installed with `bun install --frozen-lockfile`,
`bun install --cwd runtime/opencode --frozen-lockfile`, and
`bun install --cwd bench/hybrid/harness --frozen-lockfile` for the event
contract probe. Only `tests/turn-retry-safety.test.ts` is a new test file;
`tests/turn-retry-policy.test.ts` and the other listed test files are extended
existing files.

- Bun focused suite:
  `bun test tests/delivery-controls.test.ts tests/messages.test.ts tests/turn-retry-policy.test.ts tests/turn-retry-safety.test.ts tests/slack-commands.test.ts tests/work-register.test.ts`
  — 6 files, 110 passed, 0 failed (2,691 expect calls). New coverage includes:
  structured failure kinds/status (camelCase denial, tokenized `user_cancelled`,
  `stopped`/`stopping`, `RuntimeError` with terminal text, runtime-prefixed
  generic failures, `runtime_shutdown`) and unrecognised-tag legacy-text
  fallback; retry-progress/status suppression for both unknown and dispatching
  fences; Slack unknown status wording; steering before a retry exists and
  injected at the scheduling lock (no retry scheduled); seconds-based post-steer
  timestamp scheduling, absent timestamp fencing, 500 ms skew boundary
  (+500 fenced, +501 scheduled), future timestamp clamp, message-order override;
  accepted steering marker vs ambiguous/refused/absent retry; locked
  reservation/date/run identity mismatch refusal with no prompt and locked
  startup metadata; prompt-preparation failure on stopped/terminal/superseded
  turns with no 5-minute backoff; stop during runtime preparation; stop after
  prompt; successor/superseded isolation; send and post-send persistence failure
  typed unknown with no resend; and crash-recovered dispatching fence.
- Worker focused suite (including new/changed cases):
  `bun run test:workers test/questions.test.ts test/permission-reply.test.ts test/turn-retry.test.ts test/turn-stream.test.ts test/repository-inspection.test.ts test/quota-admitting.test.ts test/turn-receipts.test.ts test/turn-cancel.test.ts test/turn-reply-delivery.test.ts test/turn-permission-delivery.test.ts test/turn-question-delivery.test.ts test/slack-commands.test.ts test/slack-interaction-feedback.test.ts test/turn-events.test.ts test/quota-lease-stop.test.ts test/control-receipts.test.ts test/session-recheck-retry.test.ts --maxWorkers=1`
  — 17 files, 206 passed, 0 failed (the list includes `test/turn-stream.test.ts`,
  whose recheck fixture carries the realistic matching running turn record
  required by exact turn verification; 10 turn-stream tests pass). New Worker coverage
  includes steering during backoff observing the actual re-armed
  `manual-interrupt` observation job and wake with no duplicate prompt,
  steering accepted before scheduling fencing the pre-steer failure with no
  retry prompt, preserving turn/session/work order/workspace/hold and
  post-resume-only narration, post-send storage fault with one prompt and typed
  unknown, reject lost-ack fence across eviction/restart, reject after stop
  fence clearing pending while once remains 409, stop-fenced reject lost-ack
  staying 503 unknown across restart, and repository shell-redirect stop-clear
  plus grant-blocked and lost-ack fences.
- Message-delivery CI regression: `bun run test:workers test/message-delivery.test.ts --maxWorkers=1`
  — 1 file, 5 passed. Its exact steering prompt body now includes the generated
  `id` validated against `/^msg_steer_[A-Za-z0-9_-]+$/` and asserts the
  persisted `state.turnSteering.messageID` matches; no other exact steer
  prompt-body assertion exists.
- Broad steer-related Worker suite: `bun run test:workers test/api-key-enforcement.test.ts test/control-receipts.test.ts test/conversation-slack-adapter.test.ts test/delegation-unit.test.ts test/delegation.test.ts test/empty-message-key.test.ts test/mcp.test.ts test/message-delivery.test.ts test/portable-authority.test.ts test/questions.test.ts test/repository-broker.test.ts test/slack-actor.test.ts test/tenancy-isolation-identity.test.ts test/tenancy-isolation-interactions.test.ts test/tenancy-isolation-state.test.ts test/turn-cancel.test.ts test/turn-deadline-clock.test.ts test/turn-deadline-policy.test.ts test/turn-model.test.ts test/turn-retry.test.ts test/workspace-revision.test.ts --maxWorkers=1`
  — 21 files, 277 passed, 0 failed.
- Worker privacy diagnostics: `bun run test:workers test/privacy-diagnostics.test.ts --maxWorkers=1`
  — 1 file, 2 passed.
- Event-contract probe (the CI failure reproduction):
  `bun --no-env-file --no-install test bench/hybrid/standalone/event-contract.test.ts`
  — 3 passed, 0 failed (45 expect calls, 54.20s). Native probe reported
  `controlledEffects: [1,0,0]`, controlled once status 409, controlled reject
  status 200 with actions `["accepted"]` and effects 0; light workerd replay
  passed. Local macOS arm64 only; Linux CI rerun remains pending.
- Portable workflows/conformance (run because permission dispatch changed):
  `bun test tests/portable-workflows.test.ts tests/portable-conformance.test.ts`
  — 2 files, 90 passed, 0 failed (569 expect calls);
  `bun run test:workers test/cli-conformance.test.ts --maxWorkers=1`
  — 1 file, 9 passed, 0 failed.
- `bun run typecheck` — passed (root, tests, worker-tests, UI, qualification
  configs and runtime/opencode).
- Scoped ESLint on all changed/new TypeScript files — 0 errors (existing
  warnings only; lint-ratchet no new debt).
- `bun run check:strict-types` — 189 existing diagnostics, no new debt.
- `bun run check:lint-ratchet` — 1,719 files, 861 existing identities, no new
  debt.
- `bun run check:dry` — 48/30 clones, 406/270 duplicated lines (within
  baseline); `check:telemetry` passed (8 spans, 38 lifecycle events);
  `check:file-size` passed (4 existing files over 800 lines, no growth; the
  baseline was tightened for `src/conversation.ts` 535 -> 533);
  `check:config`, `check:tenancy-boundaries` (455 files, 0 violations) and
  `git diff --check` passed.
- Work-register test ran inside the Bun 6-file suite (5 passed).
- Not run here: full offline CI, full Worker suite beyond the 17 targeted files
  and 21-file steer-related suite, PR CI, main verification, synthetic Work/Chat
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
