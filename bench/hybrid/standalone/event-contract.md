# PORT-5b.1 · OpenCode durable event contract (#463)

**Result: replay verified locally on 2.6.4; cancellation compatibility blocked.**
This investigation for #483 under #481 does not release the #456 integration
hold. Pinned observations were re-run on OpenCode 2.6.4 on 2026-12-18 (#463);
see [upgrade evidence](../../../docs/evidence/463-opencode-264-upgrade-2026-12-18.md).

From the repository root, use frozen installs at `.`, `runtime/opencode` and
`bench/hybrid/harness`. The fixture uses only the local deterministic provider.
It starts the existing server on loopback with private temporary HOME/XDG
directories and project config and model fetch disabled.

```sh
bun --no-env-file --no-install bench/hybrid/standalone/portable-opencode-verify.mjs --event-contract
bun --no-env-file --no-install test bench/hybrid/standalone/event-contract.test.ts tests/work-register.test.ts
bun run test:workers test/usage-sources.test.ts test/session-unreplayable.test.ts
node bench/hybrid/harness/verify.mjs
```

Exit zero from the first command means the pinned observations were reproduced,
including the **blocked** case. Unexpected changes fail the run. The JSON
contains package versions, source hashes, event envelopes, message IDs and
usage, without prompts, tool arguments, paths to temporary state or secrets.

## What was measured

- **Pins.** The [#480 matrix](../../../scripts/portability/packages.ts) checks
  direct dependencies and locks. The probe also reads the installed client,
  server, schema, plugin, util and runtime `@opencode/sdk` explicitly in
  both trees, the root client and the benchmark SDK (all 2.6.4), and Effect
  (4.1.0). An injected SDK 2.6.5 fails before either the native server or the
  Node workerd harness is spawned by the contract tests; no lock or installed
  package is edited.
- **Native server.** macOS arm64, Bun 1.4.4, `runtime/opencode/server.ts`,
  `events.persist: true` in `runtime/opencode/options.ts`. A fresh session has
  empty history. Submit `msg_fixture463replay` once. Hold the provider after
  entry to `doStream`, abort the following log at `log.synced` 4, then let the
  provider finish. Pinned 2.6.4 publishes `session.step.started` lazily on the
  first output or tool activity, so the held prefix ends at
  `session.inbox.delivered`; the released stream continues at sequence 5.
  Reading `after: 4` yields 5–11 and watermark 11. Restart
  the server on the same state. Full history, IDs, event bodies and the suffix
  match exactly. From prompt submission through the last post-restart suffix
  read, the provider entry log records one invocation. This observation does
  not cover later work or retries outside that window.
- **Usage.** Sequence 10 is `session.step.ended` (10 input, 1 output, zero
  fixture cost); 11 is `session.execution.succeeded`. `durableUsageEvent`
  binds the source to the assistant. Removing the price raises
  `UnknownUsagePriceError`, leaving the cursor unacknowledged so the unknown
  step retains its hold. Product replay and the fixture now share
  `src/durable-event-contract.ts`: supported durable versions are v1/v2,
  with v2 derived from the pinned `@opencode/schema` 2.6.4 manifest for
  `session.deleted`, `session.forked`, `session.instructions.updated`,
  `session.tool.success` and `session.tool.failed`. The 2.6.4 manifest adds
  `session.tool.durable` at durable version 1 (payload sessionID,
  assistantMessageID, id and data), so it remains a v1 event; optional
  `credentialID` fields on `session.step.started` and
  `session.compaction.ended` stay within their existing versions. Event
  envelopes/IDs/sessions match, sequences are strictly increasing with unique
  event IDs (forward reserved gaps from fork/import/migration are allowed),
  and the final sync marker may be ahead of the last observed event
  but never behind it. A terminal execution must follow an explicit
  `session.execution.started` (including suffix replays via stored fences);
  consecutive upstream terminals such as shutdown-interrupted then
  restart-exhaustion failed are allowed after that start. Malformed events,
  version drift, duplicate/non-increasing sequences, markers behind rows and
  terminals without a start raise typed `DurableLogUnreplayable`. A non-user
  interruption remains a terminal fence with `terminalOutcome` unset, so it
  does not confirm a user stop.
- **Light SDK (separate workerd receipt).** The contract test submits
  `msg_aboiteau-hybrid-receipt-probe` once through `OpenCodeHarness`. The
  fixture holds the first provider entry, aborts `session.log({follow:true})`
  at watermark 4 and releases the model. After the tool round trip finishes,
  evict the object. A read-only `after: 4` on the new instance must return
  5–19 plus watermark 19. Compare the joined stream to the original identity
  envelopes and match history IDs and both usage records (10/1 each).
  The persisted counters must still show two model calls (one continuation)
  and one tool read. This is an SDK disconnect, not HTTP, an in-flight
  eviction or light permission qualification. The ordinary `verify.mjs`
  separately exercises duplicate submissions and dropped accounting replies.
- **Linux CI host.** The `check` job runs `event-contract.test.ts` as a
  direct process on `ubuntu-latest`. It reuses the root and runtime installs
  plus the harness graph from `scripts/portability/check.ts --install`. The test logs OS, architecture, Bun version, replay cursors and
  the blocked cancellation observation. A passing probe reproduces the late
  callback; it does not qualify revocation or run the checker image.
- **Linux image reference only.** The [earlier Linux ARM64 episode](../../../docs/evidence/hybrid-portable-opencode-linux-2026-12-02.json)
  used Bun 1.4.5 on image
  `sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2`.
  That image predates the 2.6.4 repin: the runtime lock, server and options
  hashes differ, and the image was not rebuilt or rerun. No container
  runtime was available locally. The host test does not exercise image
  staging in `verify-portable-container.mjs` or the ordinary Stow-backed
  verifier invoked by `portable-linux-driver.mjs:50` (with or without
  `--product`). Both remain unverified here. No task VM, live inference,
  real settlement or production integration was tested.

## Live permission pair versus durable replay (#463 → #439, 2026-12-20)

On `d3b07a6c` plus this probe, the direct macOS arm64 server (Bun 1.4.4)
and local workerd harness resolved OpenCode 2.6.4 and Effect 4.1.0.
The two replay probes above reproduced cursor 4, native terminal 11 with one
provider acceptance, and light terminal 19 with one tool read. Neither launch
used a container image; there is no measured image digest for these runs.

For `msg_fixture463approve`, subscribe before submission and wait for
`server.connected`. The live `permission.asked` and `permission.replied`
(`once`) matched the same session and pending request. Neither carried a
durable envelope. With the request open, the durable log synced at 10
(`session.step.streamed`). After the reply it continued with `session.tool.success`
at 11 and ended at 19. Neither permission event occurred in full history or
the restarted suffix. The callback recorded one approved effect. This is a
live permission observation, not an ordered wait cursor or a question probe.

A session-bound deadline clock now refuses even the first count-only sample:
a locally incremented sample version cannot prove the stream missed no wait.
Only ordered receipts may advance it. There is no production producer wired
to that ingress. Do not infer a pause from tool duration, permission lists or
live events. Sessionless sample clocks remain supported; enforcement stays off.

## Built-in question lost across server restart (#439)

Run this opt-in case from the repository root with the pinned runtime and
harness dependencies installed:

```sh
bun --no-env-file --no-install bench/hybrid/standalone/portable-opencode-verify.mjs --event-contract --question-form-gap
```

Expected for a replayable wait: the original dispatch has ordered, durable
form-open and resolution or interruption records with a stable form ID.
An observer must be able to reconstruct them after missing the live events.

Observed on OpenCode 2.6.4: the local provider invoked the built-in question
tool. The live `form.created` matched the pending form at cursor 10. After
server restart with the same private state, the pending list was empty.
Full replay preserved the original prompt and prefix. The suffix contained
`session.tool.failed`, `session.step.failed`, `session.execution.interrupted`
and the sync marker. Neither replay contained a form transition.

The probe reports `compatibility: blocked` when it reproduces this omission.
The server receives SIGTERM before any answer. This exercises process
restart, not machine loss. A host observer can miss a transition between the
core mutation and a plugin callback. Core must persist both permission and
form transitions atomically with the wait state, including cancellations,
and expose ordered replay tied to dispatch and wait IDs. Enforcement stays off.

## Minimal upstream case: a late permission reply resumes a cancelled callback

1. Register a synthetic CodeMode tool that awaits `ctx.permission.assert`
   and appends one local marker after it resolves. Configure an `ask` rule.
2. In the control session, reply `once`. The marker appears once, the
   continuation returns the fixed value and two usage sources are recorded.
3. In a fresh session, interrupt with `resume: false` while the request is
   pending. Wait for `session.tool.failed` v2, `session.step.failed` with
   usage, then `session.execution.interrupted` (`user`). There is no marker.
4. The same request remains in `permission.list`. Replying `once` appends
   the marker **after** interruption. The durable log still ends at the same
   interruption. The callback continued. No further model entry was observed
   through the final call-log read. The tool has no workspace access.

## Interruption controls · PORT-5b1-CURSOR

Each row uses a fresh session. The effect is a real local append by the
synthetic tool **after** its permission check, independent of log status.
At the pending request, save the synced prefix through `step.streamed` (10).
Reopen from 10 and compare with the full log, then restart and compare the
same cursor suffix, event identities, usage and pending list again.

| Decision | Durable terminal | Tool appends | Model continuations |
| --- | --- | ---: | ---: |
| `once` while pending | succeeded | 1 | 1 |
| interrupt, wait for terminal, then `once` | interrupted | **1 (qualification failed)** | 0 |
| interrupt, wait for terminal, then `reject` | interrupted | 0 | 0 |

The rejection control measures only this observation window through the
post-restart reads. It cannot make a racing late approval safe. The smallest
open gap on 2.6.4 is that interrupting does not invalidate the pending
permission before a late `once` can release the callback.

A terminal log alone cannot certify revocation. Keep this as a blocker for
effectful integration until cancellation fences pending approvals and late
callbacks. The 2.6.4 pin still reproduces raw 1/1/0 and controller-mediated
1/0/0. No upstream pin change is proposed. [Replay discussion](https://github.com/anomalyco/opencode/issues/35015)
and [CLI persistence discussion](https://github.com/anomalyco/opencode/issues/42839)
are context; the measured launch is neither stock CLI nor ACP.


## Aboiteau stop and approval controls · PORT-5b1-LATE

The same direct-host probe runs three more fresh sessions through
`ConversationDeliveryControls.stop` and `ConversationControlPlane.onPermission`
with the shared `ConversationAdmissions` lock. The Bun process uses in-memory
controller storage, inert scheduling and a no-op Workers trace adapter. The
client, server, local provider and append counter are the same as above.

| Decision through Aboiteau | Reply | Appends |
| --- | ---: | ---: |
| `once` before stop | 200 | 1 |
| `once` after stop and terminal interruption | 409 | 0 |
| `reject` after stop and terminal interruption | 200 | 0 |

The blocked request remains listed upstream before restart. The contract
checks the append log again after restart and suffix reads. The raw controls
still require **1/1/0**. Both `native.controlled` and `native.guarded`
require **1/0/0** for valid approval, late approval and rejection.

The guarded probe sends `once` directly to the runtime after interruption.
It uses the same [permission boundary](../../../runtime/opencode/repository-inspection/files.ts)
as `repository_inspect`: read the tool signal before requesting permission,
then check it synchronously before starting the effect. The cancelled callback
must record `guard-denied` without appending `approved` or continuing the model.
A second `once` for the successful request must return `PermissionNotFoundError`
for that request. The action log must stay unchanged through restart and replay.
This protects the instrumented callback before entry. It cannot undo an effect
already started or invalidate a pending request inside the pinned runtime.

Stop records the currently pending session/request pairs in its transaction.
Permission synchronization also fences requests observed on the stopped turn
before publishing the snapshot. They stay fenced after pruning and eviction,
even when the first click is on a later turn in the same session. For legacy
stop intents without a turn ID, the controller matches the session, reservation
and run start used by stop admission. A changed reservation or run start allows
a new request through the usual authorization checks.
Approval checks the current local owner, stop intent and cancellation even
when the runtime still offers the request. An approval already sent before
stop may have executed. A durable pre-send marker makes a missing acknowledgement
`permission_dispatch_unknown` (503) while still listed, including on a later
approval attempt. A typed missing request can clear local pending state; it
does not prove whether an effect happened. The controller never counts an
unknown as zero. Run the storage and eviction checks with:

```sh
bun run test:workers test/questions.test.ts test/turn-cancel.test.ts test/permission-reply.test.ts test/repository-inspection.test.ts test/browser-questions.test.ts
```

This covers controller-mediated replies for known requests. It does not
revoke a dispatched callback, establish provenance for a request first seen
on a subsequent turn, or protect a direct runtime caller. Stopped and
unresolved request markers have no time-based expiry. Reconciliation,
upstream invalidation, light cancellation and image qualification remain open.

## Shared contract and launch guard · PORT-5b1-COMPAT

The shared pure validator `src/durable-event-contract.ts` is used by
`durableUsageEvent`, `replayLogLocked`, the accounting-cutover log preview
and the fixture's `checkLog` (the fixture separately checks its own exact
contiguous transcript). It rejects future or type-mismatched durable versions
(the pinned schema manifest test guards the five v2 types and the v1
`session.tool.durable` event), malformed or
foreign events, duplicate IDs, non-increasing or duplicate sequences, rows
after `log.synced`, sync markers behind observed rows, malformed stored
started/terminal fences, and terminals without a preceding start. Reserved
forward sequence gaps and marker watermarks ahead of the last observed row are
accepted for fork, import and migration logs; consecutive terminals after a
start are accepted. A terminal-only suffix is accepted only when stored
execution state already carries a valid start fence. Unknown price still throws
`UnknownUsagePriceError` instead of becoming zero or an unreplayable session.

`scripts/portability/runtime-guard.ts` reuses `verifyMatrix` and
`verifyGraph` from the compatibility matrix, including the runtime lock digest,
installed package manifest versions, licenses and declared asset digests
(the runtime graph declares no assets; package file contents are not hashed).
`runtime/opencode/server.ts` runs `verifyRuntimeInstall()` in its
dependencies stage before importing OpenCode or Effect, so lock or installed
version drift exits 69 without a ready server or session creation. Coverage
differs by profile:

| Profile | Launch guard exercised | Limit |
| --- | --- | --- |
| Direct native host process | Fixture `preflight()` rejects graph/version drift before spawn; `server.ts` rechecks the actual runtime install at startup | Local Darwin arm64 verification only; Linux image and Stow driver not rerun |
| Light workerd harness | Fixture `preflight()` checks the root, runtime and harness graphs plus installed SDK rows before launching the Node harness | Does not execute `server.ts`; no in-process server guard or cancellation coverage |
| Container image | `server.ts` executes the same guard when the control server starts OpenCode; `Dockerfile`/`.dockerignore` copy the guard, matrix and package checker; container/linux staging lists include them | Image not rebuilt or run here; Linux image digest remains a reference from the earlier episode |

The guard is not a pin change and does not claim upstream revocation,
machine-loss durability or #456 authority. #455/#452 holds remain; the
current store stays authoritative.
