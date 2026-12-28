# Aboiteau master plan

**This is the single canonical plan.** Product direction, sequencing, acceptance
and gate status live here. The [live work register](../TODO.md) tracks assignments,
checkpoints and stops. See the [README](../README.md) and [update rules](../AGENTS.md).
Other documents under `docs/` provide evidence, design input, research or
operational guidance. This plan resolves conflicts. Section 8 records the
reconciliation.

Last reconciled 2026-12-18. Previous planning authorities folded in here include
`docs/plans/execution-service-delivery.md`, `docs/plans/sandbox-lighter-plan.md`,
`docs/plans/stow-workspace-integration.md`, `docs/plans/r1-4a-caller-contract.md`,
`docs/plans/conversation-lifecycle-adoption.md` and this file's earlier revisions.

For the end-to-end implementation sequence, start with the
[portable work delivery plan](#portable-work-delivery).

Start with [accountable delegation](#accountable-delegation).
Prioritize [one durable Objective](#product-work-order) for [one agent](#single-agent-acceptance).
Prove that another client can [resume and verify it](#objective-continuity). The
[hybrid follow-up](#hybrid-qualification-review) covers when that same agent
needs native compute. See the [delegated work review](#delegated-work-review)
for the December 12 proposal, [four qualification baselines](#qualification-baselines) and
[the existing package owners](#integrated-review-map).

Start with the [current product sequence](#current-product-sequence). The
[gate ledger](#current-gate-ledger) records release prerequisites, and
[Agent automations](#agent-automations) defines the schedule and event slices.
[CLI work submission](#cli-work-submission) records the hosted file and model
workflow and locally verified GitHub issue input. [Live updates in Work](#live-work-updates)
tracks hosted reply-stream qualification and in-progress change evidence.
[Actions in existing team tools](#actions-in-team-tools) defines the Slack and
GitHub handoff and the follow-on caller and automation work. The
[Slack workspace access](#slack-workspace-access) is the primary pre-alpha
Slack workflow.
The [agent browser](#agent-browser) records the separately pinned standalone
component and conversation opt-in policy: headless by default, headed by opt-in.
The [browser handover](#browser-handover) remains a separate, planning-only
R2-12 item and is not changed by the R2-11 portable work plan.
The [December 10 assessment](evidence/code-assessment-2026-12-10.md) records cold
Review behavior, submit retry after key eviction and intermittent Slack
credential continuation. The [December 3 assessment](evidence/code-assessment-2026-12-03.md)
retains image startup, workspace recovery and checker qualification evidence.
The [hybrid execution target](#hybrid-execution) makes the OpenCode/CodeMode
non-VM path and independent Stow lifetime required delivery work before a
full-machine-first cutover.

---

## 1. How this plan works

- **One authority.** This file owns goals, order, acceptance and gate status.
  Evidence documents may be linked and quoted; they cannot open or close a gate.
- **Evidence, not narrative.** A gate changes only when a recorded check with a
  command, artifact revision and result supports it. Test counts, plans, builds
  and local mocks do not close runtime or external-pilot gates.
- **Bounded change.** Prefer one supported path, hard cuts with named retained
  data, and no compatibility adapter without a concrete caller or retained-data
  requirement.
- **Update rule.** Update your [work item](../TODO.md) at pickup, progress,
  stops, handoffs and closeout. When a slice completes, update its acceptance
  and gate evidence here in the same change. Link the detailed receipts.

## 2. Product and boundary

<a id="accountable-delegation"></a>
**Aboiteau is an operator-owned platform for accountable delegation.**
Build for the person responsible for the result. When the agent finishes,
can that person answer “Can I stand behind this work?” Start with individual
professionals and small teams doing verifiable engineering work. Serve
platform builders through the same public API. Qualify consequential uses
separately before extending the promise to them.

**Product promise to prove.** Intelligent work you can entrust, verify and own.

Start in Work or connect your existing harness through the API. Set a
goal, choose a provider and limit what the agent
can do and spend. The agent borrows a sandbox when needed. Your workspace
keeps the changes, decisions and evidence after that sandbox is gone.
Resume from another authorized tool, verify the result and take the work
to a host you control. [Test each claim separately](#objective-portability).

**Current foundation.** Aboiteau runs on Cloudflare. The replacement track
in §5.6 targets a standalone Linux host. A team installs it in its own account or
host, connects a provider, and starts general
work in a disposable or persistent workspace through a public API or connector.
Work can start from nothing and remain repository-free; repository integration
is optional. **OpenCode**, **Stow**, and **Vault** are core pieces. OpenCode
provides the coding harness, Stow owns the workspace, and Vault stores
credentials. Aboiteau owns admission, scheduling, accounting, recovery and
upgrades. **Slack** is the first connector. Aboiteau keeps work and pending
input available when a delegation
client closes. ChatGPT and other AI surfaces delegate through explicitly selected
context and an authenticated handle (§5.9). R2-9.7 adds owner-configured agent
runs on a schedule or when an authorized event matches a saved rule (§5.7.1).

**Six capabilities.** Apply these tests to one Objective, using the
[existing owners](#integrated-review-map) and [delivery order](#product-work-order).

| Capability | What the responsible person must be able to verify | Owners |
|---|---|---|
| Objectives | Reopen the same goal, constraints, success criteria, decisions and ceiling by ID. Compare revisions. | WP-01 |
| Authority | Identify who authorized which agent, actions, resources and limits. Revoke access and verify the next action is refused. | WP-04 |
| Execution | Trace the authorized revision to its turn, effects, holds and settlement. Stop and reconcile an uncertain attempt before retrying. | WP-01, WP-09 |
| Verification | Inspect independent evidence for each criterion on the exact result. Reject stale proof and show untested coverage. | WP-08 |
| Continuity | Resume after losing the initiating session or runtime. Demonstrate a real harness change without repeating an effect. | WP-01, WP-12 |
| Accountability | Have another authorized person reconstruct the result, costs, unknowns and decision to accept or refuse it. | WP-00, WP-08 |

**Five principles.** Test the boundaries as well as the successful path.

- **Intelligence is replaceable.** Exercise [provider and harness changes](#objective-portability)
  separately. Keep the original attribution.
- **Work is enduring.** Recover the same workspace, receipts and unresolved
  decisions after replacing compute. Preserve gaps in the record.
- **Authority is explicit.** Require fresh authorization when the reviewed
  revision, target, scope or grant changes. A prompt or saved plan grants nothing.
- **Trust is verifiable.** Withhold acceptance when required evidence is
  missing, even after a clean exit or a persuasive completion report.
- **Ownership stays with the customer.** Demonstrate customer control over
  keys, access, retention, export and independent restore.

**Complexity is optional.** A simple request needs no planning form.
Offer explicit review and authorization for a saved Objective. Exercise
both paths under the [one-agent tests](#single-agent-acceptance).

**Navigation to validate.** Product and UX should test whether a first-time
user can find what needs attention in Home, set and resume objectives in
Work, exercise judgment in Review and explain what happened and why in
Activity. Test whether they can inspect ongoing authorizations in Automations,
check scope in Connections and change boundaries, preferences and policies
in Settings. Keep Chat conversational and agents accessible. Verify keyboard
and narrow-screen use, including return by private link. Keep one decision
record across surfaces. These labels are proposals for usability testing.

**One agent is the complete default experience.** A user can set up and
use one agent without configuring a team, supervisor or branch client.
Keep coordination discoverable through a user-invoked action or documentation.
Only an explicit user request can enable it for the selected work. Never
prompt users to add agents, upsell coordination or delegate automatically.
A native job, a check or a change of client preserves the original agent
and session.

**User control across harnesses.** An existing coding harness should be able
to connect once, delegate independent branch work and reconnect after losing
its local state. Aboiteau keeps the order, decisions and workspace durable
across disposable execution environments. The user chooses who can spend,
read, write, stop, restore or publish, and can inspect each action in Work.
The same contract should work on Cloudflare and an operator-owned host.

**Team workflow.** Aboiteau acts from the tools the team already uses. Slack
carries the request, the result and any decision the thread participant can
make. GitHub carries the diff, revision-specific evidence and code review.
Connected AI clients use the same turn and return contract. Work remains
available for direct submissions, detailed state and operator recovery. Product
acceptance requires completing the routine Slack and GitHub flow in those tools.
[Delivery and acceptance](#actions-in-team-tools).

**Execution architecture.** Aboiteau owns the usage ledger,
settlement and reconciliation, portable encrypted workspace/state recovery and
connector delivery. Evaluate upstream primitives for reuse against those
operating requirements. Durable sessions, FIFO/steer, cancellation, replay and
Linux execution already exist in current Cloudflare building blocks.

The primary execution-equivalent baseline is **OpenCodeHarness + a Linux
sandbox**. A DO-only JavaScript workspace cannot stand in for a Linux build/test
environment. Pi/Think are alternative loops, Exo is an architectural peer, and
E2B/Daytona are alternative execution substrates. Compare each at its own layer;
do not count a platform primitive as an operated product or claim absence from
an entire platform because one example omits it. The
[source-backed comparison](evidence/cloudflare-harness-comparison-2026-11-14.md)
records the inspected source and limits. **R0-23 / C0** supplies the comparative
decision before broad platform expansion. The separately user-directed PORT
replacement track does not depend on winning C0; neither track closes the other's
runtime/security gates.

**Workspace workflow and optional GitHub publication (R2-9).** Start disposable
or net-new persistent general work without a repository. Named retention,
keep/discard controls and recovery are the current workspace increment; users
can retain work permanently without Git. If the caller later selects an
authorized repository and base branch, Aboiteau checks it out,
the agent creates a working branch, makes changes and runs checks, then an
explicitly authorized publication operation pushes that branch and returns a
draft pull-request URL. HTTP/reference-client and Slack callers use the same
operations. Readiness, review evidence and caller-requested revision acceptance
are refined in §5.7. GitHub credentials stay outside repository-controlled execution.
This is scheduled before G2 pilots; the storage, credential-boundary and public
API prerequisites still apply.

**Topology (retained).**

```
client ──POST /api/conversations/:key/messages──► Worker ──► Conversation DO
                                                               ├─ SQLite state + Lifecycle wake jobs
                                                               ├─ container :4001 control server (root)
                                                               ├─ native Stow Workspace (:9000 loopback S3)
                                                               ├─ OpenCode :4000 (UID 1001, cwd /workspace)
                                                               ├─ R2 CHECKPOINTS (split workspace/state)
                                                               └─ SSE subscribers (+ Slack delivery)
```

### Runtime direction — retain the current stack

**Current supported stack, retained until a qualified cutover.** OpenCode in Cloudflare Containers; native Stow working storage;
R2 workspace/state recovery; the pinned `agents` Lifecycle wake intents (currently
`agents@0.34.1` in the working-tree manifest); one active
turn plus a durable bounded FIFO; per-conversation Durable Objects; one global
Settings DO until strict tenancy replaces it.

Retain this supported path while R0-23 tests whether upstream components can
replace custom plumbing without weakening the accounting, recovery or caller
contracts. A measured reuse recommendation needs a separately scoped cutover,
retained-data inventory and backout; no speculative backend abstraction or
parallel production path is required to run a disposable comparison.

**Replacement direction (2026-11-15).** Own supervision and workspace; keep
execution runtimes replaceable. Aboiteau owns the durable controller, wake intents,
admission, accounting and recovery; Stow owns the workspace contract; Vault supplies
credential storage. The reference host uses private SQLite, an HTTP controller,
Caddy and systemd. Qualify light execution early for startup speed, with native
Linux available for compatibility. Rivet/agentOS can inform or implement a runtime
adapter, but never own our supervisory core. §5.6 owns sequencing and cutover.
Cloudflare remains the production host until those checks pass and a supported
option afterward. No dual-writer migration or general multi-cloud framework. This
user-directed track supersedes the blanket C0 prerequisite only for PORT work.
The Computer/WASM experiments and broad platform expansion retain their gates.

**First pilot topology.** One team per Cloudflare account, or per standalone host
after PORT-G qualification. The tenant→agent
identity model and the G1 isolation requirements are preserved, but managed
shared hosting, billing and commercial signup are later work. Installing Slack is
never required to deploy or use the public execution API.

**Hard-cut policy (2026-11-12, retained).** Pre-customer hard cuts are allowed.
Implement one supported storage/runtime/API path and update bundled callers
together. Legacy copy jobs, dual writers, dual-run deployments and compatibility
adapters require a named retained-data or caller requirement. Name operator data
to retain or intentionally reset before a cutover. Current-format recovery,
isolation and truthful accounting remain required.

### Message delivery model

A message has one of three explicitly chosen delivery modes. The harness remains
the admission and accounting authority; OpenCode's inbox is used only to steer the
active execution.

| Mode | Default? | Semantics |
|---|---|---|
| `queue` | **yes** | Append to a durable FIFO; each entry becomes its own turn after the active turn settles. No budget hold while queued. |
| `steer` | no | Deliver into the **active** OpenCode execution (`session.prompt({delivery:"steer"})`). Same turn and hold; no new turn. Valid only while the turn is `running`. |
| `interrupt` | no | Interrupt the active execution, settle that turn normally, then run the follow-up as the next turn. Never releases the interrupted hold on acknowledgement. |

Rules:

- The queue is durable across restarts, ordered FIFO and bounded (default 10,
  configurable). A full queue returns a typed refusal and leaves existing entries
  intact; entries are never silently dropped.
- A queued entry gets an ID and a visible position. A duplicate idempotency key
  returns the same entry.
- Steering never creates a turn, hold or checkpoint; it is attributed to the
  active turn and cannot bypass settlement.
- If no turn is running, `steer` returns `no_active_turn` (Slack replies with
  guidance); it does not silently become a new turn.
- `interrupt` is explicit, never inferred. The interrupted turn keeps its hold
  until normal settlement; the follow-up is fenced behind that settlement. An
  ambiguous interrupt does not duplicate the follow-up or resend the prompt.
- HTTP: `delivery` on submit; turn-scoped cancellation can carry a follow-up.
  Existing queue entries are preserved by default; `replaceQueue` is explicit.
- Slack: normal messages queue; `!steer <text>` steers; `!stop` interrupts and
  clears the queue; `!stop <text>` interrupts and replaces the queue with the
  follow-up. `!status` shows queue depth and the head.
- Always pass OpenCode's `delivery` explicitly. Its default is `steer`; relying
  on it would silently inject work into a running turn.

### Naming

Product copy uses **Aboiteau**. Code identifiers stay `cf-opencode` until the
single R1-10/R1-11 cutover. No new `cf-opencode` string in user-facing copy. The
rename moves the Worker name, package, repo, URL, Slack app URLs and secrets
together; there is no dual run.

## 3. Standing invariants

These constrain every slice. Breaking one is a regression even if its own tests pass.

| # | Invariant |
|---|---|
| I1 | **One owned budget hold per active conversation.** Queued work holds nothing. A hold carries conversation + reservation ID + Settings originating date; release compares all three. |
| I2 | **Dispatch may have happened is recorded before the prompt.** An ambiguous outcome retains the hold; no automatic prompt resend; a confirmed stop does not zero prior spend. |
| I3 | **Unknown cost is `null`, never zero.** A permanent, visible marker survives restarts, day change, pruning and reset. No TTL reopens a closed unknown. |
| I4 | **Terminal usage is acknowledged before release.** `settleTurn` is never called while the usage queue is held. Actual, reserved and admitted amounts are reported separately; the $0.10 estimate is not a provider cap and accounting is not billing-grade. |
| I5 | **One active turn plus a durable, bounded FIFO queue.** The Lifecycle queue (standalone: transactional jobs table) holds internal wake intents. User-configured automations create ordinary turn requests through the same admission path (§5.7.1). Messages default to `queue`; `steer` belongs to the active turn; `interrupt` is explicit and settles before the follow-up. `singleflight` is not a side-effect lock. |
| I6 | **Recovery restores files and history, not process memory.** A checkpoint proves persisted bytes; it never implies resumed processes, replayed external effects or zero spend. |
| I7 | **Idempotency is bounded, not exactly-once.** 200 claims plus a 24 h tombstone are dedupe bookkeeping. A public turn record is bounded status, not a permanent receipt or a provider-success guarantee. |
| I8 | **Isolation claims require OS/network proof.** Permission-pattern strings are UX guardrails. No G1 or multi-tenant claim from glob rules, a single-tenant deployment or a local mock. |
| I9 | **One workspace authority.** No dual writable workspaces, no stow/Computer dual writers, no snapshot-as-primary-recovery. |
| I10 | **Connector parity does not duplicate the engine.** Slack and HTTP render the same admission, questions, permissions, cancellation and accounting outcomes. |
| I11 | **Slack image slice stays bounded.** One PNG/JPEG ≤5 MiB, DMs and engaged threads, immediate admission only, capability checked before reservation, never auto-switch the model. |
| I12 | **Operator reconciliation is separate and privileged.** Not available through Slack or ordinary connectors; evidence-digested, quiescence-proven and permanently recorded. |
| I13 | **Delegation is a scoped, explicit handoff, not shared authority.** Caller-provided context, source references and permissions are authenticated and provenance-tagged; never infer full chat access, mirror secrets into agent files, create an enduring client-local worktree, or allow cross-client answers without the run owner's authorization. Remote execution, notifications and publication have separate consent boundaries. |
| I14 | **Hybrid execution has one supervisor, OpenCode session and workspace authority.** Reuse the OpenCode harness for the agent loop and CodeMode for suitable tool composition outside the task VM. Stow outlives disposable native execution. Native work is a capability-scoped job with fenced workspace access, not another independently prompting agent or a second writable workspace. Escalation preserves turn/grant/usage ownership and never widens authority because a tool is unavailable. |

## 4. Evidence and gate status

The November 14–15 platform receipts below describe their tested revisions.
For November 23 workspace and Review qualification, see §5.7 and the
[code assessment at `14a4229`](evidence/code-assessment-2026-11-23.md).

### 4.1 What is verified

- **December 19 findings reconciliation (`origin/main` `dcaaa978`).** Rechecked
  the [December 12 local evaluation](evidence/code-assessment-2026-12-19.md)
  against that revision, docs and open issues. R1-6 per-tenant API keys replace
  the old shared bearer/MCP token (E30–E32 were resolved on December 20;
  see the linked fixes below). Local checks at `167dc34` passed
  1,429 + 50 runtime and 1,171 Worker tests; typecheck, config, quality gates,
  lint (0 errors, 903 baselined warnings), UI build and client-bundle checks
  passed. Live containers, browser flows, connectors and model tasks were not
  rerun.

- **December 10 local assessment (`169af5c`).** The full rerun passed 1,091
  root and qualification tests and 47 OpenCode runtime tests. Workers passed
  826 of 827 with four workers. The Slack workspace-access continuation test
  failed in both full Workers runs and passed in isolation. The signed
  Slack-to-draft, exact-revision checks, reply replay and turn cancellation
  fixtures passed. Live task effectiveness and cost remain unmeasured.
  [Commands, scope and results](evidence/code-assessment-2026-12-10.md#measured-results).

- **December 3 working-tree assessment (based on `b843e4a`).** Independent local
  checks passed 987 Bun core/tooling/qualification tests, 37 OpenCode runtime
  tests and 777 Worker/DO tests. Seven additional Stow writer-release fixtures
  passed. Typecheck, config parity, UI build, client bundle scan, quality
  ratchets and offline provider-egress preflight passed. A four-worker run had
  one Slack lost-ack assertion failure and two teardown errors. The affected
  files passed in isolation and the full suite passed with two workers.
  These checks ran individually, and the Dockerfile's packaged file set failed
  control-server startup (E22). The follow-up fixes passed the combined local
  gate, the native arm64 restore-to-check run, and the native amd64 size,
  smoke and composite restore-to-check gates on `d47364ef`. Staged and hosted
  qualification remain open. [Native qualification result](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result).

- **December 2 combined gate (reconciled candidate `ec47550`).** The
  combined `bun run ci:local` passed 952 core and tooling tests, 18 OpenCode
  runtime tests and 767 Worker tests. The lint and strict-type checks found no
  new debt, and the file-size check found no growth. This closes E21 for the
  tested source. Native amd64 image smoke, staged upgrade and rollback remain
  on R0-1.
  [Combined local gate](evidence/hybrid-local-gate-2026-12-02.json).

- **December 1 local baseline** (2026-12-01, working tree based on `28edaf3`,
  including existing tracked and untracked changes): 820 core/tooling tests,
  16 OpenCode runtime tests and 695 Worker/DO tests passed. Typecheck, config,
  UI build and client-bundle checks passed. Ordinary lint reported zero errors
  and 994 warnings, but **`check:quality` failed at the lint ratchet** (E21).
  The remaining strict-type, duplication and file-size ratchets passed when
  run separately; telemetry is advisory. Policy-level probes reproduced the
  workspace `.env` shell-reader gap (E19); rendered approval components omitted
  server-provided scoped choices (E20). No native image, live model task or
  hosted workflow was run in this assessment. This does not supersede earlier
  artifact-specific native/hosted receipts or close a release gate.
  [Assessment and reconciliation receipt](evidence/code-assessment-2026-12-01.md).

- **Previous local baseline** (2026-11-24, `28edaf3`): 800 Bun tests and 675
  Worker/DO tests passed, along with typecheck, config, UI, quality and offline
  provider bundle checks. Local fault probes reproduced E17 and E18. Work
  reply streaming and settlement visibility are implemented. The checkout's
  later tracked upstream commit `6256029` repins the image for this source.
  Hosted qualification follows each scenario in §5.3.
  [Assessment receipt](evidence/code-assessment-2026-11-24.md).

- **Runtime plugin activation** (2026-11-24): bundled plugins are configured at
  their `server.ts` files. A local image reproduction returned an empty provider
  catalogue with directory paths (0 models, 0 integrations) and a full one with
  file paths (10 models, 334 integrations). The repinned deployment answered
  with 578 models, and a fresh conversation completed a turn. The same defect
  had kept the harness-feedback tool absent. [Receipt](evidence/runtime-plugin-paths-2026-11-24.md).

- **Turn retries** (2026-11-24): a retryable runtime or provider failure resumes
  the same turn in the same session, with the failed step fenced, three bounded
  attempts (5, 15 and 45 seconds), and the usage hold retained. Credential,
  balance, model-selection, content-policy and malformed-request failures stay
  terminal, as does an unrecognised message. A requested stop never retries.
  [Policy](../src/conversation/failure-policy.ts) ·
  [Regression](../test/turn-retry.test.ts).

- **Current checkout reconciliation** (working tree based on `14a4229`): CLI
  file input and per-turn model selection passed the isolated Worker check.
  The queued turn kept its selected model through a controller restart and a
  default-model change. The local Codex plugin is in private use, and the
  hosted daily-run fixture verified reading a retained turn from a fresh Codex
  session. The CivicSignal queue repair and source-checkpoint recovery have
  local regression coverage. [CLI receipt](evidence/cli-work-submission-live-2026-11-23.md) ·
  [Codex receipt](evidence/workspace-daily-run-codex-live-2026-11-23.md) ·
  [Recovery tests](../test/checkpoint-manager.test.ts).

- Comparative primary-source research is complete. A four-cell live smoke
  passed, and the full matched task/fault matrix and operating-cost comparison
  remain open. OpenCodeHarness and Pi/Think already supply substantial durable
  harness machinery; a Linux sandbox can supply native tools. The small Linux
  OpenCode runner has a narrower continuing-work/recovery workflow, but its
  credential-injection placement and Exo's are implemented outside the sandbox.
  Aboiteau has not established a task-quality, security, speed or cost lead.
  Source spot-checks at `d428cf5` include the completed permission retry and
  FIFO/steer/interrupt work; the earlier assessment is a historical snapshot.
  [Comparison evidence](evidence/cloudflare-harness-comparison-2026-11-14.md) ·
  [Four-cell smoke](evidence/r0-23-smoke-2026-11-15.md).

- R0-21 permission-notification recovery is implemented locally: durable
  acknowledgement/backoff, batch isolation, restart retry and resolved/stale
  cleanup. Five new fault tests and the full 356-test Worker/DO gate pass;
  [receipt](evidence/r0-21-permission-delivery-2026-11-14.md). The integrated
  repair is now covered by the native CI receipt in §5.4; deployed Slack
  verification remains owed.

- Follow-up code assessment: **412 Bun + 5 runtime + 351 Worker/DO tests passed**;
  typecheck/config/UI checks passed. Three disposable local diagnostics confirmed
  approval-notification loss, observation-only timeout behavior and admitted-turn
  budget overshoot (E7–E9 below). These are simulated control-path results, not
  provider-task or native-runtime qualification. The assessment did not rerun
  container smoke because its local Docker daemon was unavailable; the recorded
  native CI passes below remain separate evidence. See the
  [assessment receipt and reproduction details](evidence/code-assessment-2026-11-14.md).

- The corrected R0-15 candidate (`metadata-refusal.2`) passed **17/17 fixed live
  Cloudflare/R2 outcomes: 14 preserved, 3 safely refused, zero failures**.
  Unsupported metadata writes now return 501 before mutation. Final source
  `fa5411b` passed native CI (412 Bun + 5 runtime + all 351 Worker/DO tests and
  native container smoke). [Remediation and receipts](evidence/storage-metadata-remediation-2026-11-14.md).
  The [retained-data runbook](runbooks/storage-cutover.md) resets no operator data.
  Live account-seed rehearsal and production cutover remain open; no product or
  security gate closes from this fixed synthetic qualification.

- The initial unpatched R0-15 probe ran on the frozen Stow 0.4.0 image and
  requested custom shape in live Cloudflare/R2: **14 preserved, 2 registry
  refusals before mutation, 1 metadata failure**. Encrypted split archives,
  cold image start, exact keys, multipart completion, Git, imported session
  history and the fixed active-writer recovery point passed. Accepted metadata
  PUT loses Cache-Control, Content-Disposition and Content-Encoding at the HEAD
  surface before capture. [Live receipt](evidence/storage-matrix-live-2026-11-14.json)
  and [interpretation](evidence/storage-matrix-2026-11-14.md). The test Worker,
  container application and bucket were removed. This is a failed qualification;
  R0-15 and product gates remain open.

- R0-15 harness preparation on base `dca482d`: shared 0.4.0 artifact pins,
  explicit custom profile, stale-receipt refusal, six safety contracts and an
  offline Wrangler dry run pass. The regular gate passes 407 Bun tests,
  5 runtime tests, 351 Worker/DO tests and typecheck/config/UI/diff checks.
  [Receipt](evidence/storage-harness-preparation-2026-11-14.json). Resource
  allocations remain unmeasured; remote image availability and live recovery
  qualification remain open.

- W0 published as `7626726` on base `39a42d5`: R0-17/R0-18 implemented and locally
  verified; 401 Bun tests + 5 runtime tests + 351 Worker/DO tests pass, with
  typecheck/config/UI/diff checks passing. R0-19 recovered synthetic credentials
  through both allowlisted paths in the current 0.4.0 local image. See the
  [W0 receipt](evidence/w0-correctness-2026-11-14.md) for commands, source/artifact
  hashes and limitations, including one intermittent recovery-test failure between
  passing full runs. This is **KNOWN_OPEN_G1** evidence. Native CI
  [run `43633250236`](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/43633250236)
  passed both `check` and `container-smoke` for this commit; the recovered
  intermittent test passed on native CI too. [Structured receipt](evidence/w0-native-ci-2026-11-14.json).
  No production deployment or product-gate closure is claimed.

- Local gate at HEAD `3d71de1`: `bun run typecheck` (five tsconfig projects plus
  `runtime/opencode`), `bun run check:config`, `bun run build:ui`, `bun test tests`
  (400 pass / 0 fail, 54 files), `bun run --cwd runtime/opencode test` (5 pass),
  `bunx vitest run` (345 pass / 0 fail, 57 files). Counts drift; they are
  regression evidence, not quality evidence.
- Container control plane: local amd64 smoke at HEAD passed health, token gate,
  config denial injection, concurrent `/start`, OpenCode/Stow startup, pinned Stow
  0.4.0 digest, S3/file round-trip, proxy, workspace/state checkpoint and restore,
  symlink refusal, missing-registry fail-closed, account-seed isolation and
  preexisting-workspace refusal. It exited 1 only when the host lifecycle-race
  observer hit `spawnSync docker ETIMEDOUT` under arm64 emulation (environment,
  not an assertion).
- Historical base native CI pass: [run `43627788591`](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/43627788591)
  at `39a42d5` passed `check` and `container-smoke`, including lifecycle
  serialization and fresh-container split restore. [Run `43626528341`](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/43626528341)
  also passed at `3d71de1`; both receipts were previously missing from this plan.
  [Structured base receipt](evidence/native-ci-base-2026-11-14.json).
  SL-B originally closed at `7f33cd6` (run `43614603372`). W0 `7626726` is now
  separately smoke-qualified by run `43633250236` above. Later documentation-only
  follow-ups remain local; native qualification belongs to the tested commit.
- Lifecycle scheduler, sealed recovery, idle close, split checkpoints, reservation
  accounting, operator reconciliation, Slack commands/questions/images/replay and
  the onboarding wizard have local or recorded live evidence in their evidence
  files (§8). None of that closes G0/G1/G1-C/G2.

### 4.2 Assessment findings and dispositions

Code-first evaluations on 2026-11-14, 2026-11-23, 2026-11-24, 2026-12-01,
2026-12-03 and 2026-12-10 found these. Product documentation was
excluded from the assessments; the follow-up encountered a manifest description
but did not use it for judgment. The findings and their dispositions live here;
supporting receipts do not schedule separate work.

| ID | Finding | Evidence | Disposition |
|---|---|---|---|
| E1 | **The credential boundary is not enforced by the OS.** The agent UID owns `$HOME`/`XDG_*` at `/var/lib/aboiteau/state` (`entrypoint.sh:20-42`), and the allowlist grants `find *`. With OpenCode's own anchored matcher, `find / -name opencode.json -exec cat {} \;` evaluates **allow**, while a literal `cat /var/lib/.../opencode.json` evaluates **deny**. Repo-controlled code run via allowed `bun test` can read the same files. | `src/permissions.ts:71-115`; `@opencode/core/dist/util/wildcard.js`; `.../chunks/location-nw8h2gm9.js:100`; `Dockerfile:70-74`; `docs/design/r1-agent-boundary.md` §3.2–3.4 already records the residual | **R0-19 recorded** the [current-image synthetic exposure](evidence/r0-19-2026-11-14.json); **R1-7a/R1-7** own the fix. No G1 claim until the real-container proof passes. |
| E2 | **A Slack failure while announcing a question aborts the turn before settlement.** `pumpOnce` awaits `pollQuestions` before `finishTurn`; the Slack client throws on `ok:false`. Reproduced in a disposable DO test: `pumpOnce` rejected with `missing_scope`, phase stayed `running`, no `settled` event. Permanent Slack errors wedge the conversation with a retained hold. | `src/conversation/turn-execution.ts:241-246,387-416`; `src/conversation/slack-adapter.ts:331-345` | **R0-17 DONE locally**; [passing fault regressions and gate](evidence/w0-correctness-2026-11-14.md). Deployment still owed. |
| E3 | **Historical HTTP parity gaps.** The November 14 checkout lacked turn-scoped cancellation and a question/form route. | [Current turn routes](../src/worker-routes.ts) · [Questions and answers](../test/questions.test.ts) · [Work reply stream](#live-work-updates) | **R1-4b/R1-4c implemented these routes.** Hosted parity remains open under G1-C. Work streams reply snapshots. |
| E4 | **Strict tenancy was initially dormant.** Production now has D1, three migrations and two verified channel bindings. | [December 12 checks](evidence/production-readiness-2026-12-12.md) | **R1-5.** Local regressions cover missing D1, stale Slack team ownership and simultaneous provisioning. Verify these changes on the candidate deployment and complete the R1-9 matrix. |
| E5 | **Dispatched-turn timeout escapes alerting; stale settlement state can persist.** The dispatched timeout path does not count/log `turn.timedout` although it is an alert counter; paused settlement re-polls indefinitely; `settlementError` is cleared only in the reservation branch. | `src/conversation.ts:1041-1046`; `src/alerts.ts:20-26`; `turn-execution.ts:257-272,321-331` | **R0-18 DONE locally**; [timeout/paused/success-path regressions](evidence/w0-correctness-2026-11-14.md). Deployment still owed. |
| E6 | **The local container smoke's observer timeout is an environment limit.** Native CI has passed the same gate. | §4.1; sandbox evidence note 2026-11-14 | No product ticket. Record the environment in evidence; do not claim a local full pass. |
| E7 | **A failed permission notification can suppress later retries.** `pollPermissions` records every fresh request before delivery, then filters recorded IDs on subsequent polls. With two pending permissions and a transient first-send failure, service recreation plus another poll produced one attempt, zero successful deliveries and both IDs still pending. | `src/conversation/turn-execution.ts:387-400`; `src/conversation.ts:976-980`; [local diagnostic](evidence/code-assessment-2026-11-14.md#approval-delivery) | **R0-21 DONE locally, rollout owed** — [five new fault regressions and the full local gate pass](evidence/r0-21-permission-delivery-2026-11-14.md); ownership, durable delivery acknowledgement/backoff and failure isolation are separate. Bounded deployed Slack verification remains owed. This is distinct from R0-17 question cards. |
| E8 | **The 15-minute timeout observes overdue work; it does not interrupt it.** A dispatched overdue turn recorded the timeout, retained its hold, read context and rescheduled with zero interrupt calls. | `src/lifecycle.ts:9`; `src/conversation.ts:1041-1065`; [local diagnostic](evidence/code-assessment-2026-11-14.md#timeout-behavior) | **R0-22 DONE locally; deployed verification owed** — user chose observe-and-alert with manual stop; status exposes observation, requested stop, unknown runtime stop and settlement. R0-18 remains complete for observability; it never established a runtime stop guarantee. |
| E9 | **The daily budget is an admission gate, not an active-turn spending ceiling.** The fixed $0.10 hold admitted a synthetic turn under a $0.10 budget; reporting $5 usage succeeded and only the following admission was refused. | `src/conversation/budget-reservations.ts:74-81`; `src/settings-do.ts:431-446`; [local diagnostic](evidence/code-assessment-2026-11-14.md#budget-exposure) | **R0-3 acceptance expanded** — preserve I4, regression-test the boundary and measure admitted-turn/concurrent exposure. Do not introduce a hard-cap claim or a new billing engine from this probe. |
| E10 | **Generic durable harness features substantially overlap with upstream.** OpenCodeHarness supplies durable operations, queue/steer, abort, permissions and replay; Pi/Think provide alternative loops, and Linux tools can live in a separate sandbox. | [Inspected APIs/source and limits](evidence/cloudflare-harness-comparison-2026-11-14.md#opencodeharness-close-overlap-in-the-control-plane) | **R0-23 / C0 OPEN** — compare against OpenCodeHarness + equivalent Linux tools; identify which custom plumbing earns its maintenance burden and which can be reused upstream. R0-20/R0-21 completion remains recorded; overlap does not reopen those repairs. |
| E11 | **Comparable credential-placement implementations already exist.** Cloudflare's Linux runner and Exo inject selected credentials outside repository-controlled execution; Aboiteau's E1 boundary remains open. | [Runner/source scope](evidence/cloudflare-harness-comparison-2026-11-14.md#the-current-linux-opencode-runner-is-the-most-direct-small-example); [Exo](evidence/cloudflare-harness-comparison-2026-11-14.md#exo-an-architectural-peer) | **R1-7a/R1-7 acceptance sharpened** — evaluate these patterns first, then prove scoped provider/Git access and fail-closed egress in the actual runtime. Example code is not universal secret safety or per-repository authorization. |
| E12 | **Comparative outcomes are unknown; persistence guarantees differ.** Aboiteau restores files/history, while some E2B/Daytona modes preserve memory. Exo is a close orchestration peer; substrate features and narrower examples are not equivalent finished products. | [Peer/substrate boundaries and proposed measurements](evidence/cloudflare-harness-comparison-2026-11-14.md#other-close-and-adjacent-comparables) | **R0-23 extends R0-2/R0-3**, using one task/fault inventory and results record. Report non-equivalences and all failed/unsupported attempts; no superiority claim from feature count, docs or test counts. |
| E13 | **Slack advertised `!publish` without a working route.** Command dispatch and the adapter omitted the existing publication operation. | [Slack command probe](evidence/code-assessment-2026-11-23.md#reproductions) · [Signed regression](../test/slack-publish.test.ts) | **Wiring verified locally.** Signed Slack invokes the authorized operation with a stable request ID. R2-9 hosted verification remains open. |
| E14 | **Publication followed the current branch head.** A new request required a warm workspace and could fail after pushing without recording a receipt. Work exposed Review and patch export. | [Publication probes](evidence/code-assessment-2026-11-23.md#reproductions) · [Reviewed publication](../src/conversation/workspace-publish.ts) | **Implemented locally.** HTTP, Work and Slack use the same revision-bound operation. Cold restore, partial-effect recovery and hosted verification are tracked in the [repository handoff](#reviewed-repository-handoff). |
| E15 | **Slack acknowledged before accepting work.** A signed event received 200 while dispatch returned 503, with no retry recorded. | [Slack ingress probe](evidence/code-assessment-2026-11-23.md#reproductions) · [Durable intake regressions](../test/slack-intake.test.ts) | **Intake verified locally.** Eligible events have a durable receipt and scheduled dispatch before acknowledgement. G0 hosted verification remains open. |
| E16 | **The image exceeded the default smoke cap locally.** The Linux amd64 image measured 605,075,643 bytes under Docker emulation. Smoke passed with the diagnostic cap. | [Build and smoke receipt](evidence/code-assessment-2026-11-23.md#local-checks) · [Native candidate run](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/45496297223/job/138807598078) | **Verified on native amd64.** The E14 candidate passed full smoke. Docker reported 193,737,722 bytes against the default 600,000,000-byte cap. |
| E17 | **An oversized Slack reply blocked settlement.** At 98,305 bytes the outbox refused terminal text before the reservation could clear. The 98,304-byte control settled. | [Worker probe](evidence/code-assessment-2026-11-24.md#reproductions) | **G0 / R1-4b.** Production Slack verified ordered Markdown segments, an above-limit Work notice, complete retained replies and queue advancement. Worker regressions cover refusal at outbox capacity. [Rollout and verification](#slack-delivery-settlement). |
| E18 | **Work lost the pending submit key on reload.** A retry in the same panel reused the key. Reloading after a lost acknowledgement could create a second turn. | [Browser probe](evidence/code-assessment-2026-11-24.md#reproductions) | **G1-C / R1-4a/c verified on isolated staging.** Work restored the pending identity and recovered the same settled turn after a controller restart. [Hosted receipt](#work-submit-recovery). |
| E19 | **Workspace secret-file protection differs by tool.** The installed OpenCode shell parser/evaluator allows the default `cat`, `head` and `rg` probes targeting workspace `.env` files, while the direct `read` action denies the same file. No credential file was read. | [December 1 policy probe](evidence/code-assessment-2026-12-01.md#gaps-conflicts-or-redundancies-to-fix) · [Rule construction](../src/permissions.ts) · [Defaults](../src/settings.ts) | Guardrail repaired locally (#204 + #234 quote-split floor); installed-evaluator regressions pass. Indirection/traversal vectors remain R1-7 native-matrix evidence; `find *` retention is a recorded user decision (2026-12-07). The [December 14 matrix](evidence/r1-7-traversal-matrix-2026-12-14.md) added `find -delete`, `find -exec` and `rg --pre`; the default policy now denies that exec/write flag class (`EXEC_FLAG_DENIES`) with installed-evaluator regressions. Flag patterns are UX guardrails, not isolation, and do not close E1/E19. G1 stays OPEN. |
| E20 | **Work renders fixed permission choices instead of the advertised options.** Both rendered fixtures omit `allow_repository_inspection` / `use_repository_tools`; the inspection card offers `always` even when it is not advertised. | [December 1 rendering probe](evidence/code-assessment-2026-12-01.md#gaps-conflicts-or-redundancies-to-fix) · [Projection](../src/questions.ts) · [Card](../web/workspace/question-card.tsx) | Work rendering implemented locally (#203 exact advertised choices; #234 server fence refuses generic persistent approval for inspection requests; browser-local fixture verifies exact choices, reconnect survival, stale surfacing; Slack scoped-choice parity implemented locally (#253)). Hosted full-stack conformance remains; G1-C stays OPEN. |
| E21 | **The December 1 candidate passed ordinary lint and failed the required quality gate.** The failures included accounting-policy and usage parsing complexity, a test type escape and stale allowances. | [December 1 checks](evidence/code-assessment-2026-12-01.md#what-the-plan-already-covers-well) · [December 2 local gate](evidence/hybrid-local-gate-2026-12-02.json) | **Closed locally on the recorded December 2 candidate.** The full gate passed with tighter allowances. R0-1 still owns native image and staging qualification. |
| E22 | **The assessed image omitted a control-server dependency.** The Dockerfile now packages `workspace-composite.ts`, and control tests start from its `/app` file list. | [Packaged file probe](evidence/code-assessment-2026-12-03.md#e22--image-startup) · [Native result](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result) | **Verified on native amd64 for `d47364ef`.** Packaged startup and full control-plane smoke passed. R0-1 staged upgrade and rollback remain open. |
| E23 | **Cold startup could mark an incomplete workspace ready.** Required source reconciliation now gates readiness and Work reports unavailable or conflicting recovery. | [Cold readiness probe](evidence/code-assessment-2026-12-03.md#e23--cold-restore-readiness) · [Native result](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result) | **Verified in Workers fixtures and on native amd64 for `d47364ef`.** Restoring both archives and retrying a real source conflict passed. The hosted recovery rehearsal and cutover remain open. |
| E24 | **A tracked relative symlink blocked exact-commit workspace checks.** The committed-only export and offline checker now preserve relative links to tracked regular files. | [Git snapshot probe](evidence/code-assessment-2026-12-03.md#e24--exact-commit-check-export) · [Native result](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result) | **Verified on native amd64 for `d47364ef` with Docker API 1.51.** The restored commit passed under the offline checker with matched freshness before and after. Targeted default-negotiation evidence at API 1.52 completed 2026-12-08 (PR #233, `8f25f61`); amd64 remains the private Actions job. |
| E25 | **Fresh Review and check selection depend on a warm workspace.** When a bound workspace is cold, Review loses live head verification and a fresh check returns 409 before writing an intent. | [Cold Review finding](evidence/code-assessment-2026-12-10.md#e25--review-after-idle-close) | **R2-9 / repository handoff.** [#345](../test/workspace-checks.test.ts) covers passive reads and explicit restore locally. Qualify a fresh check and reviewed handoff after hosted idle close. [Issue #630](https://github.com/chester-hill-solutions/cf-opencode/issues/630) added the local browser Work check request; hosted idle-close qualification remains open. |
| E26 | **Work submission retries after key rollover.** The original finding reproduced duplicate admission after 200 newer keys. | [Admission probe](evidence/code-assessment-2026-12-10.md#e26--request-key-eviction-inside-the-retry-window) | **R1-4a/c / G1-C.** [#447](../test/message-replay.test.ts) covers retained turns. [Receipt tests](../test/turn-receipts.test.ts) cover history pruning, restart and the seven-day boundary locally. Verify the same boundary through the deployed public caller. New work requires a separate choice. |
| E27 | **Slack credential continuation after restart is intermittent in the local fixture.** Both full Workers runs accepted verification and missed the continuation assertion. The isolated run passed. | [Restart test and limits](evidence/code-assessment-2026-12-10.md#e27--slack-workspace-access-continuation-after-restart) | **Now 1 / R1-4b/c, R2-9.8.** [#346](../test/workspace-access.test.ts) covers the durable wake and stop race locally. Retain the one-continuation regression and re-establish deployed restart evidence. |
| E28 | **Metadata-only GitHub connection cannot authorize workspace code operations.** Settings provides an agent-scoped GitHub App/fine-grained token connection for repository metadata, stored as `connection.github`; workspace sync, publication, GitHub Actions and review automation still read `github.token` from the agent vault, and no browser route writes that credential. Legacy onboarding writes the global Settings DO. | [GitHub connection](github-app.md) · [Component audit](design/component-audit.md#github-setup-requires-separate-metadata-and-code-access) · [Issue #629](https://github.com/chester-hill-solutions/cf-opencode/issues/629) | **#629 / R2-9.** Add explicit agent-scoped code/publish connect, replace, disconnect and verification without conflating it with metadata-only inspection. Keep the global fallback closed and test two-agent isolation, revocation and private repo-to-draft-PR. |
| E29 | **Browser Work cannot request retained checks.** Review displays retained checks, but the browser boundary has no check-request route and the UI has no request action; Slack `!check`, the operator API and embedded native grants are the only request paths. | [Browser boundary](../src/browser-work-scope.ts) · [Review action](../web/workspace/work-request-check.tsx) · [Worker tests](../test/workspace-check-browser.test.ts) · [Browser smoke](../scripts/smoke-work-check.ts) · [Issue #630](https://github.com/chester-hill-solutions/cf-opencode/issues/630) | **#630 implemented locally / R2-9.** Browser Review requests an exact committed check through the session/CSRF/permission boundary with server-pinned collector settings, idempotent retry, distinct cold/busy/stale/unavailable refusals and queued-to-receipt progress. Hosted idle-close qualification remains tracked by E25. |
| E30 | At `dcaaa978`: **Hosted Worker rate limits key only by client IP.** All scopes use `${scope}:${clientKey(request)}` with `cf-connecting-ip`, then `x-real-ip`, then the first `x-forwarded-for` value; users behind one NAT share a bucket, there is no per-credential limit, and forwarded headers are trusted when `cf-connecting-ip` is absent. | [December 19 reconciliation](evidence/code-assessment-2026-12-19.md#new-findings-and-dispositions) · [rate-limit.ts](../src/rate-limit.ts) · [tests](../tests/rate-limit.test.ts) · [Issue #839](https://github.com/chester-hill-solutions/cf-opencode/issues/839) | **[#839](https://github.com/chester-hill-solutions/cf-opencode/issues/839) closed.** Resolved by [#902](https://github.com/chester-hill-solutions/cf-opencode/pull/902): authenticated principals have separate buckets; pre-auth uses the platform address or the shared unknown bucket. |
| E31 | At `dcaaa978`: **SSE frame parser misses CRLF and multi-line data.** `createSseParser` splits only on `\n\n`, overwrites repeated `data:` fields and never flushes a trailing frame; session observation uses it and polling bounds the impact to delayed or missed stream reactions. | [December 19 reconciliation](evidence/code-assessment-2026-12-19.md#new-findings-and-dispositions) · [sse.ts](../src/sse.ts) · [Issue #840](https://github.com/chester-hill-solutions/cf-opencode/issues/840) | **[#840](https://github.com/chester-hill-solutions/cf-opencode/issues/840) closed.** Resolved by [#885](https://github.com/chester-hill-solutions/cf-opencode/pull/885) and [#901](https://github.com/chester-hill-solutions/cf-opencode/pull/901): CRLF and repeated data fields are supported. Finite streams can flush a trailing frame explicitly. |
| E32 | At `dcaaa978`: **HTTP-date `Retry-After` falls back to one second.** `retryAfterSeconds` parses numeric seconds only; Slack and GitHub feedback retries use it. `tests/backoff.test.ts` asserts the fallback, so it may be intentional. | [December 19 reconciliation](evidence/code-assessment-2026-12-19.md#new-findings-and-dispositions) · [backoff.ts](../src/backoff.ts) · [Issue #840](https://github.com/chester-hill-solutions/cf-opencode/issues/840) | **[#840](https://github.com/chester-hill-solutions/cf-opencode/issues/840) closed.** Resolved by [#885](https://github.com/chester-hill-solutions/cf-opencode/pull/885): HTTP dates and numeric delays share the retry cap and invalid-input fallback. |

**November 28 dependency rehearsal — receipt not yet linked.** The existing
working-tree note records a private native Linux amd64 frozen production install
on Bun 1.4.5, Stow 0.4.4 npm binary startup and six OpenCode 2.4.2 durable events
replayed after restart. Attach the exact source/artifact and command receipt
before crediting this as qualification evidence. The note says the rehearsal
host has no OCI engine and blocks user namespaces. The December 3 native
amd64 run supplies the default 600,000,000-byte gate and full container smoke
for `d47364ef`. [Native result](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result).

<a id="current-gate-ledger"></a>
### 4.3 Current gate ledger

[December 12 readiness review](evidence/production-readiness-2026-12-12.md).
The serving Worker passed its existing health checks. The local candidate adds
D1 readiness, checks Slack team ownership, and verifies transferred replies
before claiming them. [Agent provider setup](evidence/production-readiness-2026-12-12.md#agent-provider-settings)
has local authentication and recovery coverage. Repository-controlled code
can access runtime credentials. G0, G1 and G1-C remain open.

| Gate | Question | Status | Remaining evidence | Owner |
|---|---|---|---|---|
| **G0** | Do representative coding tasks complete and survive defined failures with correct admission/accounting and measured cost per accepted task? | **OPEN** | R0-21 deployed approval-delivery check; R0-22 deployed timeout/stop verification; R0-1 staged upgrade and rollback; R0-15/R2-9 hosted recovery and repository handoff; R0-2 frozen task/fault matrix; R0-3 cost/latency and admitted-turn budget exposure; R0-23 comparative results linked to that matrix (C0 is a separate decision); R0-11 deployed container checks and legacy/manual ledger; R0-15 live account-seed rehearsal and production cutover ([corrected fixed matrix passed](evidence/storage-metadata-live-2026-11-14.json)); R0-16 production replay rollout; hosted E15 durable Slack intake and E17 final-reply rehearsals (§5.7) | platform + operator |
| **G1** | Do credential, egress and strict tenant boundaries hold, including resolver outages and repository-controlled probes? | **OPEN** | **Deployed extended evidence 2026-12-16:** R1-9 extended 7/7 (`g1q-1216r19x`), R1-8 extended 10/10 (`g1q-1216r18xd`), R1-3 lifecycle mutations 8/8 (`g1q-1216r13w`), G1-C synthetic-provider parity 5/5 (`g1q-1216g1c4`), R1-7 egress 7/8 with mandatory non-passing self-approval residual (`g1q-1216r17r`) — [receipts](evidence/g1-deployed-2026-12-16.md). **G1 remains OPEN:** real self-approval residual (agent can read `OPENCODE_PASSWORD`/loopback auth), explicit deployed fault-injection and resolver-outage residuals (R1-8 stop_failed/lease_cutover, R1-9 D1/missing-TENANCY/resolver outages), trusted `enableInternet=true` placement residual, provider-ciphertext/account-seed observability residuals, and remaining broader/e2e production qualifications. #643 browser check-request and #645 agent GitHub code/publish credential are merged with their documented browser/GitHub external residuals. [R0-19 confirms current exposure](evidence/r0-19-2026-11-14.json); E19 remains open | security + platform |
| **G1-C** | Can a non-Slack client use stable turns, questions, permissions, cancellation, reconnect and recovery solely through the public API? | **OPEN** | **Deployed synthetic-provider parity 5/5 on `5566436` (run `g1q-1216g1c4`, rebuilt fixture image `sha256:b444bc45…`)** — neutral HTTP/SSE, CLI and MCP submit/idempotency/interrupt observed-stop, status/runtime, pending question/answer first-wins, cancel/reconnect/hold/SSE resume/restart identity all passed ([receipts](evidence/g1-deployed-2026-12-16.md)). **G1-C remains OPEN:** Work/browser E20/E26 and Slack E27 manual phases still owed; expired-cursor reset is a residual (`resetFrames:false`); unreadable-question 503 is exercised only via fault seam offline (`skipped_no_fault_seam`); timeout/reconnect and independent public-API e2e remain. #643 browser check request merged (`2fb6b80`) with browser-smoke/manual phase residual; #645 agent GitHub credential merged (`8f88903`) with external GitHub owner-consent/private-repo and Settings browser-smoke residual. | API + connector |
| **G2** | Can five external teams install in their own accounts, integrate, repeat work, and upgrade/restore without builder intervention? | **NOT STARTED** | C0 investment decision before W5/pilot expansion; R2-2/3/4/6/7/8; R2-9, including Slack and Work handoff to a reviewed draft across cold recovery (§5.7); five pilots including one independent public-API repo-to-draft-PR integration | pilot owner |
| **G3** | Before broad R3 investment, do pilot workloads demonstrate a need for specific image, size, workspace or network changes? | **NO DEMAND EVIDENCE** | Recorded blocked workloads from pilots or controlled observations | product owner |

**Gate discipline.** A failed gate blocks expansion, not independent design,
fixtures or reference-client work. G0/G1/G1-C/G2 are never closed by a plan,
build, local mock or test suite.

### 4.4 Sandbox gate ledger

These are subordinate engineering gates for R0-3 and the efficiency work, not
product gates. They replace the former sandbox plan's A–E labels to avoid
colliding with G0–G3.

| Gate | Status | Evidence |
|---|---|---|
| **SL-A** Cold path and shape | **OPEN** | Cold/warm no-inference A/B recorded; turn latency, memory and cost evidence still owed. Targets: cold first-token p50 ≤3.5 s / p95 ≤5 s, warm ≤300 ms, no cold start within 5 min, no cost increase per active hour. |
| **SL-B** Image diet | **VERIFIED FOR `d47364ef`** | Native amd64 Docker reported 203,836,001 bytes against the default 600,000,000-byte cap and the standard smoke passed. The previous E14 candidate `ef4b1ce` measured 193,737,722 bytes. [December 3 receipt](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result) · [E14 native run](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/45496297223/job/138807598078). |
| **SL-C** Computer workerd spike | **NOT STARTED** | Requires C0 comparison decision, SL-A evidence and the SL-6.1 authority ADR first. |
| **SL-D** ContainerBackend | **NOT STARTED** | Only if SL-C passes; keep the current container path as fallback. |
| **SL-E** Production canary | **NOT STARTED** | Canary shape/image, rollback drill, unchanged accounting/permissions/Slack/SSE/recovery, measured cost per accepted task. |

### 4.5 Comparative decision checkpoint

| Checkpoint | Question | Status | Exit evidence |
|---|---|---|---|
| **C0 — R0-23** | Which operating behavior warrants custom code, and which upstream components should be retained or adopted? | **OPEN — four-cell smoke passed; full task/fault matrix and reuse decision remain unmeasured** | Frozen equivalent-workload protocol, all task/fault attempts and operating costs, then a reasoned retain/reuse/reduce decision with accounting/security/recovery constraints and any remaining unknowns. |

C0 decides which runtime and supervisor components to retain or reuse.
G0/G1/G1-C/G2 retain their own verification. Complete C0 before the optional
SL-5.x backend spike or expansion into W5/R3 platform scope. The PORT replacement in
§5.6 is a separate exception: infrastructure independence is its objective and
does not require a competitive win. Independent correctness fixes, scoped
credential enforcement, qualified storage rehearsals and public-contract work
continue; benchmarking must not delay repair of a demonstrated defect.

Use market research to identify practices for the workflows in §5.7.5. Product
acceptance follows the team's own tasks in its existing tools. C0 retains its
matched execution baseline for the internal runtime reuse decision.
[December 10 Slack-to-PR comparison](evidence/code-assessment-2026-12-10.md#product-and-market-judgment) ·
[December 3 buyer comparison](evidence/code-assessment-2026-12-03.md#market-context).

## 5. Delivery sequence

§5.1 records the foundation and release prerequisites. §5.3 gives the current
product execution order. Foundation waves may overlap where their dependencies
allow. Broad W5 expansion retains C0, G1 and G1-C as prerequisites. Independent
design, isolated qualification and security checks can proceed within their
approved scope.

### 5.1 Foundation and release waves

| Wave | ID | Work | Size | Depends | Done when |
|---|---|---|---|---|---|
| **PORT** | **PORT-0…PORT-12, 4a, 5b/c, 7a** | **Hybrid-first execution and standalone host planned.** Cold harness commands (PORT-5c) are implemented; useful off-VM OpenCode/CodeMode/Stow and lazy native jobs are the delivery target. | L, sliced below | §5.6 dependencies; correctness repairs continue; cutover requires PORT-G | Hybrid capability/workspace/accounting proof, standalone install, restart/recovery, runtime portability and retained-data cutover qualified; no Cloudflare service required for standalone supported operation |
| **W0** | **R0-17** | **DONE locally** — Slack question delivery must not block settlement | S | — | Failed question posts are caught, counted, retried with durable 5 s–5 min backoff; acknowledged cards are not repeated; terminal usage still settles. [Receipt](evidence/w0-correctness-2026-11-14.md) |
| **W0** | **R0-18** | **DONE locally** — Timeout and settlement observability | S | — | Both timeout paths count/log once; first paused episode alerts; successful settlement clears the error with or without a reservation. [Receipt](evidence/w0-correctness-2026-11-14.md) |
| **W0** | **R0-19** | **RECORDED** — Isolation probe harness (evidence, not a fix) | S | — | Both allowed commands recovered a synthetic state credential as UID 1001 in the current image; exit 2 / **KNOWN_OPEN_G1**. [Raw result](evidence/r0-19-2026-11-14.json); enforcement remains R1-7a/R1-7 |
| **W0** | **R0-21** | **DONE locally; deployed check owed** — Recover failed permission notifications | S | — | Pending authorization and delivery acknowledgement are distinct; transient/batch/restart failures retry durably with bounded backoff; acknowledged sends are not repeated; connector failure cannot stop usage observation or terminal settlement. See §5.2 |
| **W1** | **R0-22** | **DONE locally; deployed verification owed** — Observe-and-alert timeout and explicit manual stop | S | R0-18 | Overdue-work observation and requested/observed stop are distinct in status and guidance; chosen policy has fault regressions; no hold release or stop claim on interrupt acknowledgement. See §5.2 |
| **W1** | **R0-1** | The combined local gate, packaged entrypoint and native amd64 smoke passed for `d47364ef`. During pre-alpha, rerun image or recovery smoke when changes touch those paths. | S | — | Before wider rollout, rerun Workers Builds and rehearse staged upgrade and rollback. [Native result](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result). |
| **W1** | **R0-2** | Frozen representative task/fault matrix | M | R0-1, R0-15 cutover | ≥10 predeclared coding tasks over ≥2 repos; accepted changes/checks/restart survival reported with all attempts in the denominator |
| **W1** | **R0-3** | Cost and latency baseline, including admission-budget exposure | M | R0-2 | Cold/warm p50/p95, checkpoint/restore, recovery, interventions, container/R2/model cost per accepted task; fixed-hold vs actual and concurrent admitted-turn exposure reported; low-budget boundary regression; unknowns stay unknown |
| **W1** | **R0-23** | **OPEN, P1** — Four-cell smoke passed; native fault controls and full matrix next | M | Runtime: R0-1, R0-2; native fault controls and separate full-matrix budget | Reuse the R0-2 task/fault matrix and R0-3 cost record; [four-cell smoke](evidence/r0-23-smoke-2026-11-15.md) passes both arms. Finish fault controls and full-matrix measurement; no implicit backend cutover |
| **W1** | **R0-11** | Deployed checks for R0-10/R0-11/R0-13 and the legacy/manual ledger | M | R0-15 | Audit 29/30/31/33 regressions pass in a deployed container; unprovable legacy cases named with their permanent marker |
| **W1** | **R0-15** | Storage production cutover and full recovery inventory — corrected fixed matrix qualified | L | — | [Corrected live receipt](evidence/storage-metadata-live-2026-11-14.json): 14 preserved, 3 safely refused, zero failures. Native CI passes. Complete live account-seed rehearsal and remaining cutover inventory, then review the [retained-data runbook](runbooks/storage-cutover.md) and production rollout; no operator data reset proposed |
| **W1** | **R0-16** | Public replay production rollout | S | — | `Last-Event-ID` forwarding and reset path live; snapshot-vs-delta semantics documented; no prompt resend on reconnect |
| **W1** | **R0-20** | **IMPLEMENTED; steering-consumption/deployed verification owed** — Message delivery modes: durable FIFO queue, steer, interrupt-with-follow-up | L | R0-17, R0-18, R0-21 | Default queue accepts multiple messages FIFO across restart; full queue refuses without loss; steer joins the active turn with no new hold; interrupt settles before the follow-up; ambiguous interrupt does not duplicate; Slack/HTTP parity; tests |
| **W2** | **R1-7a** | Disposable credential/egress feasibility proof using inspected external-injection patterns | M | R0-19 | **NATIVE QUALIFICATION PASSED (2026-12-15, run 49448112800)** for the pinned `metadata-candidate@4fe5…` fixture, profile `custom-1cpu-2gib`: all probes expected, `qualificationPassed:true`, cleanup verified. See [native proof](evidence/r1-7a-native-outbound-proof-2026-12-15.md). Scope is this fixture/profile; R1-9/R1-8/R1-3 and production readiness remain open. |
| **W2** | **R1-1/R1-2** | Stable checkpoint keys and deployed `durable_object` policy cutover | S+M | R0-10 | One supported checkpoint layout; legacy copy only with a named retained-data requirement; deployed policy and replacement cutover verified |
| **W2** | **R1-3** | Deployed per-conversation lifecycle and isolation inspection | M | R1-1, R1-2 | **CORE DEPLOYED PASS 6/6 on `356b344` (run `g1q-1215aq`)** and **MUTATIONS DEPLOYED PASS 8/8 on `a5702f2` (run `g1q-1216r13w`)** — start/active inspection, recycle/restart, cold image+R2 restore, idle close (30s staging divergence), natural lease renewal, concurrent tenant states and visible missing-checkpoint failure verified ([receipts](evidence/g1-deployed-2026-12-16.md)). Residuals: production 300s idle-close/renewal timing, idempotent unchanged-fingerprint checkpoint timestamps, absent-snapshot-handle fallback. |
| **W2** | **R1-5** | Strict tenancy and scoped configuration | L | R1-2 | [Live binding and local checks](evidence/production-readiness-2026-12-12.md). Verify scoped settings and account seeds, missing or unavailable D1, stale teams and unbound channels during staged operation. |
| **W2** | **R1-6** | Per-tenant API keys | M | R1-5 | **IMPLEMENTED locally / merged (`1152f61`, `38ceb8d`); deployed qualification owed** — hashed, revocable per-tenant keys; shared `API_TOKEN` retired for tenant routes and `/mcp` rejects the operator token; revocation cannot steer new or existing work. Verify revocation, scoping and isolation on a deployed candidate under G1/R1-9. |
| **W2** | **R1-8** | Tenant quotas and concurrency caps | M | R1-5 | **CORE DEPLOYED PASS 8/8 on `356b344` (run `g1q-1215aq`)** and **EXTENDED DEPLOYED PASS 10/10 on `455f5aa` (run `g1q-1216r18xd`)** — agent/tenant/account caps, missing-policy fail-closed, queued blocked state, lease renewal, storage byte/object refusal, container-minute/USD admission ceilings, unknown-cost blocker, queue retry metadata and self-triggered alerts verified ([receipts](evidence/g1-deployed-2026-12-16.md)); operator metrics aggregate per-agent Settings counters (#635). Residuals: stop_failed/lease_cutover fault seams omitted (no approved fault-injection backdoor), warm source-checkpoint capture needs bound repo, external alert delivery and real renewal timing follow-ups; USD is admission ceiling not provider spend cap. Implemented locally R1-8a/b — [quota runbook](runbooks/tenancy-quota.md). |
| **W2** | **R1-7** | Egress and credential enforcement | L | R1-7a, R1-3 | **Worker-side git/provider boundary merged; native fixture qualification passed 2026-12-15 (run 49448112800); deployed production-image egress 7/8 on `dbd011f` (run `g1q-1216r17r`)** — identity/profile/hashes, isolated provider path, git egress, webhook signatures/SSRF, browser attachment and MCP/agent-tool boundaries verified with fixture cleanup confirmed ([receipts](evidence/g1-deployed-2026-12-16.md)). Mandatory **non-passing self-approval residual** (`OPENCODE_PASSWORD` readable/loopback auth) keeps **G1 OPEN**; trusted `enableInternet=true` placement, Chromium outside interceptor, webhook replay dedupe and real Slack/GitHub/MCP/browser UX remain residuals. #648 fixed case-insensitive Basic auth header. |
| **W2** | **R1-9** | Cross-tenant isolation matrix | M | R1-5, R1-6, R1-7 | **CORE DEPLOYED PASS 27/27 on `356b344` (run `g1q-1215aq`)** and **EXTENDED DEPLOYED PASS 7/7 on `0998a8e` (run `g1q-1216r19x`)** — identity, state, interactions, revocation/SSE, quota seams, real preferences/vault allowlist/provider surface/source-checkpoint prefix/workspace/browser-session/MCP principal boundaries verified ([receipts](evidence/g1-deployed-2026-12-16.md)). Residuals: provider ciphertext-at-rest and per-agent account-seed isolation not observable via deployed HTTP; live source-checkpoint capture needs bound workspace; D1/missing-TENANCY/resolver-outage probes require fault seam/separate deployment (covered locally). |
| **W2** | **R1-10/R1-11** | Single cutover and rename | S+M | G1 + G1-C | One supported version; coupled clients updated; backout to a matching recovery point; Worker/package/repo/URL/Slack URLs/secrets renamed together |
| **W3** | **R0-24** | **LATER INTERPRETER RESUME; CURRENT SERVER HOOK OPEN** — Psychoscript 0.2.1 resumed across local processes. Current 2.6.4 / 0.20.0 server integration remains unproved. First hybrid shipment uses bounded programs and durable effect/job receipts under PORT-5b.2; full interpreter resume is not its prerequisite. [Design and evidence](design/codemode-durability.md) | M | Aligned current harness/interpreter/tool contracts; PORT-5b/4a; R1-4a | When implemented, matching-build resume preserves acknowledged effects and reconnects durable jobs. A suspended interpreter alone does not pin a VM; actual native work or unexternalized runtime state does. Recovery is fenced and bounded. |
| **W3** | **R1-4a** | Lock the caller-contract decisions (now seven), then implement turn identity/status | M | R1-3, R0-16 rollout, R0-20 | r1-4a §6 decisions signed off; one persisted turn record per accepted request; submit returns a turn or queue entry with position and delivery; same key+digest replays across restart; different digest → 409 before work; typed status separates execution/accounting and reports unknown |
| **W3** | **R1-4b** | Neutral questions, permissions, cancellation, steer and interrupt | M | R1-4a, R0-22 | `GET/POST /questions`, turn-scoped cancel with optional follow-up, `turnID` on replayable frames; stale/foreign answers rejected; unreadable pending state → 503; cancel/steer/interrupt report requested, observedStop and settled independently and never release accounting; timeout policy and snapshot semantics documented |
| **W3** | **R1-4c** | Reference CLI and non-Slack conformance | M | R1-4b | CLI uses only public HTTP/SSE, no Slack credentials, passes submit/follow-up/retry/question/permission/cancel/reconnect/restart/recovery cases against shared fixtures |
| **W3** | **R1-4d** | Re-scope protected extraction | S | R1-4c | Audit-24 extraction is either closed as consumed by the lifecycle refactor or limited to a demonstrated seam; no speculative backend interfaces |
| **W3** | **R1-4e** | Opt-in MCP connector for agent offload | M | R1-4b, R1-6 | `MCP_ENABLED` (default off); every call requires a per-tenant hashed API key (R1-6), and the operator token is rejected on tenant routes. Streamable HTTP at `/mcp`; a stateless `createMcpHandler` server with tools `submit`/`status`/`wait`/`read`/`cancel`/`questions`/`answer` reusing the public contract through the client shared with R1-4d; `submit` returns a turn immediately and `wait` is bounded; no credential, digest, queue id, R2 key or reservation id in any tool result; shared conformance fixtures; external use still awaits G1 OAuth-scope/isolation qualification |
| **W3** | **R1-4f** | Structured work submission and portable return handle | M slices | R1-4a/b/c/e and R2-9 repository binding | Start with a Markdown file, durable per-turn model selection, then GitHub issue input (§5.7.2). Carry selected context, scoped authority and acceptance criteria through the shared CLI and MCP contract, and return an authenticated conversation and turn handle that another authorized client can resume (§5.9). |
| **W3** | **R1-4g** | **Private Codex pilot in use.** Local marketplace plugin and delegation skill are packaged. | M | R1-4f structured handoff; per-account OAuth/scopes before external use (R1-5/6, G1) | Qualify a complete natural-language handoff from a connected chat, including reconnect, approval and verified result retrieval. Prove scoped authorization before external distribution. See §5.9 |
| **W3** | **R1-4h** | Optional event-triggered callback for pending input/completion | M | R1-4g; durable event state and scoped authorization | MCP Events opt-in subscriptions filter by owned run, persist/recover, verify signed HTTPS callback and replay/retry safely; notify supported Work/cloud or dot conversations only, without claiming arbitrary ChatGPT-chat injection. Existing questions/answer is always available when no subscription exists. See §5.9 |
| **W4** | **SL-1.2/1.5** | Turn, memory and cost evidence; 2 vs 3 GiB decision | M | — | Turn latency and RSS on a representative repo; cost per active hour; OOM alert; chosen default recorded |
| **W4** | **SL-1.4/SL-3.x/SL-4.x** | Prewarm, measured boot wins, restore path | M | SL-A | No-provider-spend prewarm with capacity respect; each boot/restore change kept only with before/after numbers; security tests unchanged |
| **W4** | **INFRA-1** | Publish the static guards and RatchetStrap; consume by version | M | RatchetStrap #262 | The Callcaster guards and `ratchet-strap` are consumed from their registries with lockfile integrity; `tools/vendor` and the tarball override are gone; CI holds registry credentials; improvements arrive as version bumps instead of re-vendored copies |
| **W4** | **SL-6.1** | Workspace-authority ADR | S | — | One authoritative writer chosen with recovery story; no dual-writer integration before it |
| **W4** | **SL-7.x** | Runbook, canary and cost dashboard | M | SL-1.2 | Docs match code; canary + rollback proven; per-start/active-hour/turn cost visible |
| **W4** | **SL-5.x** | Bounded Computer spike | L | C0, SL-A, SL-6.1 | Gate SL-C evidence: workerd host boots, bundle fits, file ops measured, no credential/token leak, gap report; then stop or continue to SL-D |
| **W5** | **R2-2/3/4** | Own-account bootstrap, install, minimal operator view | M slices | C0, G1 + G1-C | [Scoped key bootstrap](evidence/production-readiness-2026-12-12.md#agent-provider-settings) locally tested. Remaining work includes prerequisite diagnostics → repo/provider → verified task, active work/recovery/held usage/limits/revocation visible without source imports |
| **W5** | **R2-9** | General disposable/persistent workspace → optional repository, tested branch and draft PR | M slices | C0, R0-15, G1, G1-C | General work starts without Git; persistent/disposable selection, naming, promotion and safe explicit discard; repo/base optional, with public/private scoped clone/fetch/push and draft-PR creation; checks and commit recorded; restart/retry reconciles publication without duplicate PRs; HTTP/Slack parity; caller receives review/check evidence, patch/PR URL and can request a checked revision. See §5.2 and §5.7 |
| **W5** | **R2-9.7** | Owner-configured agent automations | M slices | Hosted Actionable Status for daily runs. Scoped event source and exact-head verification for GitHub. W5 release gates apply | Daily schedules first, then conditional PR review requests. Add cron and other webhook sources through the same rule and admission path. See §5.7.1 |
| **W5** | **R2-9.8** | Actions and results in Slack, GitHub and connected clients | M slices | E14 publication and R1-4 caller contracts. R1-5/6 and G1 govern multi-user authority. W5 release gates apply | Complete publish and recovery in the originating Slack thread, attach exact-revision evidence in GitHub, and reuse status and permission records across callers. See §5.7.5 |
| **W5** | **R2-10** | ChatGPT extension panel and workspace list (optional UI) | M | R1-4g; G1 before multi-user rollout; R2-9 review output for full diff/PR | An authorized user can open an Aboiteau run beside their conversation or from a sidebar, see active/blocked/review states, answer a pending question and open the scoped artifact; no new backend lifecycle or mandatory UI for MCP-only clients. See §5.9 |
| **W5** | **R2-11** | Agent browser — separately pinned CrabScape component, headless by default, headed on Xvfb by opt-in | M slices | Portable standalone bundle includes the CrabScape browser image and compatible bridge outside the harness image; distribution rights, artifact availability, digests and bridge compatibility are verified; no mandatory registry login or Cloudflare dependency. R1-7a governs proxied/credentialed egress; W5 release gates apply. | Standard standalone installs make the pinned component available on demand without manual provisioning. Each conversation opts in to its own disposable browser; unavailable is distinct from policy-blocked. No personal profiles or human takeover. See [§5.7.6](#agent-browser) |
| **W5** | **R2-12** | Browser handover — human takeover over RFB (CrabScape), demand-gated | M slices | R2-11 standalone host attachment; upstream `--vnc` in `crab-browser`; headed/Xvfb budget; G1 interactive-input review; demand evidence. Planning only | An operator takes control for one blocked step and releases; the agent resumes with a recorded handover and no change to approval state; view-only inspection shares the same feed; no VNC port is reachable outside the authenticated, single-use relay. See [§5.7.7](#browser-handover) |
| **W5** | **R2-6/7/8** | Operating measurements, security review, install/upgrade guide | M | R1-8, R1-7 | Cost/intervention baseline; no critical security findings; versioned install/upgrade/rollback/export/restore runbook with pilot attempts |
| **W5** | **R2-1/R2-5** | Optional Slack OAuth install; tenant export/removal | M | R1-5, R1-6; demand-sequenced | Per-workspace install/uninstall if demanded; invite/remove/export/delete tenant with checkpoints; not a core onboarding prerequisite |
| **W5** | **G2 pilots** | Five external own-account teams | L | C0 + G1 + G1-C + R2 | Predeclared tasks, later-day repeat use, prescribed upgrade/restore, one independent non-Slack integration; every failure kept |
| **W6** | **G3 → R3** | Demand-led sandbox options | demand | G2 evidence or controlled observation | Each selected slice enables its named blocked workload or reduces a measured operating burden; no catalogue/editor before evidence |

### 5.2 Briefs for the immediate waves

**R0-17 — make question delivery non-fatal (P0).**
Scope: `pollQuestions` must not throw into `pumpOnce`. Catch Slack failures,
count them (`slack.form.failed`), keep the form unannounced so the next poll can
retry, and add bounded backoff so a permanent error does not hot-loop. Settlement
must continue even when the card cannot be posted. Tests: transient failure then
success posts once; permanent failure settles with a visible error event and an
operator-visible metric; no duplicate card. Do not mark a form announced before a
successful post. Evidence: focused vitest file plus the integrated gate.

**R0-18 — observability and state hygiene (P1).**
Scope: count and log `turn.timedout` on the dispatched path before pausing
settlement; emit an alert when `settlementError` is set or a hold has been paused
past a named threshold; clear `settlementError` on every successful settlement,
including turns without a reservation. Tests: reserved timeout, reservation-less
timeout, pause→success clear, alert threshold. Do not change settlement policy or
release a hold early.

**R0-19 — isolation probe harness (P1, evidence only).**
Scope: add a documented probe that (a) runs the allowlisted `find` form against a
synthetic credential file, (b) writes and runs repo-controlled code that reads it,
and (c) records the result. It must be clearly marked as a **known-open G1
finding**, not a passing security test. Keep it out of the normal "all green"
claim. Evidence: probe output committed with the revision and referenced from
R1-7a. Do not add new deny patterns and call the hole fixed.

**R0-20 — delivery modes (P1).**
Keep the harness as the admission/accounting authority; use OpenCode's inbox only
for steering. State: replace the single `queued` slot with a durable bounded FIFO
`queue` (default 10, configurable), migrate the old entry, and give each item an
ID, enqueue time, source, attempts and next-attempt time. No hold while queued.
Submit accepts `delivery: "queue" | "steer" | "interrupt"` (default `queue`).
Queue: append in order, return position, refuse a full queue with a typed error
without dropping anything. Steer: only while `running`; call
`session.prompt({sessionID, text, delivery:"steer"})` explicitly, create no turn or
hold, emit a steer event; if idle/settling return `no_active_turn` (Slack
guidance). Interrupt: call `session.interrupt({resume:false})`, keep the
interrupted hold until normal settlement, fence the follow-up behind settlement,
and never duplicate on ambiguity. Slack: normal messages queue; `!steer <text>`;
`!stop` interrupts the active turn and preserves its queue. An idle `!stop`
clears the queue. `!stop <text>` replaces the queue with the
follow-up; `!status` shows depth and head. HTTP preserves existing entries by
default and takes an explicit `replaceQueue` when desired. Always pass OpenCode's
`delivery`; its default is `steer`. Tests: FIFO across restart, full-queue
refusal, steer attribution/no hold, steer-when-idle refusal, interrupt ordering,
ambiguous interrupt no duplicate, Slack/HTTP parity. Do not parallel-dispatch
turns or move accounting into the inbox.

**R0-21 — permission delivery recovery (P1, implemented; deployed check owed).**
Extend the existing permission path rather than adding another approval engine.
Keep pending request→session ownership available for valid replies, and track
connector delivery independently. A failed send must remain eligible for retry;
one failed request must not suppress the rest of a batch. Persist bounded backoff
across service recreation, expose connector failure through a secret-free event
and metric, and keep permission posting failures from aborting usage observation
or terminal settlement. Clear retry state when a request resolves or becomes
stale. Acknowledged sends must not repeat; a lost send acknowledgement is
ambiguous and must not be presented as an exactly-once guarantee.

Regression cases: first-send transient failure→success; two pending requests
with the first failing; service recreation before retry; permanent connector
failure with continued usage observation and eventual terminal settlement;
resolution/stale-session cleanup; no repeat after acknowledged delivery. Use
synthetic connector responses locally, then record a bounded deployed delivery
check before claiming the Slack workflow repaired in production.

**R0-22 — timeout and stop semantics (P2).**
The current 15-minute threshold is an overdue-work observation, not a runtime
execution deadline. The user confirmed **observe-and-alert with explicit manual
stop** on 2026-11-14. Keep R0-18's completed alerting work separate; status and
guidance now name this policy. Automatic interruption is outside this choice.

Acceptance distinguishes deadline observed, stop requested, runtime stop
observed and accounting settled. Cover terminal completion racing the threshold,
restart, repeated observations and unavailable/ambiguous interrupt responses.
Never release a dispatched hold on elapsed time or interrupt acknowledgement.
Any claim that execution or child work actually stopped needs a disposable
native-runtime check, separate from the local control-path diagnostic.

**R0-3 addition — measure budget exposure, do not invent a ceiling.**
Retain the low-budget fixture: $0.10 budget, $0.10 admitted reservation, $5
synthetic usage accepted, next admission refused. This verifies accounting and
admission semantics only. For the authorized representative task matrix, report
actual spend above the estimate, concurrent in-flight exposure, reporting delay
and behavior on stop. Keep caller/operator wording explicit that the estimate
does not cap provider spend; unknown provider costs remain unknown. A hard
spending guarantee requires a separate runtime/provider enforcement design and
evidence, not larger fixed holds or a passing ledger test.

**R0-23 — comparative baseline and reuse decision (P1).**
**Four-cell smoke PASSED; C0/G0 remain OPEN.** The frozen v11 run used
`opencode/deepseek-v4.1-flash` for L1/Q1 in both arms. All **4/4 cells** passed
public regressions and independent private oracles; each agent runtime stopped
before separate-VM grading, and every grader stopped. The 27 provider requests
have complete terminal usage, no refusals and a **$0.0542769 published-rate
estimate**. Actual billing, infrastructure cost and operator time remain
unreconciled. [Per-cell times, request counts, costs and limits](evidence/r0-23-smoke-2026-11-15.md),
[raw v11 receipt](evidence/r0-23-live-2026-11-15-08.json).

The user was already signed in: the initial 401 tested an **inactive legacy
API key**, not the current CLI's active Chester Hill Solutions OAuth connection.
The operator now selects that active connection, verifies it without inference,
and forwards its configured workspace header. Refresh credentials stay local;
real provider credentials stay outside Linux. No re-login was required.
[Corrected diagnosis](evidence/r0-23-provider-auth-2026-11-15.json).

The baseline uses OpenCodeHarness/Workerd plus Linux tools. Aboiteau uses actual
Conversation orchestration and native OpenCode. The staging build profile allows
owned-VM shell work while retaining product hard denials; baseline shell is
broader. Full tool/system-prompt/policy equivalence remains unproved, so the
matched stratum is **unrated**. Workspaces/containers were fresh; Worker and
coordinator code were partly primed by model-free gates. Two authored tasks with
one repetition per arm do not establish representative coding accuracy, a
winner, percentiles or a retain/reuse/reduce decision. Production permission
policy and deployment are unchanged.

Earlier setup and failed/blocked cells remain retained, including the native
approval waits and explicit operator interruptions. Published-rate estimates
across v10/v11 sum to $0.0918564; the old inactive-key401 retains unknown billing.
Five final v10 Q1 request rows were observed and summed but not individually
retained; that accounting limit is explicit. The final $5 authorized scope was
allocated as $4.50 continuation budget, $0.25 prior-known-cost reserve and $0.25
prior-unknown-cost reserve; reserves are not expenses. No full-matrix spend is
authorized. [Integration repairs and retained source archives](evidence/r0-23-staging-integration-2026-11-15.md).

All **eight** deployed disposable scopes were verified removed, including owned
container applications and checkpoint buckets, with pre-existing applications
retained. Final local checks: **80 tests /561 assertions**, both TypeScript
projects and offline bundle pass. Actual SDK/schema/config-script checks cover
the staging policy; 34 Worker regressions cover the protected runtime hooks.
The [v11 manifest](../bench/comparison/protocol.freeze.v11.json) and exact source
archive identify the uncommitted code; root HEAD alone does not.

**Product differentiation correction (2026-11-15).** OpenCode Console now
documents hosted Slack agents with sandbox execution and approvals (early access),
remote web/server access, budgets and hosted session retention. These capabilities
must not be sold as unique to Aboiteau. The narrower candidate value is the
Cloudflare-specific self-hosted operating package, owner-controlled encrypted
checkpoint/recovery lifecycle, and application-level turn admission/settlement/
operator reconciliation. OpenCode itself is also self-hostable. Equivalent
Console recovery/reconciliation controls have not been ruled out; comparative
operator effort, failure recovery and total cost must establish the benefit.
[Current official offerings and limits](evidence/cloudflare-harness-comparison-2026-11-14.md#product-overlap-update--2026-11-15).

**Broader harness comparison (2026-11-15).** Exo already combines Cloudflare
coordination, separate Linux execution and recovery; OpenHands supplies
self-hosted remote execution, persisted state, approvals and restart-persistent
budgets. LangGraph/Deep Agents, Claude and Codex also overlap session recovery
and operator controls. Open SWE's current managed-runtime application includes
usage recording and cautious handling of uncertain sandbox loss. Generic
self-hosting, durability and accountability are shared capabilities. The
candidate edge is the integrated Cloudflare operating experience, subject to
measured deployment/recovery/reconciliation effort and total cost. No absent
equivalent peer reconciliation contract or general superiority was established.
[Comparison, source evidence and proof criteria](evidence/r0-23-harness-edge-comparison-2026-11-15.md).

**Next bounded slice:** finish native fault/checkpoint controls, normalize
billing/infrastructure/operator measurements without replacing unknowns with
zero, and obtain a separate execution budget for the **150-attempt matrix**.
Native cancellation observed descendant progress after caller abort; fresh image
restart is not portable recovery. These limits remain open. C0/G0 closure and
any backend cutover require the full evidence/decision criteria below.

1. **Freeze the baseline and equivalences.** Compare Aboiteau with the current
   OpenCodeHarness plus a Linux sandbox supplying equivalent repository/file,
   shell, package and test access. Pin harness/runtime/image/model versions,
   model settings, repo/base commits, tool and network policy, resource shape,
   recovery points and cold/warm conditions. Prove the tool adapter fits before
   calling it a drop-in replacement. Name unsupported combinations and version
   differences; do not quietly substitute an easier DO-only JavaScript task.
2. **Reuse the representative matrix.** Use R0-2's at least ten predeclared
   tasks across at least two repos. Inject client disconnect, DO eviction,
   container loss, lost prompt acknowledgement and failed checkpoint at named
   boundaries. Compare accepted outcomes/checks, surviving files/history,
   duplicate external effects, held/unknown usage and operator interventions.
   A resumed transcript, restored file or successful interrupt acknowledgement
   alone is not task completion or exactly-once execution.
3. **Measure operating burden.** Extend R0-3 with cold/warm latency and
   model/container/storage cost per accepted task, startup/restore overhead,
   reporting delay, failures and operator time. Predeclare numeric decision
   thresholds and repetitions before execution. Keep every failed/refused/
   unsupported attempt in the appropriate reported denominator; explain workload
   or harness non-equivalence instead of producing a misleading average.
4. **Keep peers in scope without confounding the core test.** Exo is the
   independent orchestration peer; its basic/Codex loops are not assumed to be
   interchangeable with OpenCode. Pi/Think are alternative-loop references.
   OpenHands is a self-hosted remote-service reference; LangGraph/Deep Agents,
   Claude/Codex SDKs and Open SWE provide additional control/recovery/accounting
   comparisons, with their distinct hosting and runtime boundaries recorded in
   the broader harness evidence. Documentation/source overlap is not a runtime
   outcome, and this inventory does not authorize a larger live benchmark.
   E2B/Daytona compare execution/persistence guarantees and infrastructure
   burden; their memory snapshots cannot be equated with Aboiteau's portable
   file/history archives. Runtime tests of these additional systems need a
   specific unresolved decision; no vendor matrix is required by default.
5. **Record the decision.** Identify which custom components to retain, reuse
   upstream or reduce, with evidence against the frozen thresholds. Preserve
   ownership/ambiguity/settlement, secret placement, recovery and caller
   invariants. Retention may be justified by an operator outcome without a speed
   win; an adoption recommendation needs a separate bounded change and cutover
   review. Unavailable evidence leaves C0 open with named unknowns. Do not build
   a generic backend layer or launch a rewrite to perform this comparison.
   The separately user-directed PORT replacement has its own scope/gate in §5.6.

**R1-7a — prove the boundary before scheduling the fix.**
Start from the inspected Cloudflare runner and Exo external-injection patterns
in the comparison receipt. Validate provider/Git destination, path and operation
scope; hostname-wide injection is not sufficient repository authorization.
Keep credentials out of tool-visible files, environment, argv, process state and
internal APIs. The sandbox is the trust boundary; a different Linux UID or
permission glob is not a substitute. Inspecting an example does not qualify our
runtime, and external placement alone does not establish universal secret safety.

Use the current image and disposable synthetic credentials. Verify injection from
a trusted service, default-deny egress, clone/fetch, package traffic and failure
behavior. Record unsupported protocols explicitly. Repository-controlled code
must attempt reads through files, child environments, `/proc`, clone args and
accessible internal APIs. Separately record OpenCode's API self-approval residual.
A proxy failure must stop work, not fall back to direct credentials. No production
change and no spend.

**R1-5 — verify strict tenant routing.**
The serving deployment uses strict mode. The [December 12 checks](evidence/production-readiness-2026-12-12.md)
cover the live schema and local failure cases. Before expanding access,
verify per-agent settings, vault, budget and seed isolation during a resolver
outage and complete the R1-9 matrix.

**Publish, share or transfer completed Work runs.** Give owners control over
who can read a selected result and where it lives. Cover runs retained before
sign-up through an authorized handoff to the new workspace. Start with reviewed
results and artifacts under R1-5/6/9, then qualify the remaining runtime and
accounting boundaries before supporting live-workspace moves.
[Feature brief](plans/workspace-agents-and-tenancy.md#publish-share-or-transfer-a-completed-run).

**First transfer proof.** Create one private offer for the exact, settled
reply before the recipient signs up. The recipient verifies the intended
email address and explicitly claims the result. Reopening Work shows the
received record and its original turn and reply digest. A Workerd fixture
uses ordinary sign-up and email verification, rejects another account and
settles concurrent retries to one record. The hosted proof uses a retained
synthetic reply once the recipient's account and offer are ready.
[Operator procedure](runbook.md#offer-a-retained-work-result).

Hosted sign-up reopened on December 11 after the browser workspace boundary
and private transfer shipped in [#299](https://github.com/chester-hill-solutions/cf-opencode/pull/299).
The first recipient claim still needs confirmation. The release check now
includes the signed-out claim page, where the account form previously fit four
inputs and its submit button into one row. See the
[claim UI acceptance check](plans/workspace-agents-and-tenancy.md#publish-share-or-transfer-a-completed-run).

**R1-4a — sign off the seven decisions before coding.**
The frozen proposal is `docs/plans/r1-4a-caller-contract.md` §6: turn ID format and
retention (50 turns or 72 h, whichever ends last), queued as a separate state,
configuration fingerprint = settings version + image digest + applied flags
(`null` when unknown), questions via both SSE and polling, keep raw GET for
operators as unstable, recovery inspection in turn status while the operator
`/recovery` route stays privileged, and **delivery modes** (default FIFO queue,
explicit steer, explicit interrupt with follow-up). The §7 acceptance matrix is the
review target. The record is bounded status, not an exactly-once receipt.

**R1-4c — reference CLI location (decided).**
The conformance client lives at `tools/cli` in this repository, not as a
published package: it exercises the public HTTP/SSE surface with the same CI and
fixtures as the service, and publishing can follow if external teams need it. It
is also the evidence that keeps R1-4e optional rather than load-bearing.

**R1-4e — opt-in MCP connector.**
Expose the caller contract as a Streamable-HTTP MCP server at `/mcp` so another
agent (OpenCode, Claude Code, Codex) can offload a turn and read the result.
`MCP_ENABLED` gates the endpoint and defaults off. Every call requires a
per-tenant hashed API key (R1-6); the operator token is rejected on `/mcp` and
tenant routes. Tools: `submit` (returns
`{turn:{id,state,queuePosition}}` immediately — an MCP call cannot hold a coding
turn), `status`, `wait` (bounded poll ≤45 s), `read` (assistant reply for the
turn, from its stored baseline), `cancel`, `questions` and `answer` (the R1-4b
interaction surface). Tool results carry no credential, digest, queue id, R2 key
or reservation id. The connector is a client, not a second implementation: it
calls the same Conversation DO routes through the client module shared with the
R1-4c CLI, and passes the same conformance fixtures. Serve it with the stateless
`createMcpHandler` from `agents/mcp`; `McpAgent` is feature-frozen and would add
a Durable Object class and a storage migration for no benefit. The only new
dependency is `zod` declared directly (already present transitively) for tool
input schemas. It demonstrates G1-C's "public API or connector" but is not
required evidence for that gate; a deployment without MCP must still pass it.
Submit-side rate limiting reuses `enforceRateLimit` and every tool call is logged.

Locked defaults: `conversation` is a required argument on every tool, with no
environment default, so one connector can drive several conversations without
hidden routing; `wait` caps at 45 s with 1 s polls; `read` returns the assistant
reply the conversation still retains.

**Implemented (PR #16); authentication superseded by R1-6.** Stateless
`POST /mcp`, off unless `MCP_ENABLED`; seven tools over the existing conversation
routes, so an MCP result cannot differ from an HTTP one. `read` reads the
turn-correlated event log rather than a stored baseline field. **Verified
(2026-11-16), deployed.** No separate staging Worker exists, so the run was
against `cf-opencode.chester-hill-solutions.workers.dev` with `MCP_ENABLED=1`
and its own `MCP_TOKEN`. `tools/list` returned all seven tools
with `outputSchema`; `submit` dispatched, `wait` reported `completed`, `read`
returned the assistant reply (`pong`, `replay: retained`), `questions` returned
an empty list, and a second `cancel` correctly answered `409 already_terminal`.
The endpoint is live in the only deployment; disabling it is removing
`MCP_ENABLED`.

The original shared bearer token was a **pilot stopgap** and has been replaced
on current main by R1-6 per-tenant hashed API keys (`src/mcp.ts` uses
`authenticateApiKeyBearer`; the operator token is rejected on tenant routes).
Before any external team integrates, Cloudflare documents remote MCP
authorization as OAuth 2.1 (`OAuthAuthorizationServer` / `OAuthResourceServer`,
scopes per operation with `insufficientScope`) or Cloudflare Access in front of
the endpoint; read and write tools still need separate scopes and G1
deployed qualification. Every tool declares `outputSchema` and returns matching
`structuredContent`, because strict MCP clients reject drifting results. The connector remains optional G1-C evidence — a deployment without
MCP must still pass that gate.

**R0-15 — one storage cutover, on the current artifacts.**
Re-state provenance: all earlier C1/C2 evidence used Stow 0.3.7 and `standard-1`;
the controller Dockerfile now pins Stow 0.4.4 and the custom shape. Re-run the split
checkpoint/restore and Cloudflare/R2 cold recovery on the current pair. Complete
the recovery inventory: natural and escaped/reserved keys, object metadata,
unfinished multipart, background-writer consistency, registry identity. For each,
preserve, rebuild or refuse before mutation. Name retained/reset operator data in
the cutover receipt. Update README and runbook in the same change.

The first expanded live matrix is complete and failed: acknowledged metadata
does not round-trip Cache-Control, Content-Disposition or Content-Encoding.
The [downstream safe-refusal patch](evidence/storage-metadata-remediation-2026-11-14.md)
now rejects those unsupported properties before mutation, including malformed
multipart-selector fallthrough. Native CI and the corrected fixed live matrix
pass: 14 preserved and 3 safe refusals. This qualifies the safe-refusal contract,
not full metadata persistence. Keep the original failure receipt. Account-seed
isolation passed native smoke; live account-seed rehearsal and the production
retained/reset-data inventory still need current-pair cutover evidence. Keep the
successful 0.3.7 receipts historical.
The [prepared cutover runbook](runbooks/storage-cutover.md) retains operator data
and intentionally resets none; it is not production approval.

**Pre-merge non-Git checkpoint repair (2026-11-15).** The complete Bun gate
reproduced a same-size/unchanged-timestamp false fingerprint in a general
workspace. Controller source now streams content in 64 KiB reads, includes entry
type/mode/link identity, rejects changing files and delegates privileged reads to
the agent user through a fixed bounded helper. Deterministic regression failed
before the fix, then all 20 targeted and 618 full Bun tests plus 5 runtime tests
passed. The existing canary's frozen `a07c2d2d…` image has not changed; native CI
must build/verify this source before merge, and retained-workspace image upgrade
remains a separate rollout. Historical qualification pins/receipts are unchanged.
[Repair and boundary](evidence/workspace-fingerprint-content-2026-11-15.json).

**R2-9 — General workspaces and optional repository-to-PR workflows.**

**Disposable and net-new persistent work — IMPLEMENTED FOR THE INTERNAL CANARY (2026-11-15).**
Repository-free work is a first-class outcome, not a staging area that must
ultimately become Git. Start analysis, documents, scripts, experiments or a new
project in a blank general workspace. Keep work persistently without creating a
repository, commit, remote or publication. A friendly name identifies the
thread's work; multi-thread project sharing/catalogue remains a separate feature.

Default new and existing workspaces to persistent retention. Add explicit
persistent/disposable selection and optional naming with passive status, no
runtime/model call for metadata. A disposable workspace is recoverable while
active and is removed only through an explicit discard operation. No automatic
TTL, turn-completion deletion, `!leave` cleanup or inferred destructive intent.
Promote disposable work to persistent in place without copying files, replacing
workspace identity or resetting its session/history. Both modes may optionally
use repositories later.

Discard reuses existing cleanup/accounting/runtime/delivery/check guards. It must
refuse unresolved execution, holds, permissions or notifications. Persist a
request/expected-incarnation identity and receipt outside cleared workspace
state; a lost response or old retry must never delete later work. Status must
distinguish retained work from a running process. Working files, internal
session state and checkpoints are discardable; Slack messages, provider logs
and financial records are not erased by this operation. Qualification includes
mode/name retention, promotion preserving work, busy/pending refusal, faulted
cleanup recovery, duplicate/stale requests across later work, fresh-root binding
compatibility and an owned empty-workspace live control smoke. No existing user
workspace is discarded as verification.

Canary version `229d8fbb-1fda-41d1-9d19-60ad256d58e1` adds optional names,
persistent defaults, explicit disposable selection, in-place keep/promotion and
fenced discard through shared HTTP/Slack operations. No Git or repository is
needed for either kind of work. `!workspace` reports retained work independently
of whether a runtime is running. The native image and legacy Worker are
unchanged. **466 Worker tests**, **43 focused unit tests** and all type/config/diff
checks pass. The initial full run caught two reset/admission regressions; both
original serialization tests pass unchanged after the correction.

Actual DO fault tests cover inert prepared refusals, pending/alias recovery,
queued runtime denial after partial cleanup, lost completion acknowledgements,
old requests preserving successor R2 files, orphan permission refusal and
surviving command intake after failed initial reads. Retain minimal request,
alias and event-ID/time metadata, without command payload/name retention in the
intake markers. At-most-once Slack control intake may require a new command
when an early failure prevented execution.

A new owned empty Slack thread verified passive persistent defaults, naming,
disposable→persistent promotion with the same ID, explicit discard, a new
persistent successor, later naming and harmless exact old Slack/HTTP replays.
All transitions were read back from the actual bot thread. No runtime, model,
repository or user files were involved; no existing user workspace was removed.
Prior [native persistence/carry proof](evidence/workspace-first-2026-11-15.json)
continues to establish file/Git/session cold recovery independently of Git as a
prerequisite. [Live receipts, source identities and limits](evidence/workspace-retention-2026-11-15.json),
[workspace usage](runbooks/workspace-first.md). Broad product/security/runtime
gates remain open.

**Branch publication — HTTP PRIVATE DRAFT VERIFIED (2026-11-23).**
`POST /api/conversations/:key/workspace/publish` verifies the bound checkout and
refuses a branch with no commits beyond the base. The container pushes without
force using a one-shot GitHub authorization header. The Durable Object creates
or reuses the draft and stores the latest completed receipt. The isolated HTTP
run created a private draft, replayed its receipt across a controller restart,
and updated the same draft to the exact checked revision observed in that run.
At `28edaf3`, Slack rejected the advertised `!publish`. The working tree routes
the command through reviewed publication and implements cold restore, durable
recovery and Work controls. See the [shared handoff](#reviewed-repository-handoff)
for the current local and hosted status.
[Live HTTP evidence](evidence/workspace-private-publication-live-2026-11-23.md) ·
[Local findings](evidence/code-assessment-2026-11-23.md#reproductions).

**Workspace first — IMPLEMENTED FOR THE INTERNAL CANARY (2026-11-15).**
The thread owns a general workspace independently of repository membership. A
repository is optional: start general work immediately, retain its files and
conversation, then carry requested work into an accessible existing or new
repository when the user instructs it. A project name is not a checkout or an
access grant. This supersedes the earlier no-repository prompt refusal.

The immediate implementation reuses `/workspace`, Stow workspace/state
checkpoints and OpenCode file/Git tools. Clone/create a repository in a workspace
subdirectory, preserve source work, report conflicts before overwriting, and
exclude workspace/runtime metadata from repository contents. Keep the same
session/history and require user instruction for publication. No root replacement
or automatic immutable-binding relaxation is needed. `!repo` remains an optional
fresh-root binding shortcut; its status/conflict guidance must permit continued
work and user-directed child checkouts in the existing thread.

A tool-managed child checkout does not automatically register a root binding or
qualify trusted committed-source `!check` evidence. Path-aware repository
registration/checks, structured transfer receipts, independently verified
conflict resolution and private credential support remain separate work. They
must build on workspace ownership instead of requiring users to discard earlier
work. Acceptance for the immediate correction: normal unbound Slack admission,
truthful context and controls, same-workspace file carry with originals retained,
Git state and Stow cold-restore proof, and a visible unbound Slack answer.

Canary version `d9b7fd15-3007-4354-952e-80961032acb3` removes the prerequisite,
adds truthful general-workspace/transfer context, and updates help/status/`!repo`
without weakening root binding guards or final reply recovery. **454 Worker
tests**, **25 focused command tests**, full typechecks, configuration and diff
checks pass. Offline qualification on frozen image `a07c2d2d…` carried three
selected files into a child Git checkout, preserved originals and a README
conflict, then removed the source before cold restore. Eight file digests, Git
HEAD/branch/uncommitted state, native workspace identity and the actual empty
OpenCode session/location matched after restore. Both owned containers were
removed. This qualifies authored primitive capability; autonomous transfer and
registered child checks remain unqualified.

A fresh unbound Slack thread received one real `opencode/deepseek-v4.1-flash`
answer with the workspace context present, no tools and a released hold
(**$0.00074171**). The original thread now displays general-workspace guidance
with its session retained and no model request. Owned test runtimes were
checkpointed/stopped to return capacity. The first fixture-permission failure
and the corrected live user-message assertion remain recorded; no prompt was
resent. [Usage](runbooks/workspace-first.md),
[verification and exact identities](evidence/workspace-first-2026-11-15.json).
G0/G1/G1-C/C0/PORT-G remain open; no broad release or private credential
qualification is implied.

**Slack repository/check workflow — DONE FOR THE INTERNAL CANARY (2026-11-15).** New root threads in
`#arfin-test` (`C0A5YNXLP6C`) after the fixed cutoff `1794776237.000000` use
`!repo`, bounded `!check` and `!checks` through the existing task operations.
A separate collector capability, one durable global attempt owner, encrypted
bounded logs and a durable thread outbox now connect committed-source export to
trusted execution evidence. Restart/lost-ack recovery cannot silently execute an
uncertain attempt again; cleanup-only reconciliation preserves its original
result. Proven benign control history permits fresh binding without adopting
unknown history.

The exact-baseline `15a916a` ingress patch retains legacy DO/image/storage code.
It validates the real Slack signature and delegates through a service binding
to independent canary Worker/DO/R2 state. Old threads, including old test-channel
threads, retain their backend. Ownership remains fixed through drain. No
production seed archive, conversation history or old accounting state was copied.
The owner explicitly authorized reusing only the local OpenCode key in this
canary; `opencode/deepseek-v4.1-flash` was verified enabled without inference.

Final gates passed **600 Bun tests, 432 Worker tests**, full type/config/UI checks,
and four isolated legacy Worker ingress tests. A real local Worker/DO/R2 → native
Docker collector → thread outbox smoke passed one execution, exact completion
replay, ordinary-token refusal and second-runner idle. The real Cloudflare canary
then passed the same committed-source check, confirmed cleanup, one-attempt Slack
result delivery and checkpoint/cold restore preserving binding, base, HEAD/tree
and historical source digest. The original observation timeout during a stalled
Slack app lookup remains recorded: its queued/null-attempt request was warmed
and completed once, without another check authorization. Slack readback verified
the passing result and final instructions in the authorized thread.

The owner explicitly approved installing the frozen login collector service.
It is running, and a separate authorized check was claimed, executed, cleaned up
and delivered automatically. The checker requires this Mac and Docker to remain
available; uncertain attempts still require explicit reconciliation. Fresh public GitHub tasks and dependency-free Bun
checks are the supported canary scope. Working edits, baseline checks,
test/config review, private repositories, dependency setup, full coding-task
success and publication are unverified or unfinished. No model inference ran.
See [release receipts](evidence/slack-workspace-checks-2026-11-15.md) and
[operator usage](runbooks/workspace-check.md). G0/G1/G1-C/C0/PORT-G remain open;
this internal canary does not authorize broad retained-data cutover.

**Post-canary credential repair — DONE FOR THE AFFECTED CANARY (2026-11-15).**
A human Slack request exposed provider `401 api_key_expired`: the copied local
key was expired although model catalogue selection had passed. A dedicated key
with Models: Request only, expiring 2027-02-13, is now connected and saved in the
encrypted canary seed. Authenticated issuer access, a real provider request, a
fresh harness text reply and original-session provider execution passed. The
original-session probe generated only tool activity and ended interrupted; it
did not verify a public answer or Slack delivery. Setup now
rejects expired OpenCode keys against its authenticated issuer before mutation;
model-list enablement alone is not credential readiness.

The explicit per-thread ID/CAS repair preserves custom keys, session, history and
workspace binding; encrypted key recovery and checkpoints before/after rotation
protect retries. Cold preparation verifies the selected credential digest.
Pending repair fences admission and cleanup. The owner-approved $0.10 hold was
released with permanent null actual cost, not zero. An existing one-time usage
boundary covers only that approved historical failed turn; future unpriced
failures still need separately qualified recovery. The original session passed
cold restore and priced execution, ending idle with no hold or permission pending.
Its unknown-cost receipt and original history remain intact. The diagnostic
model used tools despite a no-tools request; its unexpected permission was
rejected and the same verification turn steered to finish. This is not a claim
of instruction adherence, a visible Slack answer or task success. The follow-up
response-delivery repair below preserves final delivery ownership after
accounting settles. The later workspace-first correction supersedes its
repository prerequisite. Its live Slack answer readback is verified independently.

Canary version `2c48080c-649c-47c0-90f0-d332f6727fde` passed **442 Worker tests**,
five issuer-validation tests and full typechecks. Existing-object adoption took
the platform's deferred rollout window; do not equate Worker upload completion
with DO code readiness. [Exact repair receipts](evidence/opencode-key-repair-2026-11-15.json).
Legacy routing/images and other threads' credentials were not changed;
G0/G1/G1-C/C0/PORT-G remain open.

**Slack answer delivery — DONE FOR THE INTERNAL CANARY (2026-11-15).**
The affected Callcaster turn contained eight assistant steps with no public text:
tools searched an unbound workspace, then execution was interrupted. No generated
answer was available for Slack to send. The earlier credential receipt establishes
provider execution and accounting, not a visible answer or coding-task success.
The initial repair added a repository prerequisite for canary prompts; the user
subsequently rejected that product policy. The workspace-first correction above
supersedes that prerequisite. Its historical guidance/readback receipt remains
accurate for that deployment, not the intended current workflow.

Two separate real-orchestration regressions exposed dropped replies: a Slack
failure after hold release lost its reservation-fenced retry, and accepted-turn
bookkeeping recovery retained a prior content-deduplication marker. Final public
text and its immutable Slack destination now have a durable delivery intent,
created before hold release, with independent job ownership, restart/unseal
rehydration and acknowledged chunk progress. Delivery retries never rerun provider
inference or usage settlement. A successful terminal run with no public text
produces an honest fallback. Lost Slack acknowledgements can repeat an
unacknowledged chunk. That canary bounded the outbox to 96 KiB per reply,
twenty pending replies and twenty recent acknowledgements. Exceeding a
delivery limit blocked settlement in that revision. The
[E17 repair](#slack-delivery-settlement) changes the oversized and full-outbox
paths.

The full **453 Worker tests**, full typechecks, configuration and diff checks
passed. A final one-line correction bounds failed send attempts as well as
successful sends; the expanded delivery regressions passed **9/9** afterward,
with Worker-test types rechecked. Canary version
`54df8cc6-8036-4c56-bd7f-31af45affe8e` preserves the frozen runtime image and legacy
resources. A quiescent rollout used a 30-second deferred DO update. The original
unbound thread's guidance was read back with its session preserved and no model
admission. Both a pre-deploy and a post-deploy real `opencode/deepseek-v4.1-flash`
answer were read back from Slack in the same bound verification thread; the
post-deploy answer is a distinct new assistant/message with prior history
preserved. Each used one step and no tools, with a released hold. Combined model
verification cost was **$0.00139366**. [Visible post-deploy reply](https://teamnatelib.slack.com/archives/C0A5YNXLP6C/p1794783417771519?thread_ts=1794783182.886909&cid=C0A5YNXLP6C),
[diagnosis and verification](evidence/slack-reply-delivery-2026-11-15.json).
Callcaster has not been attached or worked on; private repository support remains
outside the qualified public-repository canary. Product gates remain open.

**R2-9.2 earlier direct-CLI increment — HISTORICAL LOCAL RECEIPT (2026-11-15).**
The later Slack/service-collector canary above extends this scope. At this earlier
checkpoint, immutable authorized check intent and encrypted
raw-object source export now feed an owned offline checker image and external
operator collector. New exports borrow an already warm, verified, idle workspace
without ordinary runtime preparation, checkpointing or idle renewal. Frozen
sources/status remain cold-readable. The collector owns credentials, journaling,
bounded logs, observed exit/timeout/OOM and confirmed cleanup outside the test
container. It records committed input identity and before/after HEAD freshness;
working-tree changes remain unverified. Existing output never triggers a rerun.
The service records `checksNotRun`; execution evidence has local-operator
provenance, with no caller-result upload or server-authenticated completion.
Final checks: **562 Bun and 409 Worker tests**, full type/config/UI gates and a
six-case real Linux control-export/CLI/checker smoke passed. Native arm64 checker
qualification retained the 512 MiB cap; emulated amd64 startup OOM receipts and
the metadata/proxy diagnosis remain visible. See
[evidence and exact source/image receipts](evidence/workspace-checks-2026-11-15.md)
and [usage/limits](runbooks/workspace-check.md). The smoke used a synthetic public
API fixture; production Worker behavior was separately tested. Baseline/check-
config comparison, service-authenticated completion, dependency setup, deployed
qualification and G0/G1/G1-C/C0/PORT-G remain open. No model inference occurred.

**R2-9.1 earlier public repository binding increment — HISTORICAL LOCAL RECEIPT
(2026-11-15).** The later canary above adds deployed public-binding/restore proof. Authenticated intent-only GET/PUT and a reference
CLI select a fresh task's repository, base and working branch. The controller
persists the binding before checkout and acknowledges the actual base commit
before session/provider dispatch. Identical retries retain identity; conflicting
checkouts are refused. Root-protected receipts and matching controller state
verify cold restore; account seeds exclude/reject task binding metadata.
The final gate passed **530 Bun and 394 Worker tests**, all typechecks,
configuration validation and UI build. The rebuilt Linux image passed public
clone, immutable base after a working commit, conflict refusal, split cold
restore and tampered-mirror rejection without model execution. See the
[evidence and exact image/source identities](evidence/workspace-repository-2026-11-15.md)
and [usage/limits](runbooks/workspace-repository.md).
This opt-in path supports fresh public GitHub tasks; existing unbound workspaces
retain their legacy behavior. Uncertain copies remain blocked, with no repair/
rebind endpoint. Private credentials, setup/check execution, review/publication,
deployed qualification and G0/G1/G1-C/C0/PORT-G remain open.

**Read-only preflight increment — DONE locally; captured image sequential smoke
passed, release qualification pending (2026-11-15).** A portable inspector, public passive GET endpoint and
local/remote CLI now report repo HEAD/branch, available tools, project metadata
and approval-required suggestions. Setup/checks remain `not_run`; working-tree
changes are explicitly unknown because Git filters can execute code. Cold API
inspection returns 409 without starting the runtime, touching admission or
renewing idle time. [Usage and limits](runbooks/workspace-preflight.md),
[verification/remaining boundary](evidence/workspace-preflight-2026-11-15.md).
The [image retry and memory diagnosis](evidence/workspace-preflight-image-2026-11-15.md)
retain the original failure and subsequent complete sequential pass. This is
local amd64 emulation evidence, not simultaneous-load or Cloudflare storage
qualification; later source changes require a new image receipt.
The preflight inspector itself does not implement setup execution, trusted checks,
review/revision or publication, and closes no G0/G1/G1-C/C0 gate.

User outcome: **choose repo → choose base branch → create working branch → make
and test changes → publish draft PR → receive URL**. Implement the smallest
supported GitHub workflow before external pilots. Design, fixtures and contract
work can start alongside earlier waves. Production credential-bearing
publication depends on C0, R0-15, G1 and G1-C.

The opt-in binding snapshots legacy repository defaults once. Isolated hosted
runs verified revision on public and private drafts, managed private publication,
and private sync with a fresh exact-tree check after restart. The remaining work
includes deployed patch handoff, live Slack invocation, and production
credential and tenancy enforcement. See the evidence and acceptance in §5.7.

Deliver in these bounded slices:

1. **Workspace repository binding.** Accept an authorized GitHub repository and
   base branch per workspace, resolve and retain the base commit, and check out
   that identity into a fresh `/workspace`. Global settings may supply defaults;
   changing them must not switch another workspace's repo. Bind the repository,
   base and working branch to durable workspace state. Refuse a conflicting
   existing checkout before mutation. Fetch additional history only when needed
   for the supported task or comparison.
2. **Branch, changes and checks.** Create a new working branch, use the existing
   OpenCode turn/accounting engine for edits and tests, and record the resulting
   commit SHA plus check commands and pass/fail/skipped results. Preserve `.git`,
   workspace files and that binding across checkpoint/cold restore. A skipped or
   failed check must never be reported as passing.
3. **Scoped publication.** Use trusted service operations for authenticated
   clone/fetch/push and GitHub draft-PR creation through the R1-7 credential
   boundary. Repository-controlled code must not obtain tokens through files,
   environment, argv, Git config, logs, checkpoints or internal APIs. Enforce
   repository and new-branch scope, revocation and explicit publication authority
   at the service; permission-pattern strings do not supply that boundary.
   Return the repository, branch, commit SHA, draft-PR number and URL.
4. **Recovery and caller parity.** Persist publication intent/status before
   external writes. After a lost push/PR acknowledgement, reconcile the remote
   branch/commit and PR before retrying; return an existing matching PR rather
   than creating another. Unknown publication stays visible; no automatic prompt
   resend, force-push or broader repository fallback. Expose credential-free
   progress, checks, failures and the final PR URL through public HTTP/status/SSE,
   the reference client and Slack without duplicating execution/accounting.

Acceptance: deployed end-to-end runs on dedicated authorized public and private
test repos, using only public caller contracts; correct repo/base/branch and
resulting commit/PR URL verified; checkpoint/restore preserves the checkout;
lost push and PR responses do not duplicate publication; revoked credentials,
cross-repo requests, branch/base conflicts and insufficient permissions fail
visibly without overwriting unrelated work. Include repository-controlled
credential probes from R1-7, and record all attempts and check results. Local
fixtures alone do not close this slice or a product gate.

Initial scope is same-repository branches and draft PRs. Merging, force-push,
fork/cross-repository publication and a full Git review editor remain deferred.
[Work](../web/workspace/work-review-changes.tsx) can inspect the bounded
committed diff for the selected revision.

**W4 — efficiency stays evidence-led.**
Keep the 1 vCPU / 2 GiB / 8 GB shape and 300 s idle window until SL-1.2/1.5
evidence says otherwise. Do not re-open the 30 s default; R3-6 is per-tenant
configurability, not the product default. Treat the Computer spike as a bounded
experiment behind C0, SL-A and SL-6.1, with the current container path retained as
fallback. No WASM/AgentOS rewrite, no stow POSIX shim, no snapshot-first recovery.

<a id="current-product-sequence"></a>
### 5.3 Current product sequence — 2026-12-12

Follow the [delivery order](#product-work-order) and track current assignments
in the [live work register](../TODO.md). The packets below use existing IDs.
§5.1 retains foundation dependencies, §5.6 owns PORT acceptance,
and §5.7 retains the detailed workflow scenarios. Owners below are responsible
roles, not new assignments to people. Independent local preparation can proceed
while a hosted scenario is on hold. This reconciliation authorizes no deployment,
credential loading, message, publication, paid run or resumption of held work.

**Pre-alpha iteration.** Work from the current branch. Run focused checks for
the change and use native smoke when work affects image startup, the runtime or
workspace recovery. Record what ran so a failure can be reproduced. Reserve
release freezes and staged upgrade and rollback rehearsals for wider rollout
or changes that migrate retained user state.

<a id="delegated-work-review"></a>
**Delegated work review · 12 December 2026**

**Decision.** Follow the [current order](#product-work-order) and the
[gate ledger](#current-gate-ledger). The integrated competitive and engineering
review supplies a candidate test for the existing contract. Can a small
engineering team delegate work, close its client and recover independently
checked changes, decisions and costs from another client? CHS can supply the
trusted internal case. External validation belongs to G2.

The approved build starts with a [local zero-spend rehearsal](../integrations/harness/objective-pilot.md).
Product and the Chief of Staff decide whether to fund hosted execution of
the [bounded exercise](#delegated-work-exercise), approve limits and freeze
pilot targets. The Engineering Manager coordinates owners and a separate
reviewer on the integrated revision. The proposed twelve weeks, staffing,
priority labels and sprint list confer no delivery dates, assignments or
authority for experiments. [Package and review decisions](#integrated-review-map)
map to existing work. The non-goals in §9, decisions in §10 and gate status stand.

<a id="single-agent-acceptance"></a>
**User direction · 12 December 2026.** Product and UX own the one-agent
journey. Independent QA should exercise it with coordination unavailable
and again with it available but untouched.

- Complete onboarding, choose a provider, set limits and run a repository-free
  task. Answer a question or approval, disconnect, reopen the same work and
  recover after interruption. Verify the original turn, decisions and cost.
- Bind a repository, edit, run checks and inspect the exact change. Download
  a patch without a publishing credential. Exercise explicit draft publication
  against local fixtures while hosted publication is on hold. Preserve normal
  permission checks, confirmations, stop, restore and retry in both flows.
- Require no invitation, branch slot, second agent or extra collaboration
  grant. Verify ordinary submissions, retries, schedules, webhooks and
  reconnects produce no coordination prompts, dispatch calls, child sessions
  or charges for extra agents. Check actual tool permissions even when a
  model prompt recommends delegation.
- Separately, find the optional controls and request scoped branch work.
  Show the scope, agent count, budget, unknown costs and stop and review
  controls before dispatch. Verify only the requested assignments run.
  A failed worker cannot widen authority or replace a sibling branch.
  A later unrelated task starts solo.

This supersedes [the earlier default hypothesis](https://github.com/chester-hill-solutions/cf-opencode/pull/383).
The [matched trials](#delegated-work-measures) can inform the design of
user-requested collaboration. Engineering assignments still go through
the Engineering Manager.

Treat inferred overlap, suspected dependencies and estimated cost as advice.
Enforce explicit authorized prerequisites, identity, tenant and grant
scope, admission, accounting, provider and egress policy, exact base and
tree, and required proof. Fail closed on unknown authority or effects.
A changed input makes dependent
evidence stale, even without an import edge. Let the agent inspect, recheck
or regenerate. Require independent checks on the exact integrated revision
before acceptance. Keep one authoritative workspace per assignment, one
lifecycle and one accounting owner. No universal task graph, inferred
checkout exclusion, parallel scheduler or automatic publication.

<a id="objective-continuity"></a>
**Objective continuity · 12 December goal document.** The operator should
be able to leave and later verify what happened, what it cost and which
result was accepted. This required test for WP-01, WP-08 and WP-12
uses [the existing owners](#integrated-review-map) and adds no release gate.

1. Give one agent a task with versioned intent, limits and acceptance
   criteria. Close the initiating client while a decision is pending.
   Replace the runtime, then reopen the same objective from another
   qualified client. Recheck identity, workspace, agent and grants before
   live reads or actions. Deny revoked access. For an authorized user,
   recover the pending request under the original turn and usage owner
   without resubmission or duplicate effects.
2. In Work, lead with the decision or blocker, its consequence and the next
   authorized action. Require the run owner's authorization to answer from
   another client. Confirm again if scope, target or reviewed content changed.
   Reconcile unconfirmed sends before retry. Show resource use, known spend,
   unsettled holds and missing costs separately.
3. Link each acceptance criterion to the exact result, check and input
   revisions. Distinguish stale or missing proof from failed checks. Keep
   the session, diff and receipts available for inspection. Show when
   offline evidence was verified. Keep receipts read-only and omit
   credentials, authorizing links and raw requests. Never infer progress
   percentages or permission to publish.
4. Verify continuity without the model's working context. The execution
   record retains approvals, effects and settlement. The objective retains
   intent, relevant messages and evidence. Defer institutional memory.
   When a decision changes, retain its provenance and the record that
   superseded it. A dormant agent needs no running job. Restoring history
   cannot restore authority or opt the user into coordination.

**Accountability across harnesses.** Aboiteau should turn open-ended agent
activity into work others can verify. Give an authorized reviewer who was
outside the session the Objective and its records. Without the original
harness, can they reconstruct the intent, authority, consequential actions,
unknowns, exact result and independent evidence? Can they identify who
accepted or refused it, why and what would invalidate that decision?
Keep routine use simple for one agent. Coordination stays optional.

<a id="objective-outcome-review"></a>
**Backlog · one-time outcome review.** Let a user opt in to one review
of a completed Objective at a time they choose after delivery. GitHub Connect
and the [current gates](#current-gate-ledger) take priority.

1. **Before work, check readiness.** Mirror the explicit
   [Inspect workspace](../web/workspace/work-readiness.tsx) action and
   dated summary. Today it only reads an already running workspace.
   Reuse the [work order fields](../web/workspace/work-order-fields.tsx)
   shared with the [Objective editor](../web/objective/goal-view.tsx).
   Ask only for missing details about the intended effect, relevant starting
   conditions, signs of success and when to look once. Agree on evidence,
   including qualitative observations, and where relevant its source,
   observation window, baseline, target and guardrails.
2. **At delivery, verify the result.** Preserve the independent decision,
   criteria and evidence for the exact revision or release. Acceptance
   does not establish later impact.
3. **After delivery, review impact.** Prefill the review from the agreed
   record and link the exact result. Compare observations with intent.
   Allow an inconclusive finding and explain uncertainty about causation.
   Record the reviewer, date, evidence, outcome, changed circumstances and
   follow-up choice separately. Keep the original acceptance intact.

A regression may prompt a proposal requiring fresh approval. The review starts
no monitoring, retries or new work and authorizes no spending, additional
access or policy changes.

<a id="objective-portability"></a>
**Portability and exit tests.** Use the [existing owners](#integrated-review-map)
and [delivery order](#product-work-order). Report the last demonstrated step
for each supported pairing. A link locates a record. A new authenticated
read proves access. Neither proves execution continued.

1. **Change harnesses (WP-01, WP-12, G1-C).** After binding the original turn,
   stop the first harness at a pending decision. Start another supported
   harness with no local state. Use the public contract to retrieve the
   Objective, resolve the decision once and finish the same work. Verify
   the outcome against the exact revision under WP-08.
2. **Change provider or model (WP-01, WP-09, PORT-7a).** Keep the harness
   fixed. Interrupt after an acknowledged effect. Show changes in access,
   rates and evidence coverage before consent. Replace the provider or
   model by explicit choice and complete the next authorized step under the
   same Objective. Record both configurations and reconcile charges against
   their respective rates. Test an unsupported replacement and an unsettled
   effect. Stop and explain the blocker before any unsafe retry. Changing
   settings and reading a saved plan proves only that the plan survived.
3. **Check both transitions.** Reauthorize the same owner, workspace and
   agent. Deny revoked or broader grants. Compare the Objective and revision,
   workspace head, decisions, receipts, outstanding holds and remaining
   budget before and after. Preserve original attribution. Reject stale
   approvals and prove no repeated effects or charges.
4. **Prove exit (WP-07, WP-08, PORT-G).** Verify a versioned, redacted export
   of the Objective, revision history, decisions, evidence and receipts
   offline. Restore the corresponding protected workspace checkpoint on a
   clean operator-owned host with access to the original service disabled.
   Compare hashes and provenance, detect corruption, then resume under
   freshly established local identity and grants. Export no credentials,
   authorizing links or reusable approvals. Record missing data and any
   required service dependency. Offline inspection alone proves no migration.

**Source checkpoint.** The goal review covers merged source through [#388](https://github.com/chester-hill-solutions/cf-opencode/pull/388).
The earlier review uses the [brief baseline at 167dc34, #377](https://github.com/chester-hill-solutions/cf-opencode/tree/167dc34ff69aa09aef0677ca150150a8f5d2e8e0)
and updates the [#344 mapping](https://github.com/chester-hill-solutions/cf-opencode/pull/344).
The earlier rehearsal baseline was [c556841](https://github.com/chester-hill-solutions/cf-opencode/tree/c556841f720f84403ecb6800ca1612221448d04d). The [December 12 serving
receipt](evidence/production-readiness-2026-12-12.md#serving-deployment)
recorded `0969aaac-e209-472c-a889-2264cafa2ece` before the latest changes.
The source checkpoint also includes [#380 at 0fca0a3](https://github.com/chester-hill-solutions/cf-opencode/tree/0fca0a342c137e17708847e0fc6408312b9633f3).
No current deployment, registry or production data was inspected for this update.
Separate merged source, deterministic fixtures, exact native artifacts, hosted
behavior and independent external use. Record environment, command, revision,
result and reviewer. Keep proposals and missing evidence explicit.

| Already available in source | What still needs proof |
| --- | --- |
| #296 offline checks, #330 startup context, #333 [harness setup](../integrations/harness/README.md), #334 [browser attachment](runbooks/agent-browser.md), #338 [MCP branch status](mcp-apps.md) and [#340 signed-in Chat](https://github.com/chester-hill-solutions/cf-opencode/pull/340) merged. | Reuse Work, Chat, the launcher, status card, CLI and original branch receipts. A status read or successful connection cannot certify runtime compatibility, task completion or independent installation. |
| #345–346 exercise cold Review, queue eviction and Slack continuation recovery. #347–351 and #357 supply the local [two-worker rehearsal](../integrations/harness/objective-pilot.md). Scoped MCP orders recover both original turns after restart and grant rotation. A cold mailbox delivers once. The checker rejects three stale observations before accepting the corrected combined revision. | Both orders are cancelled before execution. Deterministic Git fixtures supply the changes. Verify live incorporation, provider settlement, hosted restore and independent client use separately. Publication stays simulated. |
| #359–361, #363 and #369 support the [local OpenCode execution check](../integrations/harness/objective-pilot.md#run-both-edits-through-opencode). During an active handoff two runtimes perform scoped tool edits, reconnect and verify cold event replay. The independent checker rejects a stale input and accepts the combined tree against the actual handoff. | Both sessions replay after restart. The provider scripts the tools and replacement bytes. Aboiteau cancels the queued fixtures after the check. Hosted dispatch, paid recovery, credential isolation, live-model outcomes and remote publication remain unqualified. |
| #364 and #371 add the [local CLI and MCP adapter](../integrations/harness/objective-client.md). #366 adds [read-only receipt inspection](../web/objective/panel.tsx). | Reuse its private grant and retained receipts. Recovery by two processes on one trusted machine does not qualify independent hosted clients or general orchestration. |
| #365 and #368 add a [private repository broker rehearsal](provider-channel.md#private-repository-rehearsal). | The host adapter and synthetic tests establish no public isolated repository mode. A repository process can spend its scoped grant. Native interception, credential isolation and real billing remain open. |
| #372–377 cover [component reuse](design/component-audit.md), Chat, exact Review and publication eligibility. | Preserve revision-bound checks and patch download. Legacy global GitHub onboarding cannot provision the agent vault for Work. A scoped connection flow needs server authorization. No hosted publication is approved. |
| #380 and #381 add [browser approval fences](../test/browser-questions.test.ts) and [in-chat decisions](../web/chat/questions.tsx). #385–387 add [workspace permissions](../src/workspace-authorization.ts), account recovery and [scoped pricing](../src/request-pricing.ts). | Recheck access after interruption. Account recovery cannot establish objective recovery or approval authority. Provider rates alone cannot establish total cost. Independent public-API qualification remains open. |
| [#332 recovery drill](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49028039736) at `d404401` checked synthetic Stow identity, files, S3 data and metadata across Linux hosts after both restarts. Source builds preserved session events in both directions with `166432da`. Separate Worker fixtures retained the runtime through interrupted approval and usage settlement. | Repeat on the exact Worker and both proposed images, including optional components, before rollout. A killed sandbox with a paid request in flight remains unproved. [Recovery procedure](runbook.md#rehearse-recovery-on-a-different-host). |
| [#335 private agent broker](provider-channel.md#isolated-private-agent-runs) merged at `45f5170`. Its opt-in path requires a fresh repository-free run, a fixed model and native interception. | Keep it off pending native qualification. It cannot isolate the repository workers below. Ordinary Work and Slack retain their credential exposure. Keep the one-operator, trusted-repository boundary. |
| [Configuration](../wrangler.jsonc) at Git blob `18f240fa` pins base and evented to `sha256:86d9b9d79f00fcd5537900ddf6af86020681e9b01f080662a8afe240c027cfd9`. [#362](evidence/image-recovery-2026-12-12.md) checked source builds. Registry bytes, deployed configuration and serving identities remain unverified. #342 closed unmerged. [#343](https://github.com/chester-hill-solutions/cf-opencode/pull/343) was an earlier candidate. Automated image PRs can supersede one another. | Recheck the latest candidate and serving versions independently. Keep [pinned starts](runbook.md#prepare-and-recover-a-branch-in-work) disabled until both images qualify, old warm instances drain and a fresh checkout passes. Never silently follow a moving base. |

<a id="qualification-baselines"></a>
**Four qualification baselines.** Prepare the following under W0 and the
existing parallel tracks. These measurements belong to existing gates.
Before running one, freeze the source, actual serving and candidate
Worker versions, both image digests, redacted effective configuration,
authority, limits, failure cases and cleanup. Keep missing facts unknown.
Require the applicable operator approval before live tests, paid calls or
hosted changes. Start with G1. Measure loss and saturation before changing
storage, scheduling or capacity.

| Packet and existing scope | Accountable lead and independent reviewer | Receipt and decision |
| --- | --- | --- |
| Q1 · Credentials and egress · G1 | Security lead, reviewed by independent QA | Diagram credential reach and build a capability matrix for provider, Git, Vault, browser and MCP in each actual profile. Use synthetic canaries in native containers. Probe process and filesystem reach, outbound destinations, tenant isolation, wrong scope, revocation, resolver failure and archive or log leakage. Require no exposed upstream secret, unauthorized effect or cross-tenant access. Preserve all refusals and unknowns. Keep trusted teams and repositories only until qualified. |
| Q2 · Crash loss · G0 / PORT | Runtime lead, reviewed by Assurance | Interrupt before dispatch, mid-edit, at approval, after effect before acknowledgement, at settlement, during checkpoint and after simulated publication. Report capture age, lost files, bytes, tool operations and turns, replay cost, restore time and hold disposition. Separate workspace, control-plane and process recovery. Require no duplicate effects or silent loss. Set numeric recovery and loss targets from the baseline before qualification. |
| Q3 · Recovery economics · G0 / C0 | Evaluation lead, reviewed by independent QA | Freeze the [matched protocol](#delegated-work-measures). After explicit approval and an enforced provider spending ceiling, start with one unscripted recovery demonstration in a disposable trusted environment. Reproduce the exact check and receipt from another client. Review cost, safety and cleanup before requesting expansion. |
| Q4 · Saturation and fairness · G0 / G1 | Runtime lead, reviewed by independent QA | At 0.5×, 1×, 2× and 4× the recorded slot cap, compare burst and sustained loads for one and competing tenants. Include idle, approval-held, crashed and resumed workers. Report queue p50/p95/p99, time to usable runtime and completion, occupancy, lease age, fairness and abandonment. Reject cap bypass, unbounded waits and stranded leases. Agree latency targets after measurement. |

The Engineering Manager records one accountable person and one independent
reviewer for each deliverable before assignment. The proposed 45% isolation,
25% economics, 20% durability and 10% capacity split and first two weeks of
baseline work are planning inputs only. Gate ownership and sequence stand.

**Product discovery proposal.** Product leads, with independent review of
the evidence. Prepare an observation guide for five prospective design
partners. With separate outreach authorization, observe an existing job,
its interruption or handoff, current costs, installation barriers, willingness
to repeat and willingness to pay. Keep refusals and missing evidence.
Record each observed blocker, alternative and concrete repeat or payment
commitment. Separate interviews from G2 invitations, external execution
and verified demand. Build the commercial evidence packet around a reproducible
recovery demo, a matched report, independent installs and evidence of payment
when available. Label missing items. No fundraising target or outreach is
approved.

**Weekly decision packet.** Link exact source, images, configuration and gate
evidence. Report Q1–Q4 status, accepted outcomes and costs by arm, crash
loss, saturation, observations, spend, blocked decisions and the next test.
Separate observed results from assertions and unknowns. Escalate authority
violations, uncertain effects, scope or budget changes, competing priorities
and adverse results immediately. Hold expansion on a failed gate. Keep
bounded internal research within existing authority.

**Order and entry criteria**

1. **A · Existing correctness work.** Keep W0 first. Retain regressions for [E25–E27](evidence/code-assessment-2026-12-10.md)
   on the current revision. Recover cold Review without claiming fresh evidence,
   test lost replies below, at and beyond eviction after 200 newer keys, and
   continue the original Slack turn after credential verification and restart.
   Require the original receipt or an explicit recovery choice before new work.
   Preserve Now 1–3, including E19/E20, R1-7a before R1-7 and the independent
   hybrid PORT-4a/5b/7a track. Inventory callers, recovery and setup first.
2. **B · Conditional single recipient.** After the scoped identity and caller
   prerequisites, demonstrate one cold recipient, one deduplicated delivery and
   recovery by a second authorized client through the public contract.
   Reuse the local rehearsal. Require a recorded decision, known
   settlement or retained uncertainty, and explicit evidence gaps.
3. **C · Conditional integration.** Only after B and the required checker,
   isolation and base-commit support qualify in the test environment, consider
   the exercise below. Use controlled fixtures while hosted actions are held.
4. **D · Operate and measure.** Keep R0-1/R0-15 upgrade, restore and backout,
   [matched comparisons](#delegated-work-measures) and install qualification
   with their existing owners. PORT proceeds under its own gates. Broad W5
   expansion requires C0, G1 and G1-C. External execution waits for G0,
   G1 and G1-C. Retain the R2 dependencies for G2 and freeze installation
   and activation targets before recruiting pilots. G2 still requires five independent
   own-account teams, later repeat use, unaided upgrade and rollback/restore
   and a public-API repo-to-draft integration. G3 still requires demand.

<a id="delegated-work-exercise"></a>
**Proposed opt-in coordination exercise · R1-4, R2-9, G0/G1-C**

1. Run read-only setup diagnostics. From a supported client freeze the goal,
   base commit, policy, independent acceptance test and cost ceiling. Keep
   repository-free single tasks available. For this test only, choose two worker tasks and
   one dependent integration task. Start both workers at that exact commit in
   separate workspaces with one writer per tree, narrowed grants and atomic
   claims. Reject prerequisite cycles. A claim alone cannot unlock integration.
2. Submit through existing admission. Disconnect and redeliver one direct
   message during a cold restart. Recover the original task and turn IDs.
   Distinguish acceptance, delivery, harness incorporation and model consumption.
   Report context gaps without revealing withheld data. Show expired, blocked
   or budget-limited work.
3. Change a contract or data input without overlapping edits. Show which
   downstream result became stale and why. Bound transitive traversal even for
   cyclic evidence. Keep historical receipts and distinguish declarations,
   observations, missing inputs and verified checks. Refresh evidence for
   unchanged bytes without inventing a new revision. Limit regeneration by
   attempts and cost. Neither a declaration nor a disjoint diff proves correctness.
4. Hold integration on unresolved edit conflicts, failed explicit prerequisites
   or missing required proof. An inferred overlap alone cannot block checkout.
   Check the exact combined commit and tree in a separate integration workspace
   with an independent checker and sealed dependencies. Recover from a second
   authorized client, showing child receipts, current and historical evidence,
   risk, usage and pending decisions. Revoke an unused grant, cancel work and
   reconcile an uncertain dispatch without a second charge or hidden retry.
5. Use a simulated draft by default. Publication requires separate explicit
   human approval for the checked revision and a fresh remote-head comparison.
   Preserve one draft across retries and make changed revisions require fresh
   checks. Hosted publication remains on hold.

<a id="engineering-delivery-checkpoint"></a>
**Engineering delivery checkpoint, December 3.** The Chief of Staff owns
product decisions. The standing Engineering Manager owns the queue, reviews
the integrated changes and verifies delivery. Resume the manager from this
checkpoint if the current session is unavailable.

| Work packet | Owner and current work | Verification |
|---|---|---|
| Now 1, Slack workspace access | Engineering Manager, connector worker. The authorized patch [merged in #207](https://github.com/chester-hill-solutions/cf-opencode/pull/207) at `8123dc83`. | 1,007 Bun, 47 runtime and 776 Worker tests passed locally, along with config, typechecks and quality gates. [Exact-head Linux CI and native amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47164997210) passed. [Recorded rollout](#slack-workspace-access). |
| Now 4, E24 checker compatibility | Engineering Manager, checker worker. [PR #202](https://github.com/chester-hill-solutions/cf-opencode/pull/202) merged at `96663120`. | 7 focused tests cover omitted, null, empty and nonempty Docker command fields. [Exact-head CI and native amd64 container smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47158154078) passed. **DONE (evidence):** targeted native run at negotiated API 1.52 (Engine 29.10.1): `Config.Cmd` omitted at 1.52/1.57, checker receipt passed/exit 0/matched freshness/cleanup confirmed; no code change. [Evidence](evidence/now4-docker-api-152.md) · PR #233 at `8f25f61`. Limits: arm64 dind-in-VM; amd64 remains private Actions job. [Docker API change](https://docs.docker.com/reference/api/engine/version-history/#v152-api-changes). |
| Now 2, E19 and E20 | Engineering Manager, permissions workers. Work approval choices [merged in #203](https://github.com/chester-hill-solutions/cf-opencode/pull/203) at `bab1a9c9`. The shell guardrail [merged in #204](https://github.com/chester-hill-solutions/cf-opencode/pull/204) at `2bf5751b`. | E20 passed 13 UI tests, 19 Worker tests, synthetic Chromium and [exact-head CI and smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47158350435). E19 passed 12 pinned-parser tests, local gates and [exact-head CI and smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47159080172). [#142](https://github.com/chester-hill-solutions/cf-opencode/issues/142) still owns the remaining recovery evidence. Guardrail and Work-rendering implementations landed (#203/#204) with installed-evaluator and SSR regressions at `bbefb56`; #234 (`9f7289f`) added the quote-split deny floor, server-side persistent-approval fence, and grant-bound/limit Worker regressions; browser-local conformance fixture passes exact-choice/reconnect/stale cases (PR #236 at `3bfc515`). Remaining exit evidence: hosted full-stack browser conformance, Slack scoped-choice parity, native R1-7 traversal matrix. `find *` remains in DEFAULT_ALLOW per user decision 2026-12-07 (revisit only with native R1-7 evidence). G1 stays open. |
| Now 3, native collector | Engineering Manager, native worker. [PR #210](https://github.com/chester-hill-solutions/cf-opencode/pull/210) merged at `c5d0aa65`. Standalone admission accepts an explicit path-scoped writer grant when the trusted host configures the collector. | The macOS ARM64 product episode recovered the same job after a lost proof acknowledgement, verified one QEMU launch and stop, published the result to Stow, and kept the final reply and usage retirement on the original turn. The final Linux control started zero task VMs. All 252 receipt source hashes matched the PR tree. [Exact-head CI and native amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47186709791) passed. |
| Next 1, repo-to-draft fixture | Engineering Manager, Slack workflow worker. [PR #209](https://github.com/chester-hill-solutions/cf-opencode/pull/209) merged at `d8e2867a` and covers signed intake, recovery, the settlement guard, one draft and one revised head. | The synthetic Slack and GitHub episode recovers the original turn after a lost acknowledgement, checks both exact commits and trees, and marks the first check historical. Signed redelivery preserves the draft and the two expected branch pushes. 58 focused tests passed locally. [Exact-head CI and native amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47183761535) passed. |
| Next 2, delivery and recovery | Engineering Manager, recovery and connector workers. Question retries [merged in #205](https://github.com/chester-hill-solutions/cf-opencode/pull/205). Slack Markdown delivery [merged in #216](https://github.com/chester-hill-solutions/cf-opencode/pull/216) and passed the production checks. | Chromium verified question recovery and queue visibility. Hosted Work verified #148. Production Slack verified approval in place, 35 ordered Markdown segments, queued successor progress and one above-limit Work notice. A separate hosted controller restart verified approval replay with signed fixtures. [Hosted #148 verification](#hosted-148-verification) · [Hosted Slack receipt](evidence/workspace-slack-hosted-2026-12-03.md) · [E17](#slack-delivery-settlement). |
| Next 3, portable caller recovery | Engineering Manager, CLI and hosted Work maintainers. The isolated hosted CLI-to-Work run passed using a synthetic issue and real OpenCode. | A controller restart and stale cursor preserved the exact turn and approval. One browser refresh restored the approval controls. Chrome, HTTP and MCP read the same settled reply. [Hosted receipt](evidence/workspace-cli-work-recovery-2026-12-03.md). |
| Next 4, actions in Slack | Engineering Manager, Slack and Review maintainers. The first `!review` slice merged at `39baeeb8`. It reads the existing Work Review and retained publication status in authorized workspace threads. [PR #218](https://github.com/chester-hill-solutions/cf-opencode/pull/218). | The signed fixture verified exact revision and check status, a cold read with no runtime wake, authorization fences and one reply after intake mailbox eviction and redelivery. CI and native smoke passed on the PR and `main`. Saved-rule Slack delivery and shared `!review` activation have landed (PR #237 at `81c516a`): opt-in at save behind the destination fence, one notice per queued/blocked/skipped receipt over the reply-delivery job after re-verification, delivery state on the Work receipt; `!review` active on `SLACK_ALLOWED_CHANNELS`, publish/repo/check canary-only. GitHub revision evidence (R2-9.8b) and hosted delivery remain open. [Main checks](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47262470622) · [Slack review](#actions-in-team-tools). |

This delivery pass prioritized the long-turn recovery rehearsal in
[#148](https://github.com/chester-hill-solutions/cf-opencode/issues/148),
along with portable Work recovery and standalone native interruption before
the machine result is durable.

A signed local [#148](https://github.com/chester-hill-solutions/cf-opencode/issues/148)
rehearsal reproduced a false settlement pause on an overdue turn with recent
tool activity. The fix keeps the overdue indicator and treats the turn as
active while owned tool activity is fresh. The same rehearsal recovered the
pending approval after a runtime outage and applied a signed Slack callback.
After a committed usage response was lost, retry preserved one usage source,
retired the original reservation once and admitted the queued successor.
Slack received a single final reply.

[PR #212](https://github.com/chester-hill-solutions/cf-opencode/pull/212)
merged the #148 fix and portable Work fixture at `3287547d`. The combined
checkout passed 53 Worker tests, typecheck, the quality gate and the CLI/MCP
smoke. [Exact-head CI and amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47205251057)
passed. The Engineering Manager completed the [#148 hosted rehearsal](#hosted-148-verification)
on a dedicated Cloudflare Worker with the matching OpenCode image.

The December 3 [E17 oversized Slack reply](#slack-delivery-settlement)
and [Slack approval click](#dispatch-friction) ran in Team Nate's private
`#code-chat`. The local preflight
passed 31 focused Worker tests on `eb43dfac`. A separate local run drained all
26 ordered chunks of the exact-size synthetic reply and verified one fallback
for the oversized UTF-8 reply. On the live bot, Slack posted one oversized
fallback and then delivered the queued successor. The live approval click
cleared the pending request, updated the original card and settled the same
Work turn. The card stayed updated when the Slack thread reopened. The
synthetic callback replay check passed locally.
[Hosted Slack receipt](evidence/workspace-slack-hosted-2026-12-03.md).

The portable fixture at `7d975882` passed two local runs against a bundled
Worker with persisted SQLite and a synthetic GitHub issue. The CLI produced a
Work link for the exact turn. After Worker restart, a separately authenticated
MCP client recovered the same session, answered its pending approval once and
read the retained, settled reply. CLI replay returned the original turn with
one prompt dispatch. The browser smoke also passed eight local cases.

[PR #214](https://github.com/chester-hill-solutions/cf-opencode/pull/214)
merged native interruption handling at `eb43dfac`. The macOS ARM64 fixture
stopped the collector runner and reopened standalone admission while its one
QEMU VM was still running. Reopen attempted recovery for the same request.
With no verified result, the outcome stayed `unknown`, the Stow head stayed
fixed and the original reservation remained held. The fixture cleaned up its
own VM. A focused test verifies that a later authentic proof can resume
publication for that same claim. The ordinary standalone control started zero
task VMs on the same source tree. [Exact-head CI and amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47207224275)
passed.

The combined `eb43dfac` tree passed [main CI and amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47208408960/attempts/2)
after retrying an existing Slack intake test race. The [image workflow](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47208409006)
passed and opened [digest PR #215](https://github.com/chester-hill-solutions/cf-opencode/pull/215),
which has since closed, superseded by later image repins. The two test-only fixture guards were verified locally
and kept in `6dda319f`.

Routine merges require checks on the current pull request head and the
repository's review and branch rules. The Engineering Manager checks the
resulting default-branch run. Hosted rehearsals, production changes and
wider access require their own authorization.

[Checker main CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47159472122)
and [Work approval main CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47159759251)
passed. The shell guardrail passed [main CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47161593221)
and [image CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47161593361).
The bounded Work retry also passed [main CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47162455221).
Slack workspace access passed [main CI and native amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47166386947)
and [image CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47166386697).
The generated [image digest PR #208](https://github.com/chester-hill-solutions/cf-opencode/pull/208)
has since closed, superseded by later image repins.

The revised Slack workflow passed [main CI and native amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47184969267/attempts/3)
after retries for two existing Worker test failures. The combined `c5d0aa65`
tree passed [main CI and native amd64 smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47187886572)
on its first attempt. The matching [image workflow](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47187886571)
passed and opened [image digest PR #211](https://github.com/chester-hill-solutions/cf-opencode/pull/211),
which has since closed, superseded by later image repins.

The native fixture uses the existing scoped grant, same-session coordinator
and private collector. It reopens the host after the machine result is durable
and before the host accepts the proof. Recovery verifies the same launch and
result files before publishing to Stow. The `8123dc83` control passed on macOS
and in an isolated Linux ARM64 container. Both control runs retained one turn
and recovered one usage settlement after losing its acknowledgement, with
zero task VM starts.

The user scoped this pass to Aboiteau. Delegated CallCaster exports remain
eligible for local recovery fixtures. The provider grant and any live
export are deferred. [CallCaster #3870](https://github.com/chester-hill-solutions/callcaster/issues/3870)
tracks the provider work.

**Recorded baseline.** Isolated hosted runs verified Work and CLI progress
after restart, the first Slack stop while reconnecting, queue and hold
preservation, the stop-card update, and one final reply from the successor.
Daily runs admitted one due report after restart and both Work and Codex read
it. The CLI fixture retained a queued Markdown request's model across restart
and a default change. Signed PR webhook ingress and redelivery passed on both
fixtures. Approved feedback dispatch completed once on label delivery and
returned the original turn on replay. [Actionable Status](evidence/workspace-actionable-status-live-2026-11-23.md) ·
[First stop](evidence/workspace-stop-reconnect-live-2026-11-23.md) ·
[Slack final reply](evidence/workspace-slack-final-reply-live-2026-11-23.md) ·
[Daily run](evidence/workspace-daily-run-codex-live-2026-11-23.md) ·
[CLI submission](#cli-work-submission) · [Automation evidence](#agent-automations).

**Last combined local gate.** On December 2 the reconciled candidate
(`ec47550`, merge of current main) passed the combined gate with all 1,737
tests, including per-turn VM usage accounting, revoked writer recovery,
importer setup, native write grants, private Git import, scoped file access
and automatic standalone wake processing. The four public native-writer
workflows have a separate machine-start record below. On December 3,
`d47364ef` passed the combined local gate and native amd64 image and
composite-workspace checks.
[December 2 combined gate](evidence/hybrid-local-gate-2026-12-02.json) ·
[December 3 assessment](evidence/code-assessment-2026-12-03.md).

<a id="product-work-order"></a>
**Delivery order · user direction, 12 December 2026.** Preserve packet
labels below for tracing owners and dependencies. This order governs work.
The [harness review](evidence/harness-decisions-2026-12-12.md) supplies
counterexamples to test. It separates stopping, acceptance and later impact.

**P0 · Bind intent to accountable execution.** WP-01, WP-04, WP-08 and
WP-09 own the first complete path. Keep [G0, G1 and G1-C](#current-gate-ledger)
open until their completion, isolation and public caller tests pass.

1. Bind the exact reviewed Objective revision, creator, owner, workspace,
   agent, permissions, target and enforceable limit to one authorized turn.
   Refuse stale or missing authority and budgets that cannot be enforced.
   Retain identity, policy and history while idle. Wake only on an authorized
   trigger. No agent requires an always-running container.
2. Follow approvals, effects, holds and settlement through loss of a reply.
   Reconcile against the original turn before any retry. Fail closed if a
   required receipt cannot be persisted. Keep failed attempts and unknown
   costs visible.
3. Have an independent check or authorized independent reviewer assess each
   criterion on the exact inputs and result. Record acceptance or refusal,
   actor, rationale, coverage and what invalidates it. The executing model
   cannot accept its own work. Missing or stale proof blocks acceptance.
   A changed revision requires new evidence. Verify
   [reconstruction from outside the session](#objective-continuity).
4. Apply [privacy by design](#customer-held-data) to every step, including
   trace storage, export and the separately gated zero-content path.

<a id="objective-priority"></a>
**Priority reconciliation · 18 December 2026.** The next proof is one
private coding Objective whose result can be judged without the original
agent. The [A01–A15 review](evidence/objective-portability.md#objective-authority-review-2026-12-17)
finds separate working pieces and merged local receipts, not one passing
episode. Use the order below within the existing P0–P3 priorities. The “Now”
packet names are historical identifiers, not a competing queue. No release or
qualification gate changes. The [sovereignty exit map](sovereignty-exit-map.md#ordered-exit-sequence)
remains the inventory and ordering reference for the PORT exit; this order
does not replace its hard gates.

| Order and accountable owner | Consolidated work and exit test |
| --- | --- |
| P0 first · WP-01 + Workspace | Extend [#695](https://github.com/chester-hill-solutions/cf-opencode/issues/695) recovery with [#464](https://github.com/chester-hill-solutions/cf-opencode/issues/464) and [#485](https://github.com/chester-hill-solutions/cf-opencode/issues/485) evidence. Bind the approved revision to the original turn, operation, Stow parent and selected revision, and independently reconstructed Git base, tree and patch digest. Reopen after lost acknowledgement and head movement. Refuse a substituted revision even when bytes match. The local #695 joined Stow/Git proof and #464/#485 locked-owner receipts advance A01–04 but are not one deployed, authoritative episode. |
| P0 in parallel · WP-04 + Control Plane | Use [#134](https://github.com/chester-hill-solutions/cf-opencode/issues/134) for delegated identity, [#463](https://github.com/chester-hill-solutions/cf-opencode/issues/463) for late effects, [#467](https://github.com/chester-hill-solutions/cf-opencode/issues/467) for broker enforcement and [#459](https://github.com/chester-hill-solutions/cf-opencode/issues/459) for settlement. Record who directed, authorized and executed the operation, the policy revision and placement, and denial at the effect boundary. Require zero unauthorized writes or sends and reconcile the original hold across restart, cancellation and tenant changes. Reconcile every attempt including failures, retain unknown liabilities and reject duplicate charges. The controller stop fence is partial; raw runtime callbacks, already-sent effects and a durable cross-process generation remain open. A05–07, A11, A14. |
| P0 decision · WP-08 + WP-09 | Use WP-08-PROOF and WP-08-CODE for **independent coding acceptance**, distinct from #695 read-only recovery and later optional outcome review. Exercise one authorized acceptance and one refusal against pinned criteria and exact bytes. A failed or missing criterion, self-approval, changed evidence or revoked verifier must prevent acceptance. Preserve prior decisions as historical. A09–10, A13. |
| P1 · Evaluation + Portability | Use G0 and [#476](https://github.com/chester-hill-solutions/cf-opencode/issues/476) for comparative cost per accepted outcome and authorized offline verification (A11–12). Use WP-12-SWAP for model replacement (A08), then assess one independent executor (A15). [#483](https://github.com/chester-hill-solutions/cf-opencode/issues/483) and #134 supply prerequisites, not permission to resume stopped work. Keep these distinct from two-host parity (#477), full exit (#478) and the local #455 custody/#476–#478 fixtures; the [sovereignty exit map](sovereignty-exit-map.md) owns PORT ordering and gates. |
| Later · existing owners | Preserve required PORT safety, installation and matched qualification work. Do not make backend ranking (#488), memory expansion (#454), broader dispatch (#487) or administration prerequisites for the first private proof. Keep optional expansion behind demand and existing gates; #456 authority, #455 custody, #452/#459 fencing, #475 activation and #481 parity holds remain in force. |

**One synthetic episode, not a new task engine.** Start with the #532
single-claim rule and #695 retained-source checker. Kill runtime A after an
acknowledged change. Recover by ID as an authorized reader with no local
state; do not send another prompt. Verify after a competing write and a
lost reply. Keep uncertain effects unresolved and costs held. Independently
authorize the verifier and inspect the exported result after removing the
runtime. The reader may disclose only authorized evidence, never credentials.

**Successor decision required.** The proposed Agent B execution conflicts
with today's single attempt across all revisions. Read-only recovery may
proceed now. Before any second effect, separately review a versioned
successor claim under the same Objective: distinct attempt ID, explicit
consent, no wider scope, unchanged criteria and policy for this test, a
separate reservation and no replay of the first effect. A changed policy
requires new review. Do not relax v1, impersonate the creator, or infer a
new grant from a model change. Hold the harness fixed for A08. For A15 hold the model, task, policy and
criteria fixed. Require an independent executor, not a different OpenCode
host or client. Select an adapter only after WP-12 caller conformance,
license and maintenance review. Refuse unsupported capabilities before dispatch.

**Evidence for each A-ID.** Record source revision, command, fixture and
build identity, tenant scope, Objective ID and revision, criteria digest,
attempt and predecessor, actor and grant/policy versions, operation and
observed effect count, workspace versions, expected and actual results,
and redacted receipt references with hashes where supported. Include known,
held and unknown cost per attempt, verifier identity and authority, decision,
coverage, rationale and supersession. Verify provenance independently of
hashes. Report absent fields, skips, simulations and failed assertions.
A mocked enforcement boundary or unrelated receipt cannot pass the
corresponding gate. Preserve the existing [privacy limits](#customer-held-data)
and [release gates](#current-gate-ledger).

**First text exercise.** Authorize one bounded private text response on the
reviewed revision with the selected provider and model. Explain the limits
before consent. This profile offers no tools, repository access, publication,
mid-response stop or retry. Have a human review the exact response against
the criteria and give a reason. Reject a changed response or stale decision.
Keep earlier verdicts historical. A text verdict cannot verify an external
effect, a code change or a release.

**Evidence through #432.** The [Work rehearsal](../scripts/smoke-objective-contract.ts)
reopens a saved plan through fresh sign-in after restart. A CLI link locates
it. The [configuration change test](evidence/objective-portability.md) preserves
the plan. The [decision record](objectives.md) binds one owner-authorized
text attempt and human verdict (#422, #423). [Portable review](evidence/objective-portable-proof.md)
is offline. The [private coding rehearsal](../scripts/repository-runtime/README.md)
exercises a local edit, stop and restart with scripted inference (#427, #431,
#432). Independent acceptance of coding effects and hosted qualification remain
open. [GitHub Connect in #414](github-app.md)
checks metadata for one selected repository. It grants no checkout, code
access, execution, push or publication authority.

**P1 · Make one agent sufficient and prove interoperability.** Product and UX
with WP-07 and WP-12 own the [unaided path](#single-agent-acceptance).
Preserve it throughout P0. Exercise [independent continuation](#objective-portability)
via the public API with the same lifecycle and ledger. Verify direct reads
with scoped consent and denial after revocation. For Slack require personal
binding and current channel access. Keep private details out of public threads.

**P2 · Qualify optional extensions.** WP-01 and WP-08 own the
[one-time review](#objective-outcome-review). Treat a maintained goal as
a separate opt-in with bounded triggers, expiry, stop and renewed consent
for changes. Test that a review never activates it. WP-09 and PORT retain
native support and require [hybrid evidence](#hybrid-qualification-review)
and release review before any profile defaults to light execution.

**P3 · Expand only on demonstrated demand.** Product and Ecosystem use
G2 and G3 evidence before expanding organization-wide features. Keep
coordination [strictly opt-in](#single-agent-acceptance). Existing safety,
recovery and qualification commitments continue.

| Packet label | Work packet and existing owner | Deliverable and dependency | Exit evidence |
|---|---|---|---|
| **Now 1** | **Continue Slack work after granting workspace access — E27, R1-4b/c, R1-7, R2-9.8; connector + runtime maintainers** | Accept an ordinary Slack request about a named workspace. Ask for access in the originating thread as needed, collect the key in the browser, verify it and continue the same turn. Add delegated sign-in for operations that require a user session. | Following credential submission and eviction, the verified key wakes exactly one continuation on the original turn and OpenCode session. Reproduce consistently in the full Workers suite and verify the hosted restart scenario when qualified. [Slack workspace access](#slack-workspace-access). |
| **Now 2** | **Align permission behavior — E19/E20 / R1-7a/7, R1-4b/c, #142; security + caller maintainers** | Repair workspace secret-file shell guardrails and expose the existing scoped decisions in Work. Preserve the deny floor, server-owned grants and current public routes. | Installed-parser/evaluator regressions plus rendered/browser and Worker conformance; exact expected choices, protected-file denial, ownership, expiry, audited use and reconnect. G1 stays open. |
| **Now 3** | **Qualify the hybrid path before native-first expansion — PORT-5b/4a/7a; runtime + storage maintainers** | The authenticated edit, host restart, one dedicated VM check and return to Stow now pass locally. An operator-dispatched VM writer also passed against a concurrent public editor, and standalone Stow preserved the same Git tree across five forced process stops. The public repository selector leads to a verified private Git import and CodeMode edit with zero task VMs. A public message can now grant one native writer exact paths. Revocation before claim prevented launch, and revocation during execution discarded the guest changes and released a subsequent lightweight edit. Revocation after a lost Stow reservation reply now releases an unissued writer and lets editing continue. The importer provisions a private scope from the repository selection. Turn receipts now report confirmed VM starts and active milliseconds. The standalone installer now starts the pinned Stow service, pairs it with the selected workspace and serves file tools through the same private peer. Standalone OpenCode recovered the edit receipt on macOS and Linux. The macOS product route replayed one turn and settled a lost usage acknowledgement once. The product route and automatic wake processing now pass on standalone Linux and macOS. The standalone native collector now passes local recovery after a lost proof acknowledgement. Qualify interrupted machine ownership, pricing, whole-system installation, upgrade and rollback. Freeze matched run manifests before the comparative measurements. | No VM starts for supported light tasks; same session/turn and one authoritative workspace revision across restart/escalation/return; durable effect/job receipts and explicit interrupted-program recovery. Full interpreter resume follows under R0-24. [Hybrid handoffs](#hybrid-execution). |
| **Now 4** | **Exact-commit checker compatibility — E24 / R2-9.2** | Complete for omitted, null and empty Docker command fields. | [Docker API 1.52 evidence](evidence/now4-docker-api-152.md). Continue the native amd64 smoke in CI. |
| **Next 1** | **Exercise one repo-to-draft-PR workflow locally — R2-9; repository + connector maintainers** | Completed in [PR #209](https://github.com/chester-hill-solutions/cf-opencode/pull/209) with synthetic Slack and GitHub fixtures. | Signed retry retains the original turn. One revision updates the same draft, preserves the historical check and produces a current check for the revised commit and tree. [Repository handoff](#reviewed-repository-handoff). |
| **Next 2** | **Verify targeted Slack delivery and recovery — E17, #148, R1-4b/c/e, R0-21/22; connector + operator** | Hosted #148 and the production Slack Markdown delivery checks passed. The live Slack approval click and isolated hosted controller restart used separate runs. | Production evidence covers ordered formatted segments, the complete original reply in Work, one accounting retirement, successor progress and one above-limit notice. The restart used signed Slack fixtures and real OpenCode. [Hosted #148 verification](#hosted-148-verification) · [Hosted Slack receipt](evidence/workspace-slack-hosted-2026-12-03.md) · [E17](#slack-delivery-settlement). |
| **Conditional** | **Complete repository handoff — E13–E16, E25, R2-9; repository + connector maintainers** | **Hosted publication remains on hold.** Continue local signed-intake, Work and Slack fixtures. Retain the local explicit restore regression. After the hold is lifted and the candidate and credentials qualify, exercise cold reviewed publication and interrupted-write recovery. | A reviewer can return after idle close, verify the restored commit and tree, request an exact check and prepare publication. Both callers preserve the remote-head fence, one draft PR, recoverable receipts and revision-specific evidence. [Handoff](#reviewed-repository-handoff). |
| **Next 3** | **Verify portable caller and reply flows — E26, R1-4a/c/e/f/g, G1-C; API + client maintainers** | Isolated hosted qualification passed with an exact CLI link, active controller restart, expired replay cursor and one scoped Chrome approval after refreshing its questions panel. Qualify the local replay-only fix when pending browser metadata outlives the server key. | Preserve the original turn, request and reply across reconnect. A recovery attempt below, at and beyond the key limit returns the original turn or an explicit recovery disposition requiring a separate choice before new work starts. [Hosted receipt](evidence/workspace-cli-work-recovery-2026-12-03.md) · [Work retry](#work-submit-recovery). |
| **Next 4** | **Complete useful actions and automation — R2-9.7/9.8; workflow maintainer** | **R2-9.8b landed locally (PR #240):** durable review evidence attaches to the exact GitHub revision — commit+tree-bound record from retained checks, one updated PR comment per revision, historical evidence preserved on head change, draft/evidence outcomes independent, linked from Slack receipts and shown in Work. Remaining: Slack-native publish selection (R2-9.8a), shared turn/recovery controls (R2-9.8c), attributable approval (R2-9.8d), rule ownership/delivery extensions. Full conditional PR review needs scoped credentials and authorization; positive hosted feedback filing remains on hold with publication. | One saved-rule run and usage owner, clear blocked/skipped results, restart/redelivery conformance, attributable decisions and useful output in the team's tools. R2-9.8b local episode: signed intake → exact checks at two revisions → two revision-bound evidence comments, retry updates one record, zero extra model turns. [Automations](#agent-automations) · [Team tools](#actions-in-team-tools). |
| **Evidence checkpoint** | **Measure actual work and choose reuse — R0-2/3/23, G0/C0; evaluation + operator** | Reuse the frozen inventory, oracles, fault controls and cost record. Declare representative tasks separately from the authored diagnostic suite. Prepare workload, resource, budget and cleanup packets before requesting a live run. | All attempts/interventions/unknowns recorded; accepted-task cost, cold/warm and recovery measurements; qualified comparison or an explicit inconclusive result. Full-matrix spend is not authorized by this plan. |
| **Before wider rollout** | **Rehearse staged upgrade and backout — R0-1, R0-15; platform maintainer** | Exercise upgrade, restore and backout before widening access or migrating retained user state. | A rehearsal result for the Worker and image used in that rollout. |
| **Gated expansion** | **External access and own-account pilots — R1-5/6/8/9, R2-2/3/4/6/7/8, G2; identity + pilot owners** | Finish strict identity, scoped settings/seeds/keys, quotas and cross-tenant proof. W5/pilot expansion retains C0, G1 and G1-C prerequisites. Private use does not establish external distribution readiness. | Five independent teams complete installation, repeated useful work, revocation and upgrade/restore without builder intervention; one integration uses the public API independently of Slack. |

**Parallel tracks with their own dependencies.**

- **Credential enforcement — R1-7a/R1-7, G1.** The first scoped provider
  feasibility proof already passed on its recorded artifact. A local one-time
  intake now lets an agent request a credential through a tunnel page, store it
  in the vault and run a command with a redacted result, without the value
  entering model context. The hosted form now accepts arbitrary text fields
  (API key, username and password, account ID and token), writes secret fields
  to the Settings vault and returns `vault:<key>` receipts; Slack refuses the
  answer and points to Work. `use_credential` now attaches catalog provider
  credentials through a host-neutral broker core, with Settings DO and local
  vault adapters, and returns only the provider's redacted response. The core
  enforces a method/path operation policy per provider before it reads the
  credential, and records each attempt without the value or query string.
  OAuth2, renewal, per-credential grants, the operator panel and the native
  exposure/egress matrix remain open. Extend it with
  renewal/expiry, restore, Git/package access and current-runtime synthetic
  exposure/egress probes. Local guardrails must not defer this work. Retain
  default-deny networking, credential-free repository execution and archives,
  and no direct credential-bearing fallback. [Boundary work](#credential-boundary).
- **Owned Linux host — PORT.** Continue §5.6 in dependency order, preserving
  Aboiteau supervision and the OpenCode/Stow/Vault contracts. PORT is the
  user-directed exception to C0, not a reason to duplicate controllers or
  writers. Keep Cloudflare in production until PORT-G and the retained-data
  cutover qualify, then retain its adapter. Hybrid proof and Stow extraction precede a
  full-machine-first delivery; they need not wait for controller-host migration.
  Host changes reuse the same product and security tests.
- **Foundation/recovery — §5.1.** Keep storage/account-seed cutover, replay
  rollout, lifecycle and runtime-continuation acceptance visible. Completed
  local, native and hosted slices keep their recorded status; only the
  remaining scenarios are work. Owned traces and memory retain §5.6/§5.8
  scope and do not replace task-outcome measurement.
- **Agent browser — R2-11.** The standard standalone distribution includes a
  separately pinned CrabScape component outside the harness image. It is
  available on demand without operator-by-operator provisioning, while each
  conversation must explicitly opt in and receives an isolated disposable
  browser. Headless is the default; headed/Xvfb is opt-in. Never attach a
  personal profile or offer human takeover. Enforce host egress policy
  fail-closed; distinguish unavailable from policy-blocked and preserve
  ordinary work when unused. See [R2-11](#agent-browser). R2-12 is unchanged.

**December 10 recovery delivery.** Engineering owns E25–E27 on the current
main baseline. Review uses an explicit restore action for a bound cold
workspace with a saved checkpoint. Work retries an existing submission via a
replay-only operation. The Slack restart fixture must follow the durable
continuation wake and assert one continuation on the original turn. Product
and UX acceptance covers retained checks, unknown submission receipts and
operator-visible recovery states. Signed-in Chrome fixtures verified passive
Review, explicit restore with retained checks and keyboard focus, recovery of
the original submission and a deliberate fresh-key action after key eviction.
The [assessment receipt](evidence/code-assessment-2026-12-10.md) records the
starting evidence. Hosted continuation and repository publication retain their
existing qualification requirements.

**December 10 Work and automation delivery.** Engineering owns the shared
turn contracts and gateway. Product and UX own the Work acceptance criteria.
The combined acceptance covers first-party signed-in questions, answers and
stop controls, structured intake through Work, HTTP, CLI and MCP, and Daily
runs history grounded in retained execution. Use the exact Work turn as the
review handle and keep submitted criteria separate from check results.
Synthetic signed-in Chrome fixtures at 390px verified replay with the same
work order after a lost response, exact-turn Review, form and permission
answers, queue removal, stop and settlement feedback, and navigation from a
completed Daily run to its retained turn. The next hosted rehearsal covers
these paths with real execution after isolated staging is approved.
The Slack restart fixture waits for the durable intake receipt before checking
that exactly one continuation runs on the original turn.
[Signed-in controls](#live-work-updates) · [Structured submission](#cli-work-submission) ·
[Daily runs](#daily-runs-build-sequence-r2-97a).

<a id="work-readiness-and-review"></a>
**Work readiness and Review delivery.** Engineering manages the readiness
and check evidence slices in parallel. Product owns the scope and evidence
claims. UX and UI review the signed-in journey at desktop and mobile widths.
Use [PR #285](https://github.com/chester-hill-solutions/cf-opencode/pull/285)
as the integrated starting point.

- Put the optional repository decision before the first request. Inspect a
  running workspace through the existing read-only preflight and show what
  was observed, what needs attention, and which setup or checks are still
  pending verification. Keep general work available. A cold workspace can
  use the existing explicit restore when a checkpoint is available.
- Show Review evidence for the recorded base and observed current revision.
  Compare checks only when their command, checker and execution provenance
  match and cleanup is confirmed. Describe observed outcomes at the two
  revisions. Keep historical or unverified evidence visible with its own
  identity. A reviewer still determines whether the change caused an outcome.
- In that same Review, display committed changed paths from the recorded base
  to the observed commit and tree. Prioritize test and configuration paths.
  Opening the list is a bounded read. A moved checkout requires a refreshed
  Review and a cold checkout leaves the file list unavailable.
- Verify signed-in first use, a warm inspection, an unavailable or cold
  inspection, and a recoverable read failure without losing the draft. Verify
  matching and incompatible checks, a moved or missing head, and base equal
  to head. Assert that passive inspection and comparison cause no checkout,
  setup, check dispatch, model use or publication.

Synthetic signed-in Chrome at 390 px and 1240 px verified repository
selection before the request, compact inspection and recovery without losing
the draft, exact baseline and head presentation, and retrying Changed files
with keyboard focus preserved. The local Git fixture verified partial
listing, committed paths only and no index mutation. The Worker fixture
verified refusal of mismatched or unavailable revisions.
[Git regression](../tests/workspace-patch.test.ts) ·
[Worker regressions](../test/workspace-check-dispatch.test.ts) ·
[Work runbook](runbooks/workspace-repository.md#inspect-readiness-and-changes-in-work).

The follow-on base-check slice uses the existing configured Slack check
channel and offline collector. An explicit `!check --base` on a running, idle
workspace pins the recorded base commit and its verified tree even after the
working branch advances. A replay keeps the same intent and receipt, and the
working checkout stays in place. Local verification uses a real diverged Git
checkout and signed Slack and collector fixtures. Requests from an unallowed
actor or channel, an unconfigured collector, or a stale binding are refused
before a new export begins. Hosted base checks require a matching Worker,
controller image and collector runner. The earlier hosted head-check result
covers head checks. The next local setup slice prepares dependencies for one
supported lockfile from a deterministic offline fixture in a disposable,
credential-free environment. Record the exact repository revision, lockfile,
image, outcome and limitations. Show a successful verification only while
those inputs match. The
[coding workflow acceptance](#remaining-coding-workflow-acceptance) defines the
remaining cases. Hosted qualification of changed files requires the matching
runtime image and Worker. Qualify the matched pair together.

<a id="offline-setup-qualification"></a>
**Offline setup qualification.** Engineering owns the pinned checker profile
and the operator's local evidence. Product and UX keep dependency preparation
separate from passive inspection, project checks and Work acceptance. The
first profile accepts one committed Bun manifest and lockfile for the approved
fixture. The operator opts in with an explicit `setup` command. The disposable
checker uses its image-owned package, with networking and lifecycle hooks
disabled, and keeps the live Work checkout intact.

The local result ties the workspace binding, commit and tree to the manifest,
lockfile, package artifact, tool version and checker image. The native
container smoke exercises this profile separately from its restored-commit
check. An explicit collector report can retain the receipt after checking
the original source export and the deployment's pinned checker. Work Review
reads the setup result separately from check outcomes. It labels a pass as
verified for the current revision only when commit, tree, freshness, and
cleanup all agree. The next milestones are operator-approved dependency
inputs for a real project and qualifying the hosted receipt path.
[Operator runbook](runbooks/workspace-repository.md#verify-the-pinned-offline-setup-fixture) ·
[Native checker smoke](../scripts/smoke-composite-workspace.ts) ·
[Worker receipt regression](../test/workspace-offline-setup-collector.test.ts) ·
[Work browser smoke](../scripts/smoke-work-setup-evidence.ts).

For the first real-project qualification, select an approved Bun repository
and revision with public registry dependencies and a pre-staged, immutable
artifact for the full locked dependency graph. Verify a frozen install in
the disposable checker and retain the collector receipt for that revision.
Missing or altered artifacts must stop the install. Verify that the checkout
stays intact and that a later revision shows the previous receipt as history.

A synthetic Bun 1.4.4 experiment on macOS packed a direct and a transitive
registry dependency, restored both into a fresh cache, and installed them
offline with the lockfile intact and hooks skipped. The install refused an
empty cache and a different registry even though unpacking the artifact
succeeded. Pin the registry identity with the next artifact and verify its
digest before unpacking. Repeat the artifact proof in the pinned Linux
checker for the agreed real project.
[Bun cache pack and unpack](https://bun.com/docs/pm/cli/pm).

The local project checker accepts an explicit profile that pins repository,
commit, tree, manifest, lockfile, Linux checker and registry, and cache bytes.
Its native smoke prepares a two-package graph on loopback, closes the
registry, rejects a changed cache, and verifies the frozen install without
changing the checkout. Project setup creates local evidence independently of
the fixture receipt in Work.
[Project checker runbook](runbooks/workspace-repository.md#qualify-a-project-from-an-approved-bun-cache) ·
[Native project setup smoke](../scripts/smoke-project-setup.ts).

The first real candidate is the public RatchetStrap revision `8ba656a` and
tree `74fd396`. Source preflight verified the committed manifest and
lockfile and identified 44 dependencies reachable from the project root on
the Linux checker. An empty-cache trial stopped on missing packages and
left both inputs unchanged. The
RatchetStrap qualification workflow warms and seals the public dependencies in
a clean Linux builder and hands the cache to a fresh checker with networking
disabled. It retains the qualification and checker evidence. The project
cache, package archives, and raw build output stay in the runner.

Public registry metadata matched the committed integrity values for the 47
rows with Linux-compatible platform fields. Three of those rows are reachable
only through dependencies for other platforms. The builder produced a
281 MiB pack for the actual graph, above the original 256 MiB limit.
The checker allows a sealed cache up to 384 MiB within its 1 GiB disposable
workspace.
[Bun cache pack format](https://bun.com/docs/pm/cli/pm).

The native qualification installed and verified all 44 reachable packages
with Bun 1.4.5 on Linux amd64. It rejected a missing pack and a same-size
pack with a different digest before Docker started. The source checkout
stayed clean and both builder and checker cleanup were confirmed.
[Passing native qualification](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/48729827296).

The local Work path exports source for an explicit project setup request.
It pins the configured approval and both committed Git blobs before the
operator runs the checker. The separate collector receipt records the Work
request, exported source digest, approval, freshness, result, and cleanup.
Review shows project and fixture history independently. The native Work
protocol smoke uses the exact RatchetStrap Git export with the local checker.
The Worker tests exercise the real export and report endpoints separately.
Hosted collector qualification remains a separate rollout step.
[Work project setup runbook](runbooks/workspace-repository.md#report-a-project-setup-run-from-work) ·
[Native Work protocol smoke](../scripts/smoke-ratchet-work-setup.ts).

[Pinned manifest](https://github.com/chester-hill-solutions/ratchet-strap/blob/8ba656a6aa6f951838437f57bacb4fea80a3c9a3/package.json) ·
[Pinned lockfile](https://github.com/chester-hill-solutions/ratchet-strap/blob/8ba656a6aa6f951838437f57bacb4fea80a3c9a3/bun.lock) ·
[Native qualification workflow](../.github/workflows/ratchet-setup-qualification.yml).

<a id="immediate-work-packets"></a>
**Implementation handoffs for the immediate local work.**

1. **E21 — keep the verified repair.** The December 2 combined gate passed.
   Preserve the durable-event and configuration contracts as integration
   proceeds. Run affected tests and repeat the [source-change gate](#7-verification-and-measurement)
   on the combined candidate before native or hosted qualification.
2. **E19 — repair the cross-tool guardrail within the existing boundary work.**
   Extend `src/permissions.ts`, `tests/permissions.test.ts` and the synthetic
   credential probes. Use disposable marker files and the installed OpenCode
   parser/evaluator for `cat`, `head` and `rg` against `.env` variants, plus
   ordinary-file, state-root and destructive-compound controls. Verify that a
   protected file cannot be read without the intended denial through those
   paths. Keep indirection and repository-controlled test execution in the
   native R1-7 matrix: matching these strings is not credential isolation.
3. **E20 — use the existing decision contract.** Extend
   `web/workspace/work-data.ts` and `web/workspace/question-card.tsx` to label
   and render supported advertised choices, including
   `allow_repository_inspection` and `use_repository_tools`. Hide choices the
   request does not advertise; unknown choices cannot become an approval.
   Reuse `ConversationRepositoryInspection`, its 30-minute/200-use limits,
   retained audit and turn/session/binding fences. Cover stale/foreign answers,
   expiry, binding change, cancellation, first-answer replay and controller
   restart in the existing question/inspection/UI fixtures. Preserve denial
   feedback. No extra approval store, polling loop, endpoint or broad preset
   is needed.

**Policies preserved by reconciliation.** R0-22 remains observe-and-alert with
manual stop; R0-3/I4 remains admission accounting with measured active-turn
exposure. Finish deployed observation/stop checks and quantify concurrent holds,
actual overshoot and reporting delay. A hard execution deadline or hard provider
spend cap would be a new product decision, not an implied fix. The operator
token remains internal-use; tenant routes require per-tenant API keys (R1-6
implemented locally; deployed qualification still owed). The historical permissions/transcripts
proposal does not reopen missing routes already supplied by R1-4, or schedule a
parallel transcript export beside owned traces.

**Evidence handoff for every completed packet.** Record the exact source and
runtime artifacts, commands, platform, inputs, observed results, remaining
limits and cleanup. Update the owning row and §4.3 in the same change. A local
pass, an earlier hosted pass and a current hosted pass are separate evidence.
G0/G1/G1-C remain **OPEN**, G2 **NOT STARTED**, and C0 **OPEN** until their
existing exit criteria are met.

#### Foundation checkpoint — 2026-11-14/15

This dated checkpoint records completed work and outstanding rollout checks
from the batch below.

1. **R0-17 — DONE locally**: reproduced both Slack post failures, fixed delivery
   isolation/backoff and passed the integrated gate. [Receipt](evidence/w0-correctness-2026-11-14.md).
2. **R0-18 — DONE locally**: both timeout paths, immediate paused-episode alerts
   and reservation-less success clearing are covered by passing regressions.
3. **R0-19 — RECORDED**: the synthetic current-image probe and raw result are
   committed with `7626726` as **KNOWN_OPEN_G1** evidence. Enforcement remains open.
4. **CI — DONE**: W0 `7626726` is pushed and native `check` + `container-smoke`
   passed in [run `43633250236`](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/43633250236).
   This qualifies that source/image build, not the remaining live product gates.
5. **R0-15 — CORRECTED FIXED MATRIX PASSED**: downstream `metadata-refusal.2`
   rejects unsupported properties before mutation. Native CI on `fa5411b` is
   green, including all 351 Worker regressions and native smoke. The approved
   corrected live run passed 17/17 fixed outcomes (14 preserved, 3 refused) and
   cleaned up its temporary resources. [Remediation and receipts](evidence/storage-metadata-remediation-2026-11-14.md).
   Next complete the live account-seed rehearsal and review the production
   [retained-data runbook](runbooks/storage-cutover.md). It proposes no resets;
   production cutover and all product/security gates remain open.
6. **R0-21 — DONE locally**: durable notification acknowledgement/backoff now
   stays separate from pending authorization; failed requests retry across
   recreation without suppressing the batch or terminal settlement. Five new
   regressions and all 356 Worker/DO tests pass, with typing/config and 412 Bun
   + 5 runtime tests passing. [Receipt](evidence/r0-21-permission-delivery-2026-11-14.md).
   The native batch receipt in §5.4 covers the integrated repair; the bounded
   deployed Slack-delivery check remains owed.
7. **R0-22 — DONE locally**: policy confirmed as observe-and-alert with manual
   stop. Status preserves holds and distinguishes requested stop from unknown
   runtime stop and accounting settlement; deployed verification remains owed.
   R0-3 carries the budget-exposure measurement;
   neither diagnostic closes G0.
8. **R0-23 — four-cell smoke passed; C0 remains OPEN**: active OAuth selection
   and staging fixture authorization are fixed. Both arms passed L1/Q1 public
   tests and independent oracles; all runtimes/scopes cleaned. 27 completed
   provider requests estimate $0.0542769 for the final run; actual total operating
   costs remain unknown. [Evidence and limits](evidence/r0-23-smoke-2026-11-15.md).
   Finish native fault controls and prepare the full matrix under a separate
   budget. Matched-stratum equivalence and C0/G0 remain open; no backend cutover.
   Keep completed R0-20/R0-21 parity evidence. Complete C0 before optional backend
   or broad W5/R3 expansion.
9. **R1-4a**: API/product sign-off on the seven decisions recorded 2026-12-09 in
   the G1-C ledger (§4.3, §10); G1-C remains OPEN until its §6 exit criteria are met.
   [Decision packet](plans/r1-4a-caller-contract.md#6-decisions-to-lock).

### 5.4 Correctness and workflow batch — 2026-11-14

**Scope.** The batch covered durable multi-message delivery, timeout and budget
status, and preparation for the encrypted account-seed rehearsal.

**Verified outcome.** Implementation and cross-owner review are complete. The user
confirmed observe-and-alert with manual stop as the timeout policy. FIFO,
explicit delivery, durable stop fencing, timeout status and the low-budget probe
pass the local gates. Steering acknowledgement proves inbox admission only:
`resume:false` prevents a fresh execution, but a run that finishes its final poll
can leave guidance pending until a later admitted turn. `consumed:null` records
that uncertainty; R0-20's stronger same-execution consumption guarantee remains
open for the stable caller contract and deployed verification. The account-seed
fixture passes offline types/bundling and safety contracts; live rehearsal and production cutover remain open.
[Batch evidence](evidence/orchestrated-delivery-batch-2026-11-14.md). Native
[CI 43649498746](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/43649498746)
passed both `check` and `container-smoke` at `8e74638` (442 Bun, 5 runtime and
368 Worker/DO tests). Deployed checks remain open.

**Key results.** (1) FIFO accepts bounded follow-ups without new holds or lost
items and survives recreation; (2) queue/steer/interrupt agree over HTTP and
Slack with no ambiguous prompt resend; (3) timeout and budget exposure are named
truthfully and regression-tested; (4) account-seed fixture/evidence distinguish
synthetic/local, deployed and production guarantees.

**Locked boundaries.** One authoritative queue array, default capacity 10,
configurable 1–100; migrate the legacy slot without dual writers. Consume the
matching head atomically with dispatch intent, keep tails and retained holds on
ambiguity. Explicit replacement cannot discard an in-flight admitting head.
The user chose observe-and-alert at 15 minutes with explicit manual stop;
no automatic cancellation or spending-cap claim. Use the qualified
image and synthetic account data only for seed rehearsal; global legacy scope
is explicit, not tenant isolation. No real Slack messages, provider prompts,
production rollout or operator-data reset in this batch.

**Team pattern.** Two bounded parallel implementation streams plus a rehearsal
stream, then parent integration and one independent review. The parent owns
contracts, root HTTP/Slack integration, shared-file sequencing, canonical plan,
external-action review and final acceptance. Three persistent subagents use the
supported `gpt-6-luna` override at medium reasoning with fresh bounded briefs.
The parent model is fixed by this chat; no additional larger-model invocation
is planned. Escalate a specific unresolved design only after narrowing/context
fails, rather than reassigning whole features.

| ID | Deliverable / owned scope | Owner / dispatch | Depends | Done when |
|---|---|---|---|---|
| R0-20a | Queue schema/helpers, legacy normalization, pure regressions (`state.ts`, `queue.ts`, state tests) | queue_core / Luna medium | — | FIFO/full/replace/head fencing/legacy tests pass |
| R0-20b | Admission/drain/retry adaptation and budget dispatch wrapper, related Worker tests | same queue_core / Luna medium | R0-20a | Only matching head consumed; tails, retry deadlines and ambiguity retained |
| R0-20c | HTTP/default queue, explicit steer/interrupt, scheduler/recovery guards and Slack adapter | parent | R0-20a/b | Both transports use the same engine and explicit delivery; no second hold on steer |
| R0-20d | Slack command rendering/delegation and unit tests (`slack-commands.ts`) | exposure_contracts / Luna medium | contract lock | Queue depth/head and !steer/!stop follow-up match parent services |
| R0-22a | Pure observation projection/tests, parent status wiring | exposure_contracts / Luna medium; parent wiring | current policy | Threshold is not a stop claim; stale records cannot label another turn |
| R0-3a | Low-budget admitted-turn exposure regression | same exposure_contracts / Luna medium | — | $0.10 hold admits; sourced $5 actual records; next admission rejects |
| R0-15a | Fixed source/recipient encrypted-R2 seed fixture and safety contracts | seed_rehearsal / Luna medium | current artifact | No arbitrary exec/proxy, synthetic marker fidelity and distinct identity; limits explicit |
| R0-21v | Review prior permission repair and include it in integration verification | exposure read-only, parent acceptance | existing b71f1f9 | No concrete regression; local/native/deployed status separate |
| BATCH-V | Independent invariant review, integrated gate, receipts and backout | parent coordinates; reuse idle Luna context read-only | implemented batch | Consequential findings resolved, all required checks reported honestly |

**Verification/backout.** Focused regressions accompany each bounded edit; parent
runs the existing typing/config/Bun/runtime/Worker gate once integrated, then
repeats only affected checks after changes. CI and isolated live rehearsal require
concrete source/config/budget receipts and authorized upload destinations; no
release script is permission to deploy production. Never roll old singleton-only
code back onto a queue with multiple entries: preserve/export or drain it first.
Keep schema/retry migration limits and remaining R0-15/G1/G1-C/G2 gates open.

<a id="credential-boundary"></a>
### 5.5 Credential-proxy feasibility — R1-7a

**Mission.** Implement one usable provider boundary and a disposable native
qualification path: OpenCode uses a scoped proxy token, while the upstream key
stays in a trusted Worker. This is the first feasibility slice of R1-7a;
production migration and full R1-7 enforcement remain separate work.

**Implementation status.** The first provider slice is implemented and live
qualified at `ac5f9bf`: a real OpenCode streamed reply, agent-UID exposure probes,
default-deny network probes, fixed failure cases and a secret-free portable state
archive passed. Native CI passed 475 Bun + 5 runtime + 370 Worker/DO tests, all
typing/config/UI/offline checks and native container smoke. Cleanup of
all disposable Workers, container applications and synthetic secrets is confirmed.
This does not close R1-7a or G1.
[Evidence](evidence/provider-egress-prototype-2026-11-14.md) ·
[Live receipts](evidence/provider-egress-native-2026-11-14.json).

**Decision from current source/docs.** Use an exact virtual HTTP hostname,
`provider.aboiteau`, intercepted by a `WorkerEntrypoint`. Its only upstream is
`https://api.openai.com/v1/chat/completions`. Register the intercept before every
start with `enableInternet:false`. This uses Cloudflare's documented internal
[bindings gateway](https://developers.cloudflare.com/containers/configuration/workers-connections/)
and [outbound control](https://developers.cloudflare.com/containers/configuration/outbound-traffic/),
without adding TLS interception/CA changes to the pinned runtime image. Request
URL/Host, path, model, method, token and expiry are still checked inside the
trusted handler. Redirects never receive forwarded credentials.

**Upstream reuse check.** The inspected Cloudflare
[runner outbound handler](https://github.com/cloudflare/sandbox-sdk/blob/main/examples/coding-agents/runner/outbound.ts)
(blob `9cb80650360b188a3dcb431fd08ee3310a47685a`) already uses native
intercepts and Worker-side credential injection. Exo's
[network adapter](https://github.com/exoharness/exo/blob/1eeab021a854dc8db502d82b9fe656cbaf044671/exoharness/cloudflare/src/network.ts)
uses trusted identity props and manual redirects. Reuse that platform pattern;
the new code adds only the single-provider grant, request/model policy and
qualification checks. Guest HTTP terminates at the internal binding; credentialed
upstream requests are rebuilt with a fixed HTTPS destination. Broader component
reuse and comparative outcomes remain C0 work.

**Scope and finish line.** A fresh fixed qualification DO runs the current pinned
image, a custom OpenAI-compatible provider and a synthetic upstream. Actual
OpenCode output must consume the synthetic SSE; repository-controlled tests must
read the proxy token but find no upstream key in readable state/process data.
Portable state capture must contain no upstream key. Unmatched HTTP/HTTPS and
raw network probes must be denied under native egress policy. Fault cases cover
wrong scope/token/model/host, expiry, redirects and unavailable upstream. Streaming
must return incrementally, with cancellation and generic secret-free errors.

**Boundaries.** Existing seeds/checkpoints contain credentials; the proof requires
fresh state and refuses reuse. There is no silent archive migration, provider-key
sync or direct-network fallback. No real provider inference is needed: the
qualification upstream is deterministic and synthetic. Existing production
configuration stays outside this prototype. Short-lived proxy capabilities are
not long-lived provider keys; production renewal/restore and Git/package egress
are later R1-7a/R1-7 slices. No G1, tenant-isolation or general credential-removal
claim follows from mocked tests or an offline bundle.

| ID | Deliverable | Owner / model | Acceptance |
|---|---|---|---|
| R1-7a.1 | Scoped grant + strict streaming forwarder and Worker entrypoint | queue_core / persistent Luna medium | Synthetic auth/expiry/routing/model/redirect/error/SSE regressions |
| R1-7a.2 | Managed provider config and fixed agent-UID probe | exposure_contracts / persistent Luna medium | Valid installed-schema config; real key never a config/probe input |
| R1-7a.3 | Fixed native qualification DO, synthetic upstream, preflight and cleanup | seed_rehearsal / persistent Luna medium | Fresh-only, internet disabled, exact intercept, bounded actions/output; cleanup on manual/alarm paths |
| R1-7a.4 | Contract/integration review, required gate, CI and receipts | parent | Cross-owner findings resolved; local/native/live evidence distinguished |

**Verification and backout.** Pure protocol/config tests and credential-free
Worker tests precede native CI and any isolated live proof. Prepare concrete
source/config/resource/budget/cleanup details before an external upload. A live
run uses fresh synthetic secrets and disposable resources with a $1/30-minute
limit; it never touches production archives or real provider credentials. Remove
the qualification Worker/container and synthetic secrets afterward. Failed or
unavailable enforcement keeps R1-7a and G1 open; do not substitute an
Internet-enabled proxy and call the boundary enforced.

### 5.6 Cloudflare replacement — owned core, replaceable execution (PORT)

<a id="hybrid-execution"></a>
#### Hybrid execution target — user direction, 2026-12-01

**Ship a supported hybrid, with full-machine access when the task requires it.**
Keep state-only operations, the OpenCode model/tool loop, bounded CodeMode
programs and qualified workspace/API operations outside the disposable task VM.
Start native execution for an actual missing capability: existing dependency
trees, native binaries, subprocesses, OS-specific checks or a long-lived server.
Do not route merely by whether the request sounds like coding. A JavaScript
task can require Linux; an edit or API workflow can finish without it.

This direction promotes non-VM execution and Stow extraction from optional
research into the PORT-5b/PORT-4 delivery path. It does not authorize a broad
Computer replacement, a POSIX/WASI reimplementation or a new model loop. It is
the same user-directed exception to C0 as PORT; measured reuse choices and all
security/recovery gates still apply. Cloudflare remains the supported host
until qualified cutover; the hybrid design must also have a portable host path.

```mermaid
flowchart TD
  Client[Slack / Work / CLI / MCP] --> Core[Aboiteau authority\nturns, grants, accounting, wakes]
  Core --> Harness[OpenCode harness outside task VM\nmodel loop, sessions, tool calls]
  Harness --> Code[CodeMode / confined tools\nscoped APIs, files, bounded computation]
  Code --> Stow[Stow workspace authority\nindependent durable lifetime]
  Code --> Job[Native job capability\nstart, status, output, cancel]
  Job --> VM[Lazy full-machine executor\nbuilds, tests, native processes]
  VM -->|fenced materialization and publication| Stow
  Job -->|same job handle and result| Harness
```

**Reuse what exists, qualify what is missing.** Installed `agents@0.34.1`
contains `OpenCodeHarness`; the runtime pins OpenCode 2.6.4 and its CodeMode
package uses Psychoscript 0.20.0. The installed workerd server replaces native
services and accepts durable storage. The current Cloudflare example uses
`OpenCodeWorkerd.create` from `@opencode/sdk/workerd` plus filesystem/CodeMode
tools. Our benchmark already runs an off-VM OpenCode harness with a separate
Linux tool plane. That baseline is frozen on older dependencies and disables
CodeMode for its fixture tools: it is reuse evidence, not a current hybrid pass.
The application's root installation does not currently provide the optional
SDK peer needed by the harness. Align and prove these packages together before
adoption. [Current source review](evidence/hybrid-execution-source-review-2026-12-01.md).

**Execution policy and ownership.**

| Layer | Work and lifetime | Required boundary |
|---|---|---|
| Aboiteau authority | Admission, FIFO, grants, receipts, usage, notifications and durable wake intents | One authority and ledger; survives client/harness/VM replacement. State-only work starts no model or VM. |
| OpenCode harness | One agent loop, session history and durable model/tool events | Reuse the supported harness/session lifecycle. Do not implement a separate chat-only provider loop in PORT-7a. Native fallback must not start another independently prompting OpenCode server. |
| CodeMode and scoped tools | API/MCP composition, structured reads/search/edits, bounded JS and individually qualified Wasm tools | Explicit capability registry, output/CPU/storage/network limits and existing grants. Keep secrets in trusted brokers. OpenCode CodeMode and Cloudflare Code Mode are different implementations; select one effect/resume owner per run rather than nest replay journals. |
| Stow authority | Workspace identity, revisioned bytes and publication independent of native executor | One committed head and fenced writer. A storage service may be native outside the task VM; this does not claim Stow already runs in a Cloudflare isolate. |
| Native job | Dependency install, real shell/process/build/test/server when required | Persist intent and scope before start, then record one discoverable job handle. Reconnect by handle after loss; do not repeat an uncertain command. Report requested stop, observed descendant stop and usage settlement separately. |

**First-release decisions, confirmed 2026-12-01.** Bounded CodeMode execution
with durable job/effect receipts and explicit recovery comes first; full
interpreter resume follows under R0-24. Compare lightweight Stow with an
independent persistent native service before selecting the storage host. Use
one writable working tree per task and one writer at a time. A native job keeps
its output visible while other writes wait; readers can inspect a named committed
revision, clearly identified as such. This does not promise live uncommitted
files to off-VM readers. Independent parallel work can use separate worktrees
later, with ordinary merge/conflict handling rather than overlapping writes.

The tool registry records supported operation, runtime, workspace access,
network destinations, resource bounds and required grant. Escalation is a
durable capability request under that policy, not permission to retry an unknown
side effect or to bypass a denial. A budget denial, unavailable VM or unsupported
tool returns an explicit blocked state while preserving accepted work. Read-only
tools may observe a committed revision while a native writer holds its lease;
mutations remain fenced. Return to lightweight work after native result and
workspace publication are verified; keep a VM only while a declared live process
or job actually needs it.

**Extract Stow from the disposable executor (PORT-4a).** Start by qualifying a
trusted Stow service with a lifetime independent of the task VM, using existing
native workspace/object/project APIs and scoped asynchronous file capabilities.
That is the first candidate, not an instruction to port the whole Go runtime
into an isolate. In the same bounded qualification, test Stow's host-object
bridge and generation-bearing content/project interfaces with an embedded
workerd/DO/blob adapter against that native reference. Prefer the non-VM storage
host if it meets the required contract and measured limits; retain the independent
native service if it does not. Stop unsupported ABI/runtime work at the declared
qualification bound rather than implementing a general Go/POSIX host. Choose one
authoritative implementation after the proof; the browser/Node `worker` export
and IndexedDB persistence do not certify a Cloudflare Workers backend.

**Initial local comparison:** the native filesystem service and embedded Go
Wasm in Node each passed eight common object-operation checks. The native
service retained the fixture after orderly stop/restart; the embedded memory
runtime did not, as declared. Packaged Stow Wasm also booted in local workerd
and round-tripped binary bytes without a task VM. Twelve focused Stow tests
passed, including host-backed streams and publication checks using an in-memory
test adapter. This qualifies a bounded persistence-adapter experiment, not a
storage selection or production pass. Next compare a real persistent embedded
adapter against the native reference with process-loss, publication and metadata
fixtures. [Receipts, limits and reproduction](evidence/hybrid-storage-comparison-2026-12-01.md).

**Aligned harness and persistent storage proofs (December 2 UTC).** Local workerd
ran OpenCode SDK/plugin/server/core 2.4.2 with agents 0.34.1. A synthetic turn
read a random fixture value with zero task VMs. After DO eviction, the same
operation returned that value, the same 20 event identities and two usage
sources. Total activity stayed at one tool read and two synthetic model calls.
The first session event has sequence zero. A log reader requesting the full
history must accept it. [Harness receipt](evidence/hybrid-harness-2026-12-02.json).

Both storage candidates now use published Stow 0.4.4. The embedded Go host used
DO SQLite for record/head transactions and R2 for immutable chunks. The native
filesystem service was killed between phases; the embedded host closed its Wasm
handle and was evicted. Two writers proposed distinct revisions against one base.
One committed and lost its success reply, one received a precondition failure,
and recovery identified the winner while preserving the base and both candidates.
The embedded host reports no durable save-request receipts. A head read is
sufficient for this fixed race; once a later writer moves the head, recovery
needs a retained attempt identity. Next qualify Git and file metadata through
workspace materialization, backup/restore, interruption inside publication and
receipt lookup after a later head advance. Storage selection and product release
remain open. [Storage receipt](evidence/hybrid-storage-2026-12-02.json) ·
[Capability matrix and reproduction](../bench/hybrid/README.md).

**Later head and cold restore (local).** Both Stow implementations identified the
original winning attempt from immutable parent records after another writer
advanced the head. Missing history and bounded lookup exhaustion each returned
unknown with zero reconciliation writes. A quiescent cold copy restored all nine
fixture objects from native to embedded and from embedded to native through
Aboiteau’s authenticated archive framing. Each fresh store retained keys, bytes,
content type, user metadata, the losing candidate and the committed ancestry.
A damaged archive failed authentication. A subsequent workspace backup selected
a committed revision while an editor advanced the live head. The backup added
zero source writes. In both directions a fresh store restored the selected
revision and parent from six objects. A corrupted archive failed before restore,
and an interruption after the first staged write left the destination head absent.
This fixture covers up to 16 objects and 1 MiB of serialized backup data.
Production receipt retention, larger archives and recovery during publication
remain open.
The existing Git source checkpoint separately reproduced executable mode, a
relative symlink, binary bytes and deletion on its base without changing the
source HEAD or index. On December 3 a local composite fixture restored the
Stow regular-file subset and reconciled Git-owned links twice. The frozen
candidate also passed packaged startup, conflict recovery and an exact-commit
offline check after a native amd64 restore.
[Composite fixture](../tests/workspace-composite.test.ts) ·
[Native result](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result) ·
[Storage recovery receipt](evidence/hybrid-storage-recovery-2026-12-02.json)
· [Git materialization test](../tests/workspace-patch.test.ts).

**Bounded workspace and CodeMode checks (December 2 UTC).** On both storage
hosts a multi-file edit changed text and binary bytes, deleted a file and added
an executable. A stale writer retained its candidate while the committed head
stayed in place. Materializing the same revision content produced Git tree
`517116a2dfff8174d654ec32f9bafb4022f268fa` on both paths. A separate edit
had its candidate ID recorded before dispatch. After its reply was discarded
and another writer advanced the head, read-only recovery verified the original
edit and returned unknown for the wrong parent. A separate inspection proved
that an intact losing candidate had been superseded, using just its preassigned
ID and parent. Both hosts returned the conflict with zero writes and kept the
candidate readable. Each call recreated the storage host. The native check used a local Git process. This workspace profile currently
accepts bounded regular files and rejects symlinks. It still needs integration
with the Git source checkpoint and a supervised task VM. [Workspace receipt](evidence/hybrid-workspace-2026-12-02.json).

The isolated OpenCode harness separately ran an `execute` program that called
two scoped read tools. After eviction it returned the same joined result with
one read of each value and two total model calls. Neither run had a task VM
binding. Product dispatch now uses the persisted reservation ID as its OpenCode
operation identity for immediate and queued prompts. The public API edit below
covers immediate dispatch. Queued edits and receipt recovery across a native
handoff still need integrated checks. [CodeMode receipt](evidence/hybrid-codemode-2026-12-02.json)
· [Admission assertions](../test/admission.test.ts).

**Usage acknowledgement recovery (local).** The real Settings object received
one model step before the fixture dropped its acknowledgement. It held the
original reservation and recorded 10 input tokens and one output token.
After eviction of both hosts, Aboiteau replayed the session log, verified the
terminal assistant and released the same dated hold. The two distinct source
rows totaled 20 input and two output tokens. The deterministic provider had no
charge. Live pricing and production dispatch still need qualification.
[Accounting receipt](evidence/hybrid-accounting-2026-12-02.json).

A local host then composed Aboiteau’s message pipeline, admissions, session
manager and turn observer with OpenCodeHarness. A normal message body created
a named session and ran one read. The observer verified the terminal log,
recorded the turn as completed, released its hold and returned the conversation
to idle. The host had no task VM binding.
[Product admission receipt](evidence/hybrid-product-admission-2026-12-02.json).

The same local composition ran the L1 ledger repair through CodeMode. The program
read its input revision, changed the parser and added a regression test in one
conditional write, then read both files from the committed revision. After
eviction, replay returned the completed turn and its one edit receipt. Settings
retained the original 20 input and two output tokens for this turn.

The local public API now exercises that workflow through the production
`Conversation` class and its scheduled observer. An unauthenticated submission
received HTTP 401. An authenticated submission completed the repair in one turn,
and its retained reply identified the verified revision. Eviction and replay
preserved the session, edit receipt and usage. In a second conversation, a
workspace verification failure kept the stored turn running and its $0.10
fixture reservation held. The public reply endpoint already exposed the live
model text during that wait. Clients can check the turn's settlement status
to distinguish visible output from an accepted result. Once verification
recovered, the observer settled the same turn with the same reply, one edit,
two model calls and no task VM. The embedded host is
selected by server-side construction on a fresh conversation. The deployed
Cloudflare configuration still uses its existing native host.
[Public API and recovery receipt](evidence/hybrid-public-conversation-2026-12-02.json).

The local collector subsequently materialized that revision as Git tree
`071d783cb685db38660a473358146809e001b71b`. The former Bun 1.3.14 checker
found no tests with the frozen `bun test` command. Both files existed and ran
when named. With the application's pinned Bun 1.4.5 image and the same resource
and network limits, the frozen command discovered and passed both tests. Cleanup
was confirmed. A new collector process recovered the identical receipt without
another start. This first rehearsal invoked a Linux container on Docker Desktop
after the product turn. [Initial product and native receipts](evidence/hybrid-native-check-2026-12-02.json).

**Same-turn native check on Docker Desktop.** An authenticated public message
ran two bounded CodeMode programs in one OpenCode turn. The first repaired the
ledger and requested the granted check against its new Stow revision. The
embedded exporter verified the original Git import, the child commit and tree,
the turn reservation and the named revision. The real collector started one
offline Linux container. The pinned command discovered and passed both tests
and the collector confirmed removal. The second program published the verified
completion digest against the expected Stow head and read both files from the
new revision. The turn settled with three model calls and one edit. That
fixture supplied the repository and a one-turn grant.
[Mixed-workflow receipts](evidence/hybrid-mixed-2026-12-02.json)
· [Mixed verifier](../bench/hybrid/harness/mixed-verify.mjs)
· [Turn-scoped check](../src/conversation/turn-native-check.ts).

The lost-acknowledgement run discarded the first successful claim response
and the first successful completion response. Repeating the claim recovered
the same attempt. A fresh collector recovered the saved completion receipt,
and the two processes together started one checker. Miniflare's graceful eviction
kept an active reference while the second model call was waiting. A subsequent
test reset the conversation host at that boundary. The new OpenCode host received
the original tool receipt and a restart notice, observed the same job and completed
the turn. Across two host generations the run recorded one edit, one checker
start, one interrupted model attempt and three successful responses. A separate
test recreated the host after a completed lightweight turn and read back its
committed effect. [Mixed recovery and restart evidence](evidence/hybrid-mixed-2026-12-02.json)
· [Lightweight turn evidence](evidence/hybrid-public-conversation-2026-12-02.json).

**Dedicated VM, with an operator grant at admission.** One authenticated
public message repaired the frozen L1 repository at Git commit
`8f85941eaf677eab8670b67acd4ea9c854f7840c`. The first program committed the
edit. The test observed zero native job requests, then reset the conversation
host. The new host resumed the same session, turn and budget reservation from
the edit receipt. Only then did it request the authorized `bun test` check.
The collector started one offline arm64 QEMU VM and confirmed its exit. Both
tests passed. The resumed program published the verified result and read both
files from the successor revision. The independent L1 oracle passed on the
same Git tree. Replaying the original admission returned the same turn. Using
the same key with different native authority returned HTTP 409.
[Public workflow receipts](evidence/hybrid-mixed-2026-12-02.json) · [Grant authority](../src/conversation/native-check-grants.ts).

On the same frozen Git base, a separate run lost the successful claim and
completion acknowledgements. A fresh collector recovered the original attempt
and receipt with zero new claims and zero additional VM starts. The collector
pins the kernel, normalized root filesystem, boot archive and checker before
claiming work. Recovery verifies the saved machine result, command outcome,
log hashes and cleanup. This qualifies the two local episodes on this host.
Hosted private-repository credential delivery, standalone installation and the matched cost and latency comparison remain open.
[Recovery receipts](evidence/hybrid-mixed-2026-12-02.json) · [Runner recovery tests](../tests/workspace-check-machine.test.ts).

**A native writer and a concurrent public editor.** A local operator reserved
a named Stow revision and launched one offline VM. While that process was
alive, an authenticated OpenCode turn read the committed source and queued
its edit. Recreating the Stow host preserved the native writer’s fence and the
queued edit receipt. The VM changed the source text and executable bit, created a binary
file and deleted another file. After verified shutdown, Stow published the
native revision and retained the queued editor’s original candidate as a
conflict. A second bounded program in the same turn read that receipt and the
native source, reapplied its intended edit and kept both writers’ changes.
The local collector reopened the verified VM result in another process. An
attempt to launch the same job again was refused. In a separate run, the
command changed the guest files and then failed. Confirmed shutdown released
the queued editor on its original base. Its revision contained only the
lightweight edit. Reopening the failed job returned the same failure receipt.
[Concurrent native and lightweight writer evidence](evidence/hybrid-native-writer-2026-12-02.json).

**A public turn can authorize one native writer.** An authenticated message
grants exact output paths with `workspace-write-v1`. The Conversation binds
the grant to one turn, input revision and job. The private collector pins the
machine and obtains the Stow writer slot before running the offline command.
In the successful local episode the VM created binary data, deleted a file and
updated an executable. A bounded CodeMode program read the published revision
and verified the change in the same turn. Replaying a lost claim acknowledgement
returned the original handoff to the same collector. Another collector was refused.
[Public writer cases](evidence/hybrid-public-native-writer-2026-12-02.json).

Two revocation cases exercised the same public route. Revocation before claim
started zero task VMs and preserved the workspace revision. Revocation inside
the observed QEMU process lifetime discarded the guest edits after verified
shutdown. A lightweight edit then committed on the original input in the same
turn. Each turn settled its model usage. Separate storage tests verified that a
private Stow 0.4.4 service retained matching successful and failed receipts
across process restarts. Those storage tests used a synthetic stop witness.
[Public writer cases](evidence/hybrid-public-native-writer-2026-12-02.json) · [Standalone Stow inspection](evidence/hybrid-native-writer-inspection-2026-12-02.json).

In a fourth public turn, Stow took the writer slot and its reply was lost.
The reservation survived a storage restart and kept another writer out.
After public revocation, the ordinary job result reconciled the reservation
and a lightweight edit committed on the original base. This case started
zero VMs. The coordinator records its decision before requesting cancellation.
A handoff already issued to a collector still requires verified shutdown.
On the separate Stow service, a waiting editor committed after cancellation.
The cancellation receipt survived a second restart and prevented a delayed
request from taking the slot again. [Storage recovery evidence](evidence/hybrid-native-writer-inspection-2026-12-02.json).

An authenticated turn now reports VM starts and active milliseconds. A
lightweight turn and both prelaunch writer revocations recorded zero starts.
A published writer and a writer revoked during execution each recorded one
start, including after repeat submission and host recreation. A read-only
check whose completion reply was lost also recorded a single start across
collector restart. In each measured case, the public duration matched the
collector’s QEMU interval. Unresolved dispatches keep counts and duration
unknown. These tests used a deterministic provider, private collector and
pinned local arm64 image. The local timings establish attribution. The
portable service still needs a trusted price for measured work, recovery of
interrupted machine ownership, and installation, upgrade and rollback
qualification. [Native usage evidence](evidence/hybrid-native-execution-usage-2026-12-02.json).

The named-revision backup preserves workspace content.
Full service restore must also recover the writer's cancellation records,
Conversation receipts and collector launch history together before admitting
jobs against a restored workspace. Comparative cost and latency require the matched runs
in the frozen acceptance protocol. [Operator procedure](runbooks/workspace-repository.md#granting-a-native-workspace-edit).

**Private Git import without a task VM.** A trusted local importer cloned
through authenticated loopback Git HTTP and verified the Git objects before
publishing a Stow root bound to the repository, binding, commit and tree.
After a lost create acknowledgement, a Stow service restart and a subsequent
edit, import recovered the same named root with zero further writes. A bad
credential failed before checkout copy. A second binding with identical files
could not take over the first binding’s history. A valid empty Git tree also
imported successfully. [Private import evidence](evidence/hybrid-private-repository-import-2026-12-02.json).

The authenticated public repository PUT persists the selection. The first
message imports it through a private Bun host before OpenCode dispatch.
Losing the verified Git import acknowledgement held the model and tools.
A fresh process recovered the same Stow root with zero additional Git
requests, credential lookups or Stow writes. CodeMode read the private
README, committed its edit and verified the result in the same turn.
The Stow service and Conversation host restarted, and replay returned
the original turn with settled usage and zero task VM starts.
[Public repository selection and recovery](evidence/hybrid-public-repository-import-2026-12-02.json).

The private importer now has a standalone Bun package. It passed its
loopback startup, exclusive directory ownership and abrupt restart checks
on Linux arm64. The same bundle recovered a copied Git checkout against
the restarted Stow service on macOS with its Git credential removed. Its
initializer takes the saved repository selection and publishes an owner-only
scope with a generated peer credential. Simultaneous installs preserved one
scope and one peer credential. After a restart, the original pending selection
accepted its bound commit only with a matching protected import receipt. The
operator supplies the isolated parent directory and a dedicated Stow bucket. The
current root verification reads at most 64 revisions and 4 MiB across the
ancestry. Larger repositories and longer histories need qualification.
Managed installation now provisions the private Stow service and bucket.
The collector, hosted credential delivery, full installation, upgrades and
rollback remain open.
[Importer package checks](evidence/hybrid-private-import-host-linux-2026-12-02.json) · [Operator setup](runbooks/workspace-repository.md#importing-into-a-hybrid-workspace).

**Standalone Stow service.** A separately running Stow 0.4.4 process served
the workspace over authenticated loopback S3. Five forced stops reused its
persistent directory. Independent Git verification recovered exactly the same
tree, file modes and binary data as embedded Stow. Storage-host selection
still needs representative scale, resource and cost evidence, and installation
and recovery on the supported production host.
[Native and embedded service comparison](evidence/hybrid-stow-service-2026-12-02.json).

The standalone workspace host packages the Bun entry point and a verified Stow
executable. Its installer binds one scope to the repository selection. On each
start the host checks the binary pin, creates or opens its dedicated bucket,
and compares a private local confirmation with the bucket's identity before
accepting imports or file operations. Both use the same Stow revision and
conditional-write implementation. The private workspace client accepts Web
Requests on Bun and workerd. The Cloudflare adapter supplies the binding and
the peer credential at the host boundary.

The ordinary public message path completed a bounded CodeMode edit against
the installed host and settled usage with zero task VM starts. After the host
restarted, replay returned the same turn. A quiescent copy in a different
directory exposed the same import receipt, original Git revision and edited
head. The identical Bun bundle also ran as an unprivileged service on offline
Linux arm64. Killing the parent stopped its identified Stow process, killing
Stow made the parent exit, and replacing the confirmed store with an empty
directory blocked startup. The public test used local workerd and a prepared
private Git checkout. The Linux test covered the installed service lifecycle.
[Managed workspace evidence](evidence/hybrid-managed-workspace-2026-12-02.json) · [Installation and recovery](runbooks/workspace-repository.md#importing-into-a-hybrid-workspace).

On macOS arm64, OpenCode 2.4.2 ran a bounded program against native Stow
with zero task VM starts. The program read the original file, edited it,
looked up the committed edit receipt and read the new revision. The same
session and completion event survived a harness restart. After each of two
server stops, the verifier reopened the SQLite receipt store and checked the
edit against its session, operation, tool call, base and candidate revision.
The fixture supplied the admission ticket. The same five file calls and edit
recovery also passed on Linux arm64 in an offline container on an existing
service VM, with zero task VM starts.
[macOS fixture](evidence/hybrid-portable-opencode-macos-2026-12-02.json) · [Linux fixture](evidence/hybrid-portable-opencode-linux-2026-12-02.json).

**December 2 pause checkpoint.** On macOS, an authenticated developer message
through the standalone product route reserved the budget and ran five CodeMode
file calls with zero task VMs. Replaying the developer's key after restart
found one turn and one OpenCode prompt. The verifier drove observation,
dropped a successful usage acknowledgement and replayed settlement. The turn
completed with two usage source rows and one reservation retirement.
[macOS product receipt](evidence/hybrid-standalone-product-macos-2026-12-02.json).

On resume, the checkpoint was reconciled with current main. The standalone
host now runs a bounded wake pass: it reads the durable wake table, reconciles
a dispatched turn, consumes a superseded observation wake, and hands an
`admission:retry` back to the queue. Reopening after a dropped usage
acknowledgement settled the turn without an explicit observe call. The product
episode passes on macOS and on Linux arm64 in the offline container, both
against the same source manifest, with zero task VM starts. Continue to the
native handoff below; a dispatcher for every wake kind and portable
installation remain open. The combined gate result is recorded in the
[local gate receipt](evidence/hybrid-local-gate-2026-12-02.json).
[macOS product receipt](evidence/hybrid-standalone-product-macos-2026-12-02.json) · [Linux product receipt](evidence/hybrid-portable-opencode-product-linux-2026-12-02.json).

The standalone ledger now has separate provision and reopen operations. A
missing database blocks restart and preserves any SQLite journal for recovery.
A process-kill test forced uncommitted pages to disk, killed the writer and
reopened the ledger. The original edit replayed from its receipt, the partial
write was absent and a subsequent write succeeded.
[Receipt recovery tests](../tests/standalone-workspace-ledger.test.ts).

For standalone qualification, submit an ordinary developer message through a
durable Linux session owner. Use the same revision, scoped file tools and
effect receipts for the lightweight work. Hand its immutable input to the
native collector, fence the result against the current head, stop the machine
and resume the same OpenCode session. Run this sequence on Linux with no
Cloudflare services and compare it with the existing Cloudflare-adapter
episode under the frozen protocol.

Both Stow implementations preserved the checked tree and executable bits in
the successor revision. After another writer advanced the head, replay found
the previously published check. A losing check retained its original digest
and files without replacing the winning head. [Storage receipt](evidence/hybrid-workspace-2026-12-02.json).

For the first cross-host VM path, materialize a named immutable workspace revision
and grant one generation-bound writer. Isolate-side mutations pause. After the
job quiesces, stage and verify its changes, publish with the expected base/head,
then release the writer and resume light tools. A lost publication acknowledgement
is reconciled from its original identity. A same-host protected bind mount may
be qualified separately; S3 access or a FUSE mount is not automatically full
POSIX semantics. Never copy back over a newer head. Preserve binary bytes,
mode/deletion/directory semantics and the required Git/native metadata. Preserve
supported symlinks or explicitly refuse unsupported ones; never silently turn
them into ordinary files. Neither Stow project manifests nor portable
checkpoint/handoff archives silently replace full OpenCode/session recovery.
An expired lease alone does not prove an old process stopped. Fence or quarantine
an uncertain writer before another one starts.

**Bounded CodeMode recovery first (PORT-5b.2); interpreter resume later (R0-24).**
Persist the program attempt, tool-effect intent and native-job identity before
dispatch, then receipts and committed workspace revisions. On interruption,
reconcile outstanding effects/jobs and expose the last confirmed boundary in
the same session/turn. Continue only from a declared safe boundary; do not
rerun an uncertain program or silently resubmit the prompt. Multi-file edits
are not automatically atomic: retain their individual receipts and report any
partial result. Test loss before start, during a call, and after commit before
acknowledgement, including an approval wait. A useful bounded first release
does not require restoration of arbitrary JS local variables or call stacks.

R0-24 later requalifies current interpreter/server snapshots; the old 0.2.1
experiment is historical. Bind snapshots to interpreter, tool contract,
session/run and workspace revision, and durable jobs to stable host-call IDs.
Interpreter serialization, effect deduplication and process continuation remain
different contracts. A durable wait needs no VM lease if its state is reachable
independently. A live native process still needs its executor. Every wait has
a bounded wake, ownership check and recovery outcome; none silently becomes
settled. [Durability design](design/codemode-durability.md).

**Ordered hybrid handoffs.** These refine existing PORT work; this section owns
their acceptance rather than a separate hybrid backlog.

Use Codex's built-in Code Mode for the implementation work. Group independent
reads and checks in one call, inspect each result, and sequence writes that
depend on earlier results. Use the orchestrator to delegate independent
implementation and verification to scoped Luna agents with explicit file
ownership. The integrator settles shared contracts, reviews the combined
changes and records which release criteria the checks cover.

<a id="codex-hybrid-goal"></a>
<details>
<summary>Reusable Codex goal prompt</summary>

Ship Aboiteau as a provider-agnostic hybrid coding system. Let a developer inspect and edit a repo, run a native check and read its verified result in one OpenCode session. Run the harness, bounded CodeMode and supported file, API and WebAssembly operations with zero task VMs. Start a VM only for native work, release it and continue the session.

Resume from docs/roadmap.md. Product routes and automatic wake processing passed on macOS and Linux. The macOS native collector fixture also passed durable proof recovery and same-turn settlement. Continue with interrupted machine ownership, pricing, and whole-system installation, upgrade and rollback.

1. Run one OpenCode loop under Aboiteau’s authority. Reuse the message and budget paths, pinned dependencies and a deterministic test provider. Bind calls and jobs to the persisted turn and reservation. Preserve grants, credential isolation, network rules and usage ownership across the VM handoff. Replay an ordinary message key after restart. Verify one turn, prompt and settlement from durable events.

2. Keep workflow policy, revisions, permissions, receipts and accounting in the portable core. Isolate Cloudflare bindings and SDK types in adapters for state, scheduling, storage, execution and credentials. Reuse tested contracts and declare unsupported capabilities. Run shared behavior and failure tests against both hosts. Qualify standalone Linux without a Cloudflare account, credentials or services. Support the Cloudflare path through verified cutover and rollback.

3. Keep Stow authoritative outside task VMs. Compare persistent embedded Stow in workerd with a separate native Stow service on identical workloads. Test conditional writes, conflicts, abrupt restart, backup and restore. Verify Git data, binary bytes, executable bits and symlinks. Reject unsupported changes before mutation. Choose the release backend from the results.

4. Give each task one writable tree. Queue competing writers and let readers use named committed revisions. Persist effect intent before dispatch. Give each native job a durable ID and immutable input revision. Verify output and publish only if the expected head still matches. Retain conflicting results. Track edit, job and approval receipts. Distinguish confirmed, failed, unstarted and unknown outcomes. Reconcile before retrying and fence an uncertain writer. Defer full interpreter resume.

5. Prove the mixed workflow through the normal entry point. Inspect and edit the repo, restart the harness between programs, dispatch one native check, verify and publish its result, stop the VM and read the result in the same session. Interrupt between dispatch and acknowledgement. Recover the same job and attribute its active time once.

Freeze workloads, thresholds and measurement rules before measuring. Use bench/hybrid/acceptance.json to compare hybrid and all-native runs. Track time to first useful output, cold/warm latency, memory, storage traffic, VM starts and active time, recovery outcomes, human intervention and cost per accepted task, including failed attempts, retries and idle services. Report engine boot, object-operation parity, workspace compatibility, durability and production qualification separately.

Use Codex’s built-in Code Mode (functions.exec) to batch independent checks, inspect every result and sequence dependent work. Use $orchestrator and delegation shortcuts for parallel implementation, tests and review with clear owners and acceptance checks. Use $evaluate-on-code on the integrated result. Preserve caller and stored-data compatibility. Keep changes reviewable. Pass focused regressions and bun run ci:local on the same candidate at existing thresholds.

Finish when representative workflows meet the frozen criteria and installation, upgrade, recovery, rollback, security and accounting pass. Record reproducible evidence and open gaps in the roadmap. Honor holds on paid runs, deployment and publication.

</details>

The [acceptance protocol](../bench/hybrid/acceptance.json) freezes thresholds
for the paired light, mixed and native episodes at SHA-256
`115f97b3bfd4f94d814f889dc982c5880022bcf60ede1f6f6930b9c461312f2a`.
The 60-second and 300-second warm probes use independent idle intervals.
Cost per accepted task includes failed attempts and the persistent Stow
service's idle time. Record this digest with the candidate, fixture digests,
rates and run budget before comparative measurement. The hosted-run holds
still apply.

<a id="hybrid-qualification-review"></a>
**Hybrid harness follow-up · 12 December 2026.** Keep Now 3 and WP-09
under the existing PORT owners. The [local mixed run](evidence/hybrid-mixed-2026-12-02.json)
and [storage recovery checks](evidence/hybrid-storage-recovery-2026-12-02.json)
cover deterministic execution and Stow 0.4.4. The blocked eviction probe
remains unverified. Hosted cost, arbitrary crash recovery and release
readiness remain open. Retain the supported native path. One agent must
be able to complete work in every supported profile.

1. Runtime and Release pin each candidate and document the operations
   supported in each profile. Storage reproduces metadata, competing writer,
   exact materialization and crash tests on both persistent Stow candidates.
   Record which backend owns the one writable revision.
2. Runtime and Security apply [Q1 and Q2](#qualification-baselines) to
   light and native execution. Check CPU, time, output and network limits, then
   scoped native jobs, revocation, cancellation and descendant cleanup.
   Reconcile a lost dispatch reply against the original handle. Require
   confirmed termination and durable edits or retained conflicts before
   releasing compute. Bounded effect recovery comes first under PORT-5b.2.
3. Evaluation and independent QA seek separate operator approval and an
   enforceable spending ceiling before the matched experiment. The protocol
   remains `not-measured` with `executionEligible: false`. Keep its 36 ordinary
   and 24 fault attempts, separate Git fixture and startup and idle samples.
   Preserve the R0-23 matrix. Compare compute routing with one agent in
   both arms. Keep the [coordination study](#delegated-work-measures) separate.
4. Link raw receipts, acceptance counts, 95% confidence intervals and failures
   by workload in the weekly decision packet. Reconcile billed light and
   native resource time, idle time, materialization, Stow, inference and
   interventions per accepted task. Show evaluator cost separately. Vary
   native demand and bursts in [Q4](#qualification-baselines) and measure
   waiting and starvation across tenants. Fewer occupied slots alone
   cannot establish savings.
5. Apply the [frozen thresholds](../bench/hybrid/acceptance.json). Require
   at least 90% accepted and at most five percentage points below all-native.
   Require at least 20% lower cost or fewer interventions per accepted task,
   with at most 10% regression in the other metric and in median time to first
   useful output. Count failed attempts and retries. Any hard violation fails
   the candidate. Keep missing costs, insufficient samples and
   unequal arms inconclusive. A favorable result leaves PORT-G, G0, G1 and
   G1-C in force. Release, live spend and external pilots still need approval.

| Slice | Depends / reuse | Deliverable and verification |
|---|---|---|
| **PORT-5b.1 — capability inventory and aligned harness** | Existing benchmark harness, current SDK/plugin/server/core, PORT-0 | Pin a disposable current-version workerd candidate and deterministic provider. Prove one session/turn and durable event/usage identity through host recreation. Local proof passed the aligned synthetic read and operation/event/usage identity checks across DO recreation with zero task VMs. Carry the verified contract into the product. See the [capability matrix](../bench/hybrid/README.md). |
| **PORT-4a — independent Stow authority** | PORT-5b.1 contract and PORT-0; extend Stow's existing services/interfaces | Compare a persistent embedded workerd/DO/blob adapter with the native service; select one authority from recorded results. Read/write/search/edit text plus binary/mode/delete fixtures with no task VM. Recreate executor and storage service; committed bytes survive. Test expected-head conflict, crash before/after publication, lost acknowledgement, bounded streams and backup/restore. Qualify metadata/Git explicitly. The local 0.4.4 DO/R2 and native comparison passed publication recovery after a later head, quiescent object restore, and named-revision restore during concurrent edits. Workspace and release qualification remain open. |
| **PORT-5b.2 — useful bounded CodeMode** | PORT-5b.1, PORT-4a and durable effect/job receipt contract; no interpreter snapshot dependency | Compose scoped file/API calls with synthetic effects and resource bounds. Replace the harness between programs; interrupt during a call/approval and after commit before acknowledgement. Reconcile each attempt to committed, not-started, failed or unknown; retain partial edits and expose a safe recovery boundary. No blind replay, duplicate acknowledged effect, native start or secret/authority inheritance. |
| **PORT-7a — shared provider and accounting adapter** | Start with PORT-5b.1 and existing reservation/usage paths; finish native mapping with PORT-5a and the applicable broker boundary (PORT-7 for portable hosting) | Configure providers through OpenCode's supported adapters/plugins. Map native-job events and workerd durable usage into the same Aboiteau authority before the mixed-execution proof. Local read-only and writer receipts now attribute verified machine starts and elapsed time to the owning turn. Finish mapping prices, persistent-service charges and continuation calls into one reconciled cost per accepted task. |
| **PORT-5b.3 — lazy native tool job** | PORT-5b.2, workspace fencing, PORT-5a native worker and shared PORT-7a mapping; current-host broker proof or PORT-7 for portable hosting | A local public turn passed the dedicated offline VM check and returned to Stow. A second episode recovered lost acknowledgements with no additional VM start. The operator-dispatched VM writer preserved native changes and a concurrent public editor’s conflicting candidate. Public path-scoped writer admission, claim replay, revocation before launch and discarding edits after in-flight revocation passed locally. Verified local receipts now retain VM starts and duration after replay. Qualify interrupted machine ownership, pricing and portable execution. |
| **PORT-5b.4 — ship and operate the hybrid** | Prior slices, current local/native gates and bounded hosted qualification | Exercise a declared light/mixed/native workload and restart/security matrix. Light cases start **zero** native executors; the mixed case starts only its requested job and returns to light work. Record cold/warm startup, first useful output, Stow calls/bytes, memory, VM starts/active time, restore, interventions and accepted-task cost. Freeze thresholds before measurement. Ship inspect/cancel/recovery and install/upgrade/backout for both capability classes. |

A useful first deterministic scenario is: create and inspect a small project,
perform a bounded multi-file CodeMode edit, recreate the harness between programs,
request a deliberately native-only check, publish its verified revision, stop the executor, then read
and edit again without restarting it. Include a binary file and mode/deletion
changes. It passes only if expected results, one session/turn, revision fencing,
usage ownership, bounded recovery and measured native-start counts all hold.
Separately interrupt a program mid-call and verify explicit receipt-based recovery;
do not require arbitrary interpreter resume to pass this first-release scenario.
This demonstrates hybrid wiring, not general coding accuracy or production
performance. The existing representative task/fault and G1/G1-C gates remain.

#### Standalone host and cutover (retained PORT scope)

**Exit map.** The current Cloudflare-bound capability inventory, frozen surface and ordered exit gates are in [the sovereignty exit map](sovereignty-exit-map.md). It is an inventory and ordering reference only; this section owns the canonical PORT plan.

**Authority and status.** User-directed plan from 2026-11-15. Implementation
and deployment are pending. **OpenCode, Stow, and Vault are core pieces of
Aboiteau.** PORT retains them as the coding harness, workspace authority, and
credential store. Aboiteau owns supervision. Portability applies to the host,
execution infrastructure, model providers, and external integrations. Qualify
fast lightweight startup and answer state-only commands without warming an
execution.

**Vendor-neutral, Blood-first core (required).** No hosted vendor may be a
prerequisite for the product. Keep Cloudflare supported as an optional host.
Place GitHub and other forge APIs, AI provider protocols, storage bindings
and host lifecycle APIs behind replaceable adapters. Core contracts use
Aboiteau identities, data formats and decisions. A provider-specific feature
may require its selected service; disabling it must leave ordinary operation
and the complete data exit path available.

Implement portable policy, validation, state transitions and recovery decisions
in Blood. Prefer native Blood where practical and portable Wasm where needed.
Keep host exceptions limited to work such as I/O, runtime bindings or secrets
that must stay inside a trust boundary. Document the reason and scope of each
exception alongside its adapter. Reuse the same decisions across hosts and
test equivalent outcomes. These requirements preserve strict tenancy, trust
boundaries, safety gates, billing limits and accounting. They grant no
migration, spend or cutover authority.

**Harness-first execution split (2026-12-01; supersedes the November 16 target).**
The durable controller owns state, queue, holds, grants, accounting and commands.
The hybrid OpenCode harness owns the model/tool loop outside the task VM; Stow
owns the workspace independently; native execution supplies missing capabilities.
PORT-5c already answers supported state-only commands without warming execution.
PORT-5b and PORT-7a extend that separation to useful file/API/CodeMode work using
the existing OpenCode loop, not a second chat-only inference engine. Provider
choice stays in supported OpenCode adapters/plugins and trusted broker
configuration. No slice may fork the accounting path or add a Cloudflare-only
dependency to the portable core. Rivet/agentOS is a
runtime candidate/design reference, not the durable controller or workspace
authority. Commodity SQLite, Linux, language runtimes and standard protocols are
dependencies, not owners of product policy. No provider spend or infrastructure
purchase is authorized by this plan.

**Scope.** Replace every currently configured Cloudflare responsibility. First
qualify one team on one Linux host, one owning controller, private persistent
SQLite, native Stow, Vault, authenticated HTTP/SSE, Caddy and systemd. This has a
single-host failure domain; independent backup/restore is required and is not
high availability. Keep the Cloudflare adapter supported across cutover;
do not operate two writers. Multi-host control-plane failover and shared
multi-tenant hosting require later evidence and explicit ownership design.

**Target relationships.**

```text
HTTP / reference client / Slack
              |
     Caddy -> Aboiteau controller
              |-- private SQLite: conversations, authority ledger, wake intents
              |-- Vault: encrypted credentials + separately held master keys
              |-- Stow: workspace + separate trusted encrypted archive store
              `-- OpenCode harness: model loop + CodeMode / scoped file/API tools
                        `-- native job adapter -> lazy Linux/full-machine worker
```

Stow's native workspace exposes filesystem and local S3 access over the same
bytes. It does not supply distributed job ownership. Archive storage runs outside
the agent-writable workspace with separate credentials. A light profile must
preserve that authority, or explicitly detach, stop and hand off the workspace;
an independent virtual filesystem cannot become a second writable source.

**Component-by-component replacement.**

| Current responsibility | Planned replacement and code to reuse | Required proof |
|---|---|---|
| Workers HTTP/Slack/SSE + static assets | Our HTTP application on Bun, retaining `src/index.ts` routing/auth behavior and shared admission/control paths; Caddy provides TLS, static serving and reverse proxying | Same authentication, signature validation, errors and bounded SSE replay; disconnect does not cancel accepted work; trusted proxy headers cannot be forged |
| Conversation DO identity/storage/routing | Our conversation host and transaction-backed repository; extract composition from `src/conversation.ts`, reuse `ConversationStore`/pure decisions | Exclusive controller ownership, durable generation, restart reconstruction and per-conversation serialization; in-memory locks alone are insufficient |
| Global Settings DO | Our authority module backed by the private SQLite database; reuse settings, usage-source dedupe, reservations, leases and operator receipts from `src/settings-do.ts` | Cross-conversation spend/capacity decisions remain atomic; unknown markers and historical dates survive restart; no release on missing acknowledgement |
| Lifecycle SDK jobs / DO alarms / `waitUntil` | Our durable wake-intent table and bounded dispatcher; reuse job kinds, epochs, retry/backoff and recovery decisions | Domain state and required wake intent commit together; startup scans overdue work; stale jobs are fenced; timers/background promises are only wake optimizations |
| Cloudflare Containers + ports + snapshots | Our execution adapter using existing HTTP control contract; initial native profile via rootless Podman; evaluate embedded light runtime early | Generation-bound readiness, resource/network limits and confirmed shutdown; no VM-memory promise; snapshot caching optional and never the authoritative recovery path |
| R2 checkpoints/account archives | Our archive repository backed by a trusted Stow object service, with independent encrypted backup destination | Streaming get/put, size/metadata/head checks, listing/pruning, encrypted integrity and manifest publication qualified; same-host copies do not prove host-loss recovery |
| Optional D1 tenancy | Private SQLite identity/binding tables only if strict tenancy work is activated; otherwise keep dormant/remove it | No activation of incomplete tenancy or global-credential fallback; configured current installation has no D1 binding |
| Worker secrets + stored ciphertext | Our Vault backed by SQLite; master key delivered as a protected host credential; separately recoverable keys | Agent cannot read controller DB/keys; secret-free logs/exports; rotation and archive-key versions tested; encrypted storage alone is not credential containment |
| Provider Worker/RPC interception | Our trusted provider/Git broker and host-enforced execution egress | Fixed destinations/scopes, revocation and streaming; repository-controlled code cannot bypass broker or read long-lived credentials; retain R1-7a/R1-7 probes |
| Image registry | Verified, digest-pinned OCI archives loaded locally; optional standards-based registry for distribution | Fresh install works without Cloudflare registry or implicit pulls; provenance and image identity checked; light artifacts also pinned/verified |
| Wrangler build/deploy/config | Our release manifest, installer, schema migrations, systemd units and health/upgrade/restore commands | Fresh-host install, restart, upgrade and matched-data backout repeatable; no dependency on Wrangler at standalone runtime |
| Logs/traces/analytics | Our versioned correlated trace records, local query/export, private SQLite index + encrypted Stow bundles; journald logs and optional OTLP export | Operator can inspect/export offline without a vendor account; trace context survives queued work/restart; content/retention/access explicit; loss of diagnostic telemetry cannot lose authoritative usage/receipts |
| Rate-limit binding | Our authenticated-principal limiter; SQL-backed admission/quotas remain authoritative | Stable 429 contract, bounded limiter memory, restart behavior recorded; do not trust client-supplied forwarding headers; no platform DDoS-equivalence claim |
| Cron Triggers | Persisted maintenance jobs and R2-9.7 schedule occurrences. A systemd timer can wake an overdue sweep. | Explicit missed-run policy and one durable effect per alert, maintenance operation, or admitted occurrence |

**Ownership and persistence rules.**

- Start with one controller process and an OS-enforced exclusive lock on a local
  database/host identity. Each workspace/execution also has a durable generation.
  Reconstruct and inspect existing executions before admitting replacements.
  Expired leases do not prove that old processes stopped. No shared-file SQLite
  across hosts, automatic failover or ownership stealing.
  Configure and qualify SQLite durability settings (including `synchronous=FULL`
  where required for acknowledged commits). Local commit durability does not
  cover loss of the host disk; PORT-0 must declare database/workspace backup RPO
  and restore-time targets separately. Workspace RPO is the last verified
  consistent checkpoint, not an assumed continuous copy. Freeze the retired-host
  retention window before cutover; no zero-data-loss/HA promise from local WAL.
- Commit a generation-bound creation intent before starting execution. Give each
  execution a discoverable immutable identity/labels so a lost create response or
  controller death before handle persistence can be reconciled. Inspect or
  quarantine an uncertain creation; never launch another writer because a local
  process handle is missing. Stop proof covers the execution/cgroup and its
  descendants, not merely the supervisor child exiting.
- Use explicit SQLite transactions for read/modify/write and domain-state/wake
  publication. Keep network calls outside transactions: commit intent, perform
  the effect, then record acknowledgement or uncertainty. Preserve the existing
  two-authority reservation handshake rather than assuming one DB makes a remote
  provider call atomic. `KeyValueStorage` plus process-local serialization is not
  sufficient as the complete replacement contract.
- Pass one transaction-bound repository/wake writer through mutations that must
  commit together. Current DO transaction joining is implicit; separate promise
  queues or separate SQLite connections cannot reproduce it. Inject failure
  between dispatch-state mutation and job insertion and prove both roll back.
- Preserve I1–I12, including bounded dedupe, unknown `null`, dated reservation
  ownership, terminal-usage acknowledgement, durable FIFO and privileged
  reconciliation. Runtime adapters report requested/observed stop separately;
  cancellation must account for descendants and external work.
- Keep DB, Vault, archive store, runtime-management socket and broker administration
  outside agent mounts/network reach. Expose only the scoped execution-facing
  broker endpoint to its authorized execution; it must not expose management or
  secret-reading operations. Retain honest one-team scope; rootless containers
  do not establish equivalent VM isolation or cross-tenant security.
- Preserve Aboiteau's full split workspace/state recovery format initially.
  Stow portable handoff defaults can omit `.git`/`.stow` and adopt a new identity;
  they are not a drop-in session backup. Publish a new manifest only after both
  encrypted parts verify; keep old manifests and handle orphaned uploads.

**Concrete extraction/restore handoffs.** The Cloudflare lifecycle adapter
now uses portable job descriptors for handler lookup, ownership and deadline
selection. Bun tests cover stale handlers, changed owners and replacement of
an already-due wake. PORT-2 still needs a standalone durable dispatcher, a
telemetry adapter and a router independent of the Cloudflare class exports.
Keep a model-free Bun startup check for the supervisor and router as each is
extracted. [Job descriptor tests](../tests/conversation-job-descriptors.test.ts).

PORT-4 replaces `FixedLengthStream` with a counted standard stream or bounded
disk spool. Check declared length, truncation, excess bytes and cancellation;
unknown-length uploads must not buffer entire archives in RAM. Qualify the trusted
Stow object backend's actual archive/metadata contract and extend our primitive
if needed; the agent-facing Workspace S3 endpoint is not the archive store.
PORT-4/5a freeze guest workspace/registry/state paths, agent UID/GID and rootless
host mappings. Restore must preserve native Stow identity and working permissions,
or refuse an incompatible layout explicitly.

PORT-3/10 records legacy `ABO1` archive key references and original derivation
scope in an authenticated migration manifest: the archive header itself has no
key ID. Retain separately recoverable old keys or explicitly re-encrypt and
verify every retained archive before retiring them. Vault keyring rotation alone
does not migrate archives. Test old/new key restore and missing-key failure.

**Ordered implementation slices.** Each row requires an evidence receipt with
source/artifact revisions, commands, results and limitations. Sizes are relative,
not dates or completion promises. Core, storage, runtime, API/security and ops are
ownership roles; assignment happens when a slice starts.

| ID / size | Depends | Deliverable, touchpoints and acceptance | Owner |
|---|---|---|---|
| **PORT-0 / S** | Current source/invariant inventory | Freeze supported Linux architecture, data/release versions, API behavior, ownership/recovery contract, resource limits and threat model. Inventory existing data and needed keys without reading/exporting credential values. Freeze startup workload/thresholds below. Record authority/handoff decision; identify CF-specific assumptions before extraction. | core + storage |
| **PORT-1 / M** | PORT-0 | Implement transaction-backed conversation/authority repository, schema migrations, exclusive owner lock and generation checks. Extend `src/state.ts` and storage callers rather than emulate every DO API. Fault tests prove rollback, serialized mutation, stale-generation rejection, duplicate source handling and recovery after process kill. | core |
| **PORT-2 / M** | PORT-1 | Extract owned conversation supervisor and durable job dispatcher from `src/conversation.ts`, `admissions.ts`, `scheduler.ts`, `jobs.ts`, `event-stream.ts`. Same transaction commits required wake intent with state; startup sweeps overdue work; claims/epochs fence stale jobs. Prove accepted work survives controller death without prompt resend. CF-only Lifecycle classes remain in the temporary adapter. | core |
| **PORT-3 / M** | PORT-1, PORT-2 | Extract shared authority from `src/settings-do.ts`; attach portable Vault store and protected key delivery. Reuse usage/accounting/reconciliation/lease decisions. Test concurrent conversations, day rollover, unknown costs, duplicate usage, revoked authority and restarted holds. Serialize key rotation; preserve archive-key recovery separately. | core + security |
| **PORT-4 / M** | PORT-0, PORT-1 for standalone storage integration | Preserve full workspace/session recovery and add the trusted archive repository satisfying `checkpoints.ts`/restore needs without R2 types. **4a** qualifies Stow authority outside the disposable task VM, with bounded embedded-host comparison and fenced native materialization as specified in the hybrid handoffs. Test stream/metadata/partial-write/key faults and independent-host restore; the agent-facing workspace is not the trusted archive store. | storage |
| **PORT-5 / L, split** | PORT-0; PORT-2/4 for standalone integration | Qualify **5b.1 → 4a → 5b.2** first. In parallel prepare **5a**, reusing native control artifacts for generation/restart/stop/descendant fencing; qualify its broker boundary and **7a** usage mapping before **5b.3**, then finish **5b.4** shipment. Use PORT-7 for the portable broker. Reuse upstream harness/environment seams; record supported operations/startup and ship qualified light plus native capabilities without authority-widening fallback. | runtime + storage |
| **PORT-5c / S** | PORT-0 | **DONE locally, 2026-11-16** — Harness-first commands: `!status`, `!stop`, `!help`, `!usage`, `!workspace*`, `!checks`, `!repo` answer from durable state with no execution running; session-dependent commands (`!sessions`, `!model`, `!answer`, `!cancel`, `!new`) say they need an execution instead of starting one. Acceptance: with no execution available each harness-only command answers in one round trip, `!status` reports `Runtime: cold`, and no lease, container start or checkpoint is observed. | core |
| **PORT-6 / M** | PORT-2, PORT-3; qualified 5b/5a for the capabilities exposed | Host existing HTTP/SSE and Slack operations through one engine; static assets/TLS via Caddy. Replace `waitUntil` correctness dependencies with persisted work. Test reconnect, approval delivery/retry, queue/steer/interrupt and slow subscribers across light work and native jobs. Preserve current public contracts; any R1-4 schema changes remain separately versioned/coordinated. | API |
| **PORT-7 / M** | PORT-3, PORT-5a; 5b for light claims | Replace Worker-specific provider egress with our trusted broker and execution-specific network enforcement. Reuse fixed-scope protocol and credential probes. Fresh secret-free execution; block direct bypass, redirects and cross-workspace access; exercise revocation and descendants. Inventory legacy credential-bearing seeds for explicit migration; never declare them safe by re-encrypting. | security + runtime |
| **PORT-7a / M** | PORT-5b.1; existing authority; PORT-7 for portable broker transport | Integrate OpenCode's supported provider adapters/plugins and workerd durable usage into the existing reservation/accounting/settlement authority. Preserve operation/message/turn/job correlation and deduplicate observed usage through escalation. A deterministic provider plus a separately authorized live adapter must pass the same fixtures before provider-parity claims. No independent chat-only model loop; no new inference port or provider-host special case in conversation policy. | core + security |
| **PORT-8 / M** | PORT-3, PORT-4, PORT-6, PORT-7 | Deliver versioned install/release commands, Caddy/systemd configuration, verified OCI/software artifacts, protected secrets, rate limits, maintenance, local trace inspection/export, redacted logs/metrics/alerts and resource/disk caps. No mandatory registry, SaaS control plane or telemetry endpoint. An operator installs/backs up/upgrades/restores on a fresh Linux host. | ops |
| **PORT-9 / M** | PORT-1…PORT-8; light profile only after 5b passes | Run shared correctness, API/security and fixed fault matrix on standalone host; qualify startup/idle/memory/operator costs. Exercise real Linux processes, native Stow, archive service and restart boundaries with deterministic provider first. Any live provider test needs a separate recorded budget. Failures remain in denominators. | verification |
| **PORT-10 / M** | PORT-0 inventory; tooling after PORT-3/4; rehearsal after PORT-9 | Build privileged versioned export/import for conversation state, queue/approvals, ledger sources/holds/unknowns/receipts, settings, identity, checkpoints and key references. Map CF DO names/IDs and R2 keys without breaking reservation ownership or encryption scope. Rehearse on copies, compare counts/digests and prove unsupported/ambiguous records fail visibly. | core + storage + operator |
| **PORT-11 / S** | PORT-G below, PORT-10 rehearsal, current-scope security/release checks | Cut over once: freeze ingress/admission, stop or explicitly retain unresolved execution, prove no old writer, consistent DB/export + checkpoint backup, import/verify, then route callers. Retain unresolved work/holds without resending prompts. Record backout before and after first standalone dispatch; no stale-snapshot rollback. | operator |
| **PORT-12 / S** | PORT-11 + backout/restore drill + recorded retention window | Remove retired CF workers/DO/container apps/buckets/registry/cron/rate-limit resources only after retained-data inventory and recovery acceptance. Keep CF imports, builds and configuration confined to the optional Cloudflare adapter and its checks. Verify standalone release, CI, operation and restore with CF credentials and domains absent; retain historical receipts. | ops |

PORT-4 and PORT-5 qualification may proceed alongside core extraction where
their stated prerequisites permit. PORT-5b's model-free compatibility discovery
starts after PORT-0 and can use the current controller. Standalone integration
still needs PORT-2/4; controller-host migration must not delay the off-VM proof.
Do not create both a Rivet controller and our
controller, a general multi-cloud SDK, or a new agent loop. An execution adapter
must preserve OpenCode behavior; an ACP/session wrapper is not assumed equivalent
to the currently pinned native server and durable usage log.

**API and migration details (PORT-0/5/6/10).** Preserve the native runtime-upgrade
API's `expectedPlanID` fence and digest-pinned OCI `targetImage`. A light profile
requires an explicitly versioned target/plan representation; never put a different
artifact kind in `targetImage`. Migrate or visibly block existing pending upgrades,
and verify restored session/history plus durable-event support before completing
one. Basic host extraction does not require new public message/status schemas;
R1-4 remains separately scoped.

Migration inventories must include separately persisted SSE `seq`/`events`, dated
`tombstones:*` with original retention, SDK-owned SQL wake jobs, pending runtime
upgrade/close intents, dedupe/usage cursors and permanent unknown/operator receipts,
not only `ConversationState`. Reconstruct jobs from supported intents with fresh
owner generations; do not copy SDK internals as an executable queue. Preserve
sequence continuity for existing `Last-Event-ID` clients, then test reconnect and
retry of a previously accepted request. Do not widen bounded dedupe into a
permanent exactly-once promise.

<a id="customer-held-data"></a>
**Customer-held data and privacy by design · P0 requirements.** Security,
Control Plane and Runtime own these checks under WP-04, PORT and G1.
Document where each data class is processed, who can decrypt it, where
copies persist and how to delete them. Minimize collection at source.
Keep operational receipts separate from content and training consent.

- Require customer-held encryption keys for retained customer data and
  traces. Test isolation by tenant and purpose, key rotation, revoked or
  missing keys, encrypted backup restore and deletion across indexes and
  exports. Refuse plaintext fallback. Disclose what the executor and
  selected provider can see while processing.
- Gate any zero-content retention path separately. Require explicit selection,
  qualified provider behavior and a clear warning about unavailable replay.
  Identify who processes plaintext in transit and the exact retention boundary.
  Inject distinctive synthetic content into success, failure and interrupted
  requests. Verify no content persists in stores, backups, diagnostics,
  traces or retries. Keep only authorized minimal accounting and safety
  metadata. Refuse unsupported requests without falling back to retention.
  Where this precludes required proof, withhold acceptance. No provider,
  deployment or compliance claim follows from local tests.

**Trace ownership — required product behavior (2026-11-15).** It must be easy for
an operator to own the records needed to explain an agent run. This includes
the execution timeline and available model/tool activity, not only infrastructure
spans. No Cloudflare dashboard, SaaS collector or external account is required to
capture, inspect, retain, back up or export the supported trace data.

- **Owned record contract (PORT-0/2).** Define versioned records with trace/span
  IDs, parent/link relationships, operation/attempt IDs, conversation/workspace,
  OpenCode session, reservation/job/runtime generation, timing, outcome and
  source sequence where available. Allocate/persist correlation locally even
  with tracing/export disabled; propagate context through our HTTP control
  calls and queued jobs. After restart, append a linked recovery attempt; do not
  pretend a crashed process completed its span. Validate incoming context and
  keep it separate from authorization. Use W3C Trace Context conventions and
  OTLP as an optional export protocol, not a supervisory dependency.
- **Coverage and honesty (PORT-2/5).** Correlate admission, queue/dispatch,
  OpenCode's exposed model/tool events, broker calls, approvals, Stow activity,
  checkpoint/restore, requested/observed stop and accounting/reconciliation.
  Capture available message/tool/usage identifiers rather than reconstructing
  missing events as facts. Record unavailable, omitted, truncated or dropped
  data explicitly. Owning traces does not grant access to a provider's private
  internals or make nondeterministic execution replayable.
- **Local operation (PORT-3/4/8).** Private SQLite holds the searchable index and
  bounded trace spool; Stow stores encrypted, versioned trace/payload bundles
  outside agent reach. An operator can inspect a run by ID, filter its timeline
  and export an integrity-checked bundle with a manifest, JSON/JSONL records,
  permitted payloads, artifact versions and capture/gap metadata. The index can
  be rebuilt from retained bundles. Ship one documented local inspect/export
  command; first acceptance is CLI/offline inspection, with no new dashboard
  platform required. Mark proposed commands as unimplemented until shipped.
- **Content and lifecycle (PORT-0/3/8).** Default to allowlisted operational
  metadata; captured prompts, completions, tool arguments/results and file
  contents require an explicit operator policy. Redact before persistence and
  export, bound payload/queue/disk sizes, and configure retention, sampling and
  deletion. Protect bundles/keys separately and scope access to the operator or
  authorized workspace. A trace ID is not a bearer credential. Trace deletion
  must not erase permanent accounting/reconciliation evidence or cross another
  workspace's data; migrations preserve trace references and retention policy.
- **Failure semantics (PORT-2/9).** Authoritative acceptance, usage and operator
  receipts remain durable under existing transaction/retention rules, separately
  from sampled diagnostic spans. Publish critical transition evidence through
  a transaction-bound local outbox; keep export asynchronous and idempotent.
  Remote collector failure cannot block execution or lose accounting. Local
  trace overflow/storage failure must surface a bounded, operator-visible gap
  with dropped-count/time information; if the authority DB cannot persist a
  required transition, normal admission fails closed. Never promise complete
  capture after a failure or sampling decision.

**Trace acceptance (PORT-9 / PORT-G).** With external collectors and Cloudflare
unavailable, run the deterministic task, approval, checkpoint, controller-restart
and ambiguous-dispatch cases. Locate each run locally and export/inspect its
timeline on a second machine without source-system access. Verify correlation
across attempts, ordering/gap metadata, content policy/redaction, access denial,
retention/deletion, index rebuild and encrypted backup restore. Stop the exporter
and exhaust its bounded spool: accounting remains correct and trace loss is
visible. Compare startup/latency/RSS with tracing enabled and disabled on the
frozen PORT workload; trace ownership must fit declared resource budgets.

**Current gap and standards.** `src/telemetry.ts` imports Cloudflare tracing and
returns no trace ID when that tracing is off. `src/conversation/telemetry.ts`
already provides a versioned allowlisted lifecycle envelope and optional sink,
while `src/log.ts` emits JSON lines. Reuse these paths, replacing platform context
and adding local persistence/correlation rather than building a second event
engine. These trace ownership features are planned, not present qualification.
[W3C Trace Context](https://www.w3.org/TR/trace-context/),
[OTLP](https://opentelemetry.io/docs/specs/otlp/),
[optional local Collector pattern](https://opentelemetry.io/docs/collector/deploy/agent/).

**Optional trace contribution for later training (TRAIN, 2026-11-15).** Offer a
separate, default-off permission to contribute selected traces for specified
Aboiteau model training/fine-tuning. Local trace ownership, ordinary operation,
support exports and evaluation do not imply training permission or upload. Do
not enable a cosmetic consent checkbox before the receiving/eligibility pipeline
exists. This optional track follows owned-trace capture/export; it does not block
PORT-G, authorize model training runs, or replace OpenCode as the harness.

**Operator opt-in intent recorded (2026-11-15).** The workspace operator stated
“Also we opt in to traces” for the active `#arfin-test` canary. Existing
operational tracing is already enabled; no capture policy was expanded. Record
this prospective participation intent in
[the operator receipt](evidence/arfin-trace-opt-in-2026-11-15.json). It is not an
executable training grant: eligible repositories/payloads, recipients and
retention/withdrawal terms remain unresolved, and the owned export/receiving
pipeline is unimplemented. No historical traces were selected, no training
upload or run was started, and no third-party provider training is authorized.
Resolve the remaining scope through TRAIN-0 before activating contribution;
this intent does not close TRAIN or owned-trace gates.

- **Specific choice and authority.** An authorized workspace/project operator
  chooses eligible repositories, content categories, recipients, stated training
  purpose, retention and whether future eligible runs may be contributed. Show
  this information at opt-in, independently of essential service terms. Keep
  evaluation-only use distinct from training use; no automatic permission for a
  third-party model provider's own training, redistribution or unrelated use.
  Check authority over code, conversations and third-party material; admin access
  or redaction alone does not establish all required rights/consents. Require
  suitable contribution terms/privacy review before external rollout.
- **No retrospective blanket grant.** Default to future eligible runs. Historic
  traces require separate selection/review. Local capture policy must explicitly
  permit any prompt/tool/code content needed for training; metadata-only traces
  are never silently expanded into full payload capture. Normal core/API use and
  local export continue when contribution is off or unavailable.
- **Controlled transfer.** Build a separate minimized/redacted contribution bundle
  from approved local traces; show what will leave the host. Initial delivery is
  explicit operator-reviewed export/upload. Automatic future delivery is a later
  explicit setting under the same scope checks. Keep project deny rules and
  exclusions for secrets, credentials and unauthorized/confidential content;
  scanning/redaction reduces exposure and is not an anonymity guarantee. Use
  authenticated encrypted transport and a separate receiver/store; owning local
  traces does not give Aboiteau remote access to them.
- **Provenance and eligibility.** Persist a versioned grant and revocation record:
  granting principal/authority, workspace/project scope, purposes, recipients,
  terms/policy revision, time/effective period and allowed payload classes. Bind
  each contribution to its bundle digest and receipt; retain derivation from
  source trace to sanitized sample, dataset snapshot and training/model version.
  Recheck current permission at export, ingestion, dataset assembly and job start;
  revoke queued eligibility on scope/permission changes. Quarantine missing or
  mismatched grants; never train from the operational trace archive directly.
- **Withdrawal and retention.** Off stops new contributions and future training
  eligibility for affected records. Define and implement deletion of retained
  contributed payloads/derived samples and backup expiry, while retaining only
  justified minimal consent/deletion receipts. Track already consumed datasets
  and trained model versions. Explain before opt-in how withdrawal affects each
  stage; do not promise that deleting a trace instantly removes its influence
  from already trained weights. Resolve trained-model handling and downstream
  processor obligations before launch, rather than treating opt-out as merely a
  UI flag. Local trace retention and central contribution retention are separate.
- **Useful learning data.** Where authorized, preserve task intent, exposed
  model/tool actions, final patch/artifact references, actual check results,
  human corrections and outcome labels, plus model/harness/policy versions and
  capture gaps. Distinguish observed success/failure from a self-reported agent
  claim. Keep training and held-out evaluation sets separated by task/repository
  to avoid learning/evaluating on the same contributed work.

| Slice | Depends | Acceptance |
|---|---|---|
| **TRAIN-0 — permission/data contract** | Owned-trace contract | Freeze purposes, contributor authority, recipients, categories, retention/withdrawal and rights terms; default-off configuration and project deny rules; no retroactive grant |
| **TRAIN-1 — contribution bundle** | Local trace export, TRAIN-0 | Operator can preview/redact selected content and explicitly export/upload; digest/grant bound to idempotent receipt; off/denied/unavailable sends nothing; failed transfer cannot block task execution |
| **TRAIN-2 — receiver and dataset eligibility** | TRAIN-1 | Separate store, access/retention enforcement and provenance index; fail closed on absent/revoked/wrong-scope grants; no operational-archive ingestion; withdrawal invalidates queued exports/dataset eligibility |
| **TRAIN-3 — qualification before offering opt-in** | TRAIN-0…2 | Synthetic end-to-end cases prove no upload/use when off, explicit historic selection, project isolation, redaction, revoke races, retry/dedupe, deletion/backup expiry and sample-to-dataset lineage; processing/notice terms reviewed; no real training needed to qualify contribution |

Design reference: Canadian privacy guidance calls for specific, understandable
collection/use/disclosure purposes and distinguishes optional uses from essential
service processing. This is a design input, not a finding of legal compliance in
every deployment or permission to use all trace contents.
[Meaningful consent](https://www.priv.gc.ca/en/privacy-topics/privacy-for-businesses/appropriate-handling-of-personal-information/collecting-personal-information-and-consent/consent/gl_omc_201805/),
[generative-AI privacy principles](https://www.priv.gc.ca/en/privacy-topics/technology/artificial-intelligence/gd_principles_ai/).

**Hybrid and startup acceptance (PORT-5b).** Qualify the pinned OpenCode harness,
workerd/portable hosting, CodeMode and Stow tool seams first. Rivet and other
light runtimes remain references for a demonstrated missing capability, not a
prerequisite or replacement agent loop. State-only operations must need neither
a model nor native execution; qualified file/API/CodeMode tasks must start zero
task VMs. Native shell/package/test operations are qualified native jobs with
explicit capability and workspace handoff, rather than mandatory light-profile
features. Verify the appropriate mount, permission, mode/symlink/rename and
session backup contracts; a generic S3 mount proves none of them. Reject silent
workspace-authority replacement, an extra model loop or privilege-widening
fallback. Use the detailed [hybrid handoffs](#hybrid-execution).

Freeze at least 30 fresh-execution and 30 warm repetitions per compared profile,
same host resources/repo/restore bytes/harness, no provider needed. Measure runtime
creation, Stow-ready, OpenCode-ready and first useful command separately; report
p50/p95, RSS, failures and total host footprint. Proposed light target, frozen in
PORT-0 before execution: first workspace command p95 <=500 ms on a warm host with
cached artifacts; harness-ready p50 <=3.5 s / p95 <=5 s. Also report empty-cache,
new-host and restored-workspace costs separately. These are targets, not observed
results; a fast empty VM alone passes nothing. Also compare the same declared
light/mixed/native tasks under all-native and hybrid execution, including VM
starts/active time and Stow transfer cost. A failed light profile remains
unsupported and hybrid shipment stays open. Native portability can qualify on
its own, but is not completion of the user-directed hybrid target.

**PORT-G — standalone qualification and cutover gate (OPEN, not started).**
Require all of the following, with the supported execution profile named:

1. Demonstrate fresh install, ordinary use, data export and transfer to a
   second host, backup, restore, upgrade and rollback with no Cloudflare
   account, SDK, registry or service. Exercise the full path with Cloudflare
   access disabled, including artifact acquisition and recovery. Require no
   Rivet Cloud account, hosted supervisory core or vendor credentials for
   core operation. Record which adapters were used. Replace or remove each
   hosted dependency and verify that state, ownership, policy and accounting
   survive the change. Keep optional integration traffic separate from
   evidence for the core.
2. State + wake atomicity, controller kill/reboot, stale job/generation,
   lost dispatch/create acknowledgement, controller death with live descendants,
   failed whole-execution stop, failed checkpoint/restore,
   duplicate usage and unresolved-cost cases preserve I1–I12. Freeze case IDs
   before execution; raw receipts include unsuccessful attempts.
3. Native filesystem tests preserve `.git`, `.stow`, workspace identity, full
   OpenCode state and accounting references. Host-loss restore uses independent
   storage and separately recoverable keys; test missing/corrupt backups.
4. Public API/reference client and configured Slack behavior retain the same
   execution/accounting outcomes. Existing R1-4 and G1-C gaps remain named; a
   host move does not silently claim their completion. All existing required
   regression/build checks plus native host/runtime tests pass for changed code,
   following the host-specific gate transition in §7.
   Trace ownership/coverage, offline export, access/redaction, restart correlation
   and bounded failure behavior pass the trace acceptance cases above.
5. Real execution credential/egress and stop probes pass for the claimed profile.
   One-team scope is explicit. G1 tenancy claims still require R1-5/6/7/9; no
   rootless/WASM/security superiority claim follows from library docs.
6. Export/import ownership mapping, key recovery, consistent backups and backout
   rehearsed. Before new dispatch a quiescent original can be reactivated only
   after the target is fenced. After new dispatch, fence/stop target and migrate
   its latest authority/usage/unknown records back, or remain paused for operator
   reconciliation. Never reopen the old snapshot as an independent writer.
   Retaining unknown accounting/execution records does not authorize leaving an
   old writer running: if termination/exclusive handoff cannot be established,
   quarantine the old execution and keep replacement dispatch paused.
7. For the user-directed hybrid shipment, PORT-4a/5b/7a acceptance
   passes on the supported artifacts: useful light work starts zero task VMs,
   native work is a fenced job in the same session/turn, Stow survives executor
   destruction, and return to light work preserves committed bytes, grants and
   usage ownership. Bounded CodeMode interruption reconciles durable effect/job
   receipts with an explicit recovery outcome; full interpreter resume under
   R0-24 is a later enhancement. A standalone native-only result does not close
   this item.

PORT-G does not close G0/G1/G1-C/C0. A controlled cutover needs current-scope
release checks; dependable-task/pilot claims retain their product gates. The
existing 150-attempt comparative matrix and its unapproved spend are unchanged.

<a id="portable-work-delivery"></a>
#### Portable work delivery plan · 28 December 2026

**Outcome.** A small team can give one agent a bounded coding task, lose the
client, executor or host, and still determine what changed, who authorized
it, what it cost and whether to accept it. The team can take the work and
its evidence elsewhere without retaining access to a hosted vendor.

**Where to start.** Run three checks against the same pinned input.
Workspace and Assurance recover the exact patch. Accounting and Runtime
preserve its unresolved reservation. Security checks every grant at the
point of use. The first integrated review asks: **can
another authorized person accept or refuse the recovered result without
trusting the original agent, spending again or disturbing later work?**
Until that passes, prioritize the missing evidence over another adapter.

**First integrated demonstration.** Extend the [joined fixture](../bench/hybrid/standalone/joined-p0-proof.mjs)
that lets an agent edit `contract.json` while `consumer.json` remains
read-only. Require the existing contract checks and a reviewable patch.
Forbid external publication. Kill the executor after Stow commits the
edit but before the controller receives its reply. Advance the workspace head with a different authorized edit. From a
fresh client, find the original turn, reconstruct its **exact** change, and
run a separately controlled check against that revision. Show the reviewer
the diff, evidence, remaining budget and any unresolved cost. The original
prompt must never be sent again. Run a refusal case with a substituted
revision, even when it contains identical bytes.

Use local Git, deterministic fixtures and synthetic credentials. A passing exercise proves one workflow. It
cannot establish that an AI completed a real task or that another machine
can safely assume control.

**Scope and baseline.** This section connects the [P0 delivery order](#objective-priority)
to the [standalone gates](#standalone-host-and-cutover-retained-port-scope).
It preserves [I1–I14](#3-standing-invariants), the [gate ledger](#current-gate-ledger)
and the [ordered exit dependencies](sovereignty-exit-map.md#ordered-exit-sequence).
The [register](../TODO.md) owns assignments and status.

| Evidence at `4c3095d1` | What remains to demonstrate |
| --- | --- |
| [Blood observation policy and host checks](https://github.com/chester-hill-solutions/cf-opencode/pull/1164) passed 1,792 native tests and 30,724 comparisons. The Wasm module has zero imports. | Apply the same portable decisions in every supported host. Measure policy coverage by behavior and failure case; export count cannot measure migration progress. |
| [#1167](https://github.com/chester-hill-solutions/cf-opencode/pull/1167) retained one unresolved Settings hold, one mock prompt and the observation owner through packaged Linux restart, clean same-host copy, upgrade and rollback. | Check due delivery, stale tokens and a separate terminal receipt replay before moving to independent recovery. The current [clean-host CH-24 checklist](clean-host-acceptance.md) requires a hold-bearing release and backup/restore evidence. Process restart alone cannot pass it. |
| [Image qualification](https://github.com/chester-hill-solutions/cf-opencode/pull/1165#issuecomment-8167327151) covered cold restore, interrupted work and image changes. Production uses Cloudflare. | Demonstrate independent installation, key custody, storage-loss recovery and replacement of hosted dependencies. Keep the existing production writer until cutover is separately approved. |
| [Joined recovery](../tests/joined-p0-recovery.test.ts) already checks one synthetic turn, lost acknowledgement and a fixture verdict with no authority. | Bind an independent verdict, recovered effect and accounting record to one approved Objective in the same run. |

##### 1. What survives replacement

Use the **Objective and its reviewed revision** as the unit of work.
The turn records execution. An attempt identifies who acted. An operation
identifies one effect. A receipt records what was observed. Reconstruct this
view from existing owners; do not introduce another task schema, queue,
database or interpreter.

| Durable question | Source of truth | Required behavior on reopen |
| --- | --- | --- |
| What did the user authorize? | Objective revision, owner, criteria, permissions, limits and target | Resolve the same tenant, agent and workspace. Recheck current access. A saved approval cannot authorize a changed target. |
| Was anything sent or changed? | Turn, dispatch intent, operation ID, job handle, receipt and cancellation state | Query by original identity. Show uncertainty if a receipt is missing. Only observe or reconcile an ambiguous effect. |
| Which bytes count? | Stow workspace identity, parent and selected revision, Git base, tree, patch digest and checkpoint references | Read the named result after head movement. Keep subsequent work intact. Refuse a mismatched parent, mode or identity. |
| What is still owed? | Settings reservation ID, original UTC day, scope, terminal usage and deduplicated usage sources | Distinguish reserved, measured and unknown amounts. Unknown stays `null`; a day change, stop or restore cannot release the hold. |
| What may happen next? | Durable FIFO, owner generation, wake token, deadline, approval and policy revision | Only the current owner may act. Preserve queue order and retry deadlines; stale or duplicate delivery has no second effect. |
| Why trust the result? | Criterion, checker inputs, exact result, reviewer identity, verdict and supersession record | A new client can verify the evidence without the original model. Retain prior verdicts as history when inputs change. |

Memory can supply relevant context under [§5.8](#58-memory--soul-team-user-and-a-decision-filter).
It cannot issue grants or establish that an effect occurred. Rebuild a small
handoff from the records above, including missing facts and unresolved
decisions. Preserve private OpenCode state for supported same-harness
restores. Cross-client verification must work with an empty context window.
A portable handoff promises no continuation of process memory or hidden
model state.

##### 2. Who makes each decision

| Responsibility | Implementation direction | Test that keeps it portable |
| --- | --- | --- |
| Admission, capability checks, placement, retries, ownership, reconciliation, settlement and acceptance | Blood owns deterministic policy. Pass the minimum validated facts; return a decision, reason and allowed next action. | Run the same success, refusal and ambiguous cases natively and through the zero-import Wasm ABI. Compare outcomes with the existing path before deleting it. |
| Durable commit and lifecycle | A thin host reads clocks, rechecks identity and generation inside transactions, owns locks, process supervision, streams and OS enforcement. Start with the checked SQLite journal and explicit directory sync. | Reopen from a fresh process. Interrupt each commit boundary. Verify that stale writers fail and that jobs and state cannot diverge. |
| Files and checkpoints | Stow owns workspace revisions. A separate operator-controlled encrypted archive holds verified workspace and session data. | Replace the executor, move the head, restore on clean storage and verify binary bytes, permissions, `.git`, `.stow`, identity and session references. |
| Reasoning and tools | Retain the OpenCode loop. Use bounded tools for light work and a fenced native job only when required. Brokers mediate provider, Git and connector access. | State reads start no model. Light work starts zero task VMs. Native work returns a verified revision under the same owner. Denied operations cause no external effect. |
| Public access and evidence | Work, CLI, HTTP/SSE, Slack and MCP use the same control decisions. Keep hosted services optional. | Reconnect through a different authorized client; compare status, missing evidence, decisions and costs. Local Git plus patch download must work with publication disabled. |

**Blood migration rule.** For each changed decision, record its current
owner, inputs, effects, callers, failure tests and remaining host exception
in the existing work item. Start with the decisions the next recovery test
needs. Reuse [session policy](../blood/backend/session_host.blood) and
[Stow writer checks](../blood/backend/stow_native_writer.blood). Move pure
validation and transitions together; retain platform parsing, key custody,
I/O and transaction fencing where they can be enforced. Prefer native Blood
where the host can run it. Keep the Wasm binding for constrained hosts.
Do not maintain divergent policies or silently fall back on refusal.
Require reproducible builds, ABI checks, no new quality debt and a reason
for every remaining host-owned rule. Keep the dependency-free dispatcher
contract until its offline callers have an equivalent tested path.

**Stow release decision.** Keep **0.4.4** pinned. Its published workspace
contract is the baseline for all current work. A stable Blood Stow release
triggers a separate compatibility review. A release candidate cannot
trigger adoption. Verify supported artifacts and migration scope; test the
new release on disposable copies with concurrent writes, lost acknowledgements,
revocation, restart, byte and metadata comparison, and rollback to an
untouched backup with the matching old binary. Require both workspace and
archive evidence. A local object-store converter alone cannot establish
session compatibility. Never convert the live store in place. Keep this
upgrade separate from host cutover so failures can be attributed and reversed.

##### 3. Delivery order and ownership

The Engineering Manager assigns an implementation owner and independent
reviewer before each change. The rows below describe acceptance in dependency
order. Start the first three in parallel on trusted fixtures, prioritizing the
credential boundary before executing any repository code. Early prototypes
can expose blockers; production authority moves only in the order specified
by the exit map. No calendar commitment depends on a vendor release.

| Step and accountable role | Deliverable and prerequisites | Exit evidence |
| --- | --- | --- |
| 1. Recover one result · WP-01, WP-08, Workspace | Freeze the example, criteria, identities and fault points. Join the existing Stow/Git recovery and exact-revision checker to the Objective. | Authorized fresh read, one accepted result and one independent refusal; altered evidence, self-approval and revoked access fail. Original effect count stays one. |
| 2. Preserve the hold · Accounting and Runtime, PORT-1/2/3 | Exercise real Settings and the checked ledger in the opt-in packaged Linux fixture. Persist a dispatched turn, unresolved hold, receipt references, queued successor and due wake. Kill and reopen with sockets denied. | Same IDs, date, exposure, queue and deadline after restart. No new prompt, grant or release. A separate known-usage case settles once after acknowledgement. Then test consistent backup/restore against CH-24. |
| 3. Constrain execution · Security and independent QA, WP-04, G1 | Map every capability to subject, operation, destination, budget, expiry, revocation and enforcement point. Keep authority, credentials, backups and management endpoints outside the executor. | Denied or revoked operations have zero effects. Resolver failure starts no work. Verify containment and observed stop on the actual target before widening trust. Keep trusted repositories only meanwhile. |
| 4. Prove durable authority · Storage and Runtime, #456 → #452/#458/#459 → #481 | After step 2, qualify the journal under storage loss. Couple state and wake persistence; reconcile Settings across transaction boundaries. Exercise old generations after restart and delayed acknowledgements. Inventory every job kind. | Independent loss and recovery evidence; one valid writer, one logical wake, no second charge. Unsupported jobs refuse explicitly before admission. Do not promote a clean reopen to durability evidence. |
| 5. Secure the backup · Storage and operator, PORT-4/4a, #455 | Once the authoritative state and supported jobs qualify, freeze writers and reconcile in-flight work. Bind ledger, Settings, conversation, wake, protected session and Stow checkpoint to one consistent recovery point. | Verify both encrypted parts before publishing the manifest. Independently held keys and a trusted freshness record reject older valid backups, missing pieces and wrong namespaces. Use the [custody procedure](custody-acceptance.md). |
| 6. Operate without a vendor · Platform and client owners, #475, PORT-5–9 | Qualify the installed service, caller surfaces, identity, lifecycle, traces and outbound controls. Prepare artifacts independently; run the supported profile without Cloudflare SDKs, registries, credentials or endpoints. | Pass clean-host, API, hybrid execution and failure cases with original services disabled. Record dependencies from acquisition through recovery. Repeat with each hosted integration removed or replaced. A deterministic provider qualifies mechanics only. |
| 7. Move hosts · Runtime, Storage and operator, PORT-10 | After PORT-9, transfer a versioned export to an independent Linux host. Keep dispatch disabled during import. Recreate local identity and grants, compare record counts, provenance, ledger balances and workspace hashes. | Pass the two-host drill below, including backout. Independently verify the redacted result without keys or original service access. Retain the protected recovery bundle separately. |
| 8. Qualify release · Product, QA and operator, PORT-G/11/12 | Review the full evidence and unresolved limitations against the named profile. Require separate approval for any cutover. Plan retention, rollback ownership and retirement of each resource. | No competing writer. The selected host can operate and recover independently. Retire only after the retention window and recovery acceptance. Preserve the optional Cloudflare adapter. |

**First reviewable changes.** Keep the existing CH-24 packaging change
bounded to an opt-in synthetic fixture. Follow it with the negative restore
cases and the known-usage control. Join its receipt to the recovered coding
result in step 1. The reviewer must be able to trace one Objective → attempt
→ operation → Stow revision → check → decision and the matching reservation
→ usage or unresolved marker. A missing join is a failed case. Do not infer
a pass by combining unrelated green test runs.

**Planning checkpoints.** Use evidence rather than dates to move between
steps. At the first review, bring the frozen case IDs, actor and permission
matrix, baseline receipts and the first failing boundary. At the next
review, replay the joined exercise from an empty client twice, first with
a verified result and then with a revoked grant. Schedule the storage-loss
drill only after recording the hardware, failure model, isolation, backup
owner and independent verifier. Decide on each new host or executor only
after measuring what the previous step could not provide.

**Implementation handoff.** Use the existing fixtures as regression entry
points. Where they pass today, add the missing failure before changing the
production path.

| Review | Extend | Evidence required by the reviewer |
| --- | --- | --- |
| Recovered result | [Repository continuity](../scripts/repository-runtime/continuity.ts), [reader](../bench/hybrid/authority/reader.ts), [coding decision](../bench/hybrid/authority/coding-decision.ts) | Kill a real process in addition to simulating a lost reply. Verify the captured parent, tree and patch against independent inputs. Persist the authorized verdict without granting publication. |
| Hold and wake | [Settings authority](../scripts/standalone-settings-authority.ts), [session recovery](../scripts/standalone-session-recovery.ts), [joined accounting tests](../tests/standalone-joined-accounting.test.ts), [installer rehearsal](../scripts/standalone-install/rehearse.ts) | Stop at each persistence boundary. Reopen with no traffic. Compare owner, pending jobs, balance and source IDs before and after duplicate delivery. Prove the ordinary service cannot select the synthetic profile accidentally. |
| Durable storage | [Ledger](../scripts/standalone-workspace-ledger.ts), [barrier tests](../tests/standalone-workspace-ledger-barrier.test.ts), [checkpoint path](../scripts/standalone-checkpoint.ts) | Record failures at write, sync, rename and restore. Show which recovery point was durable. Require independent evidence before granting authority to a restored copy. |
| Client and execution parity | [Conformance runner](../bench/hybrid/conformance/run.ts), [tests](../tests/portable-conformance.test.ts), [credential boundary](#credential-boundary) | Compare effect counts, grants, errors, event gaps and final state on identical inputs. A paired run is distinct from an actual host transfer. |

##### 4. How the product becomes independent

**Public contract.** This plan changes no API or stored schema. Before
implementation, publish a coverage table for each named host and client:
supported, refused with reason, or unverified. Test denials as carefully as
success. The installed default profile starts with no conversation bindings.
A fixture credential cannot become a real identity. Provision one private
team through an explicit operator action before claiming ordinary use.

| Surface in the current tree | Next implementation and review |
| --- | --- |
| [Objective route](../src/objective-route.ts) and [record](../src/objective-record.ts) | Separate the Worker session and Settings binding from the decision. Preserve owner checks on `GET/PUT /api/objectives/:id` and its actions. Wire a read-only projection first. Review an authorized coding verdict separately from the existing text review. |
| [Conversation routes](../src/fetch-router.ts) and [standalone Fetch](../scripts/standalone-fetch.ts) | Match message/replay, turn lookup, reply and event recovery. Portable queue cancellation and one-time permission do not cover active stop, questions or steering. Add one tested operation at a time. Never reinterpret unsupported input as plain queued work. |
| [Control](../src/conversation/delivery-controls.ts) and [event replay](../src/conversation/event-replay.ts) | Reconnect with a retained cursor, then an expired cursor. On a gap, reload durable status. Distinguish requests to stop, observed termination of all descendants and final settlement. Never use an event alone as an audit record. |
| [Memory](../src/conversation/memory-port.ts), [accountability export](../src/accountability/export.ts) and [verification](../src/accountability/verify.ts) | Recheck the audience on each read. Exercise context omission, revocation and deletion. Wire export to authorized sources, exclude secrets and reusable grants, and verify offline. Record what is missing. Keep recovery data separately protected. |

For an incompatible change, require a versioned contract, retained-data
migration, explicit refusal by older consumers and a tested backout. Run the
same request through both supported hosts and the reference client. Compare
durable outcomes and errors. Keep third-party SDKs, account IDs and hosted
identity assumptions out of the core. Protect the portable builder, CLI,
scheduler and supervisor with [import checks](../scripts/portability/boundaries.ts).
Also test artifact acquisition, DNS and runtime behavior with hosted endpoints
unavailable; an import scan alone misses network dependencies.

**Replacement tests.** Vary one dimension per trial. Keep the Objective,
criteria and workload fixed. Follow the [successor decision](#objective-priority)
and [portability cases](#objective-portability).

1. **Client:** close the submitting client at a pending decision. Reauthorize
   another client, recover the same request and resolve it once. A revoked
   user receives no private data. No extra agent, grant or charge.
2. **Executor process:** recreate the same OpenCode profile with the original
   workspace and session. Read by ID, reconnect to known jobs and reconcile
   receipts. Replacing a process proves nothing about changing harnesses.
3. **Provider/model:** keep the harness fixed. Compare capabilities, policy,
   price and evidence before explicit consent. First use deterministic
   substitutes. Qualify one offline local inference path separately before
   claiming useful AI work with hosted providers disabled. Disable automatic
   fallback. An approved provider and price limit cannot transfer implicitly.
4. **Harness:** only after caller conformance, license review and the
   provider test, hold the model fixed and try a genuinely independent
   executor at a recorded decision boundary. Require the same evidence and
   revocation behavior. Defer the adapter if the public contract cannot
   describe the handoff.
5. **Infrastructure:** prove install, normal work, evidence export, backup
   and recovery without a Cloudflare account or registry. Repeat without
   GitHub or Slack using a local repository, neutral client and downloadable
   patch. Restore on the second host before retiring anything.

The current one-claim rule remains binding across Objective revisions.
Recovery may inspect an existing effect; it cannot authorize another.
Before any successor effect, require an approved versioned design, a new
attempt linked to its predecessor, explicit consent, unchanged or freshly
reviewed scope, and a distinct funded reservation. Keep unknown prior
liability visible. Unsupported swaps must leave work paused. Inter-agent
handoffs, shared writes and broader memory remain demand-gated.

##### 5. Recovery drill and failure rules

**Host A → host B.** Rehearse only with synthetic data until the prerequisites
above and operator approvals are recorded. Use [the existing custody
checks](../bench/hybrid/storage/custody-floor.mjs) and [workspace recovery](../bench/hybrid/storage/owner-recovery.mjs).
A second process or a second directory on A cannot stand in for B.

1. On A, create one owned turn with an unresolved cost, a due wake and
   a queued successor. Save an independently observed inventory of identities,
   amounts, timestamps, workspace revisions, record counts and receipt hashes.
2. Freeze ingress and dispatch. Drain or isolate execution, prove quiescence,
   revoke A's write authority and verify a late write is refused. If an old writer
   could return, quarantine both sides. Never infer death from a timeout.
3. Back up a consistent ledger and verified checkpoint pair. Keep keys and
   the latest accepted backup generation under separate control. Restore B
   with dispatch disabled and A's services unreachable. Verify identity,
   schema, freshness, manifests and all references before selecting the copy.
4. Restart both sides. A must remain unable to write or dispatch. On B,
   reauthorize the operator and acquire a new exclusive generation. Observe
   the original wake twice. Require one logical observation, no prompt
   resend and unchanged unresolved exposure. In a separate resolved case,
   replay the terminal receipt and verify one accounting effect.
5. Rehearse backout. Before B dispatches, fence B and prove A's state is
   still current before reactivation. After any new effect, fence B and
   transfer the latest records back under the same checks. If state or
   liability cannot be reconciled, remain paused for privileged review.

Freeze these fault cases before execution, mapping them to existing fixtures.
Retain every attempted case, including failures, refusals and skips.

| Injected fault | Required observation | Release stop |
| --- | --- | --- |
| Death before intent, after send, or after effect before acknowledgement | The record distinguishes unsent, committed and uncertain work. Query by original identity before retry. | A second prompt or effect, or an uncertain send treated as absent. |
| Duplicate submit, wake or usage receipt; expiry of dedupe history | One logical effect within the retained window; outside it, unresolved evidence requires reconciliation. | A second charge, unsupported exactly-once claim or reordered FIFO. |
| Owner loss, stale generation, concurrent edit or delayed acknowledgement | Old holder denied at the write boundary. Later head intact. Stale proof remains historical. | Any unauthorized write, selection of the wrong revision or released hold. |
| Retry pending, cancellation in flight, child still alive or day rollover | Original deadline, owner and accounting day survive. No early retry or inferred zero spend. | Termination asserted without evidence, duplicate dispatch or automatic settlement. |
| Corrupt, incomplete, obsolete or wrong-tenant backup; key missing; restore interrupted | Reject before activation. Prior verified copy remains usable and target stays read-only. | Partial restoration becomes authoritative or a credential appears in evidence. |
| Revocation, unavailable identity resolver, denied destination, unavailable native job | Explicit refusal with bounded diagnostics, no broader grant or silent fallback. | Unauthorized access, unexpected provider call or unbounded work. |
| Changed criterion, untrusted reviewer, missing check, replay gap or trace loss | Distinguish failed, unknown and stale evidence. Rebuild from the ledger and reject unsupported acceptance. | A model accepts its own result, or incomplete proof authorizes publication. |

##### 6. How to decide whether to ship

**Evidence per change.** Use the existing [qualification baselines](#qualification-baselines).
Pin revision, binary and image digests, host and tool versions, fixtures,
allowed destinations, effective limits and fault points. Record the actor,
operation, owner generation, selected revision, verifier and actual effect
counts. Attach redacted commands and receipts, cleanup, interventions,
coverage gaps and next owner. A trusted independent reader must reproduce
the verdict without the agent's transcript. Correlate ingress, grants, job, publication, usage and review using the
original identifiers. Rebuild the trace index after restart and test
redaction and retention across exports. Keep external collectors optional;
when a collector fails, preserve core receipts and show any gap.

| Decision | Measurement and rule |
| --- | --- |
| Is it safe to proceed? | Zero unauthorized effects, duplicate charges, lost acknowledged records, premature releases or accepted stale proofs in the declared matrix. Pause on any violation; fix and rerun the failed case plus its adjacent boundaries. |
| Can a team recover? | Measure time from interruption to verified status, then separately to safe resumption. Report acknowledged data lost, manual steps, unresolved holds, stalled queues and refusal reasons. Freeze recovery targets before qualification. Report no successful recovery time for a paused case. |
| Does the system deliver useful work? | For G0, freeze at least ten representative tasks across two repositories, independent checks, resource limits and comparison conditions. Report accepted/attempted, retries, time to first useful result, time to accepted result, interventions and all failures. |
| Is the hybrid path better? | Apply the [existing matched protocol](#hybrid-qualification-review) and [frozen thresholds](../bench/hybrid/acceptance.json). For the separate 36 ordinary and 24 fault attempts, require ≥90% acceptance and at most five percentage points below all-native. Require ≥20% lower cost or fewer interventions per accepted Objective, with ≤10% regression in the other metric and median time to first useful output. Include failed attempts. Keep unknown costs visible; zero acceptances or missing costs prevent a savings claim. |
| Can someone else operate it? | After the existing safety and investment decisions, G2 requires five independent teams, unaided installation, useful repeat work, upgrade and restore. Count assistance. Keep provider, harness and host results separate. No recruitment or external experiment is authorized here. |

**Review cadence.** At each milestone the EM brings the exact build, pass
and failure counts, unresolved risks, operating cost and recommended next
decision to Product and the independent reviewer. Decide **advance**,
**repair**, or **hold**. Record implementation status in the register;
change a gate only here with direct evidence. If the first private task
cannot be verified reliably, concentrate on that failure before adding
more providers, agent coordination, hosting options or language rewrites.

**Standing limits.** Trusted operators and repositories only. No paid
inference, live credentials, production data movement, publication,
provisioning or cutover follows from this plan. Any paid trial requires
fresh authorization, a named provider and model, a hard pre-call budget
and a tested stop. No new VM, agent loop, distributed scheduler, general
plugin framework or storage engine is required for this work.

**Design evidence, not a second schedule:**
[existing owned primitives](evidence/cloudflare-replacement-primitives-2026-11-15.md),
[standalone host research](evidence/cloudflare-replacement-host-research-2026-11-15.md),
[Rivet/agentOS layers and limits](evidence/rivet-agentos-replacement-fit-2026-11-15.md).

### 5.7 Product usefulness — complete work from Slack

The primary pre-alpha workflow starts with a natural Slack request about a
named workspace. Aboiteau asks the requester for access when required and
continues the same task after the requester grants it. CallCaster campaign
check-ins and data exports are examples of the API key and user sign-in paths.

**Product status (2026-11-23).** R2-9 turns a work request into a checked change
that a person can review and continue. Isolated hosted runs qualified revision,
private publication and branch sync. The patch and companion summary have
[local handoff coverage](#remaining-coding-workflow-acceptance). Hosted
Actionable Status verified progress recovery, stop during runtime reconnection,
and live Slack delivery. The isolated daily run and CLI model selection are
qualified. See §5.3 for live replies, hosted GitHub issue submission and
automation work still due.

<a id="callcaster-credential-handoff"></a>
<a id="slack-workspace-access"></a>
#### Grant workspace access during a Slack turn

1. A person asks the agent to check on something in a named workspace. The
   agent can look up configured read-only status connections.
2. When the selected workspace requires authorization, the agent asks in
   the original Slack thread. The requester clicks **Connect workspace**
   and receives a private link.
3. The Worker binds the request to the Slack requester, conversation,
   turn and configured connection. It verifies the key by reading the
   workspace status and stores the credential encrypted.
4. The agent receives an access receipt in the same session. It confirms
   access and answers the original request in Slack. A repeat request
   can reuse valid access for the same requester and connection.

**API-key slice, December 3.** The operator confirmed that the live CallCaster
check-in completed after private key entry. Slack acknowledges message intake
with an eyes reaction, and the secure form starts a private Slack receipt
while it verifies the key. The pending request lives in the Conversation
Durable Object. A synthetic message resumes the original turn. The deployed
Worker version `9477ab68-4c4b-4ac9-81d2-84d3d301da4d` migrated the operator's
verified connection into the encrypted Settings vault. Cross-thread reuse,
requester and agent isolation, revoked-key reconnection, and migration were
verified in local Worker tests. A new live thread has yet to verify reuse.
[Usage and storage](secret-requests.md#workspace-access-from-slack) ·
[Workspace access tests](../test/workspace-access.test.ts).

**December 10 follow-up (E27).** The restart test passed in isolation and
failed in both full Worker runs on `169af5c`. Verification succeeded and the
assertion missed the continuation. The existing live receipt still records a
completed check-in. #346 covers restart and cancellation locally. Hosted
restart-specific continuation remains to be verified.
[Reproduction and limits](evidence/code-assessment-2026-12-10.md#e27--slack-workspace-access-continuation-after-restart).

**Follow-on.** Some operations, including CallCaster's campaign CSV exports,
require delegated user sign-in. Keep authorization on the provider's site
and preserve any export job ID across retry. The documented export endpoint
accepts a user session or bearer token, and its start response supplies the
job ID. A second start creates a separate export. If the first response is
lost, inspect export history and preserve the uncertainty until the job can
be identified. Before a live workflow, establish a provider-owned grant for
one campaign export. Keep download access tied to the authorized viewer and
apply the provider's workspace role checks. Aboiteau-local fixtures can
exercise connection expiry, a lost start response, and resume from a saved
job ID while the provider grant is pending.
[CallCaster export recovery](https://callcaster.ca/docs#recover-a-campaign-csv-export) ·
[CallCaster analytics and export contract](https://github.com/chester-hill-solutions/callcaster/blob/dev/docs/api-analytics-export.md).

**Acceptance.** With simulated Slack, OpenCode and a workspace service, ask
for a status report in a normal message, evict the conversation while it
waits, and submit a workspace key from the requester's private link. Verify
the encrypted write, one continuation under the original turn ID, and the
status report in the originating thread. Exercise an expired or replaced
link, another Slack user, a duplicate submission and insufficient access.

<a id="reviewed-repository-handoff"></a>
#### Reviewed repository handoff (E13–E16, R2-9)

**Status.** E13 and E15 passed local regressions on the working tree based on
`28edaf3`. Signed Slack events reached the existing warm publish operation
with a stable request ID. The test observed one push, one draft and one Slack
reply across redelivery. It used a simulated GitHub service and control plane.
The signed intake tests covered a failed receipt, transient dispatch across
eviction, an ambiguous acknowledgement, permanent refusal, a tenant lookup
outage and reassignment after receipt. E14 implements reviewed publication,
cold restore, interruption recovery and Work controls. E16 passed native amd64
image qualification for the E14 candidate. Hosted Slack, Work and GitHub
verification, including Slack acknowledgement latency, remains open pending
scoped rehearsal credentials on the deployed isolated Worker. The focused
local run passed 95 Workers tests and 44 Bun tests.
[Publication regressions](../test/slack-publish.test.ts) ·
[Intake regressions](../test/slack-intake.test.ts) ·
[Tenant routing regressions](../test/slack-routing.test.ts).

E14 local verification passed 64 Bun tests and 52 Workers tests. The fixtures
covered encrypted cold restore without a model turn or usage hold, exact Git
leases, divergent-head refusal, response loss after push and draft creation,
signed Slack invocation, and older image refusal. The Work browser smoke
covered binding before submission, revision freshness and explicit retry after
reload. [Publication recovery](../tests/workspace-publish.test.ts) ·
[Cold runtime](../test/workspace-repository.test.ts) ·
[Work browser fixture](../scripts/smoke-work-publish.ts).

**December 10 follow-up (E25).** Publication recovery already covers a
previously selected revision. #283 added explicit restore after idle close.
#345 extended the local regression coverage.
The local acceptance scenario starts with passive
Review, then explicitly restores the bound checkout, verifies the commit
and tree, and confirms the reviewed remote-head fence still applies.
[Cold Review evidence](evidence/code-assessment-2026-12-10.md#e25--review-after-idle-close).

**Hosted readiness (2026-11-24).** Cloudflare Browser Integrity Check returned
HTTP 403 with error 1010 on the `workers.dev` host for the default client
User-Agent, including on `/health`. With a descriptive Codex User-Agent,
authenticated MCP initialization and `tools/list` returned HTTP 200, and the
check without a bearer returned HTTP 401. The local Aboiteau MCP configuration
now sends that header through the existing endpoint and credential helper.
[Cloudflare error 1010](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/).

**Isolated E14 staging (2026-11-24).** Cloudflare deployment
`591ad967-12b7-4504-a065-2a058c46ef10` serves version
`8e9e87d3-baeb-466f-a967-abf7ea1e0142` at 100% on
`aboiteau-e14-rehearsal-ef4b1ce`. The Worker was built from
`ef4b1ceb02759019f9b92c7d3c485e099b6858cd`. Its named image references both pin
`sha256:b7e98573fbe3adaded735b9e4c283f661cc864f5d784d53bad9d1e1b56a9d2c1`
in dedicated registry repositories. The native E16 job retained its smoke logs.
The staging image was rebuilt from the same frozen source under emulation.
Registry readback identified Linux amd64 and matched the local image config.
All 175 packaged Worker and control source files checked against the archive
matched. Staging has separate Durable Objects, a dedicated checkpoint bucket
confirmed empty before deployment, plaintext archives disabled, a separate
rate-limit namespace and staging secret bindings.
[Staging Worker](https://aboiteau-e14-rehearsal-ef4b1ce.chester-hill-solutions.workers.dev/workspace/) ·
[Native candidate job](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/45496297223/job/138807598078).

The first staging image failed OpenCode startup because scratch extraction
made the packaged entrypoint unreadable by the container's agent user. The
rebuild restored Git's file modes, matched the packaged source and passed
local control startup with event persistence enabled.

Authenticated deep health and MCP tool discovery passed. The served Work
bundle matched the candidate build byte for byte. The publication status route
returned 200 and refused a retry for an unbound conversation with
`WORKSPACE_NOT_BOUND`. A repository-free Work turn through MCP
(`turn_2fce8486-7708-471f-90b5-5c194889607c`) started on the corrected hosted
image, completed and retained `E14_STAGE_READY`. Cloudflare instance readback
matched the active image digest. The turn recorded $0.00 in spend and zero
held usage, and the staging daily budget returned to $0.01.

**Hosted publication rehearsals are on hold.** The private synthetic GitHub
fixture is available. Its previous repository-scoped credential was
disconnected. The Slack adapter has no test credentials or authorized thread
configured. Work still needs a bound reviewed revision, cold publication and
recovery after interrupted writes. Slack still needs signed redelivery,
acknowledgement latency, cold `!publish`, exact branch and draft readback, and
recovery. When publication resumes, use the staged Worker with fresh
credentials. After the rehearsal, disconnect the GitHub token, remove the
Slack bindings, return the budget to $0.01 and verify zero held usage before
retiring the isolated resources.
[Previous fixture teardown](evidence/workspace-private-publication-live-2026-11-23.md).

Each Slack thread has capacity for 32 pending events. An eligible event and
its wake are committed together before Slack receives success. Dispatch uses
FIFO order and up to four attempts. The latest 200 completed receipts per
thread are eligible for deduplication for up to 24 hours. Completed receipts
drop the event payload. The existing operator bearer token can read pending,
delivered, failed and unconfirmed outcomes at
`GET /api/conversations/:key/slack-intake`. `delivered` records a handled
connector response. Turn settlement and Slack reply delivery use their own
records. [Durable intake](../src/slack-intake.ts).

**Owner** Workspace and connector maintainers, with the release operator for
native and hosted qualification. Reuse the repository selection, Review,
revision verification, runtime restore, and publish services. Work should offer
optional binding before accepted work and an explicit publish action from the
reviewed revision. Keep Review and preflight passive. Restore on an authorized
operation that needs a checkout, without dispatching a model or reserving usage.
[Binding](../src/conversation/workspace-repository-route.ts) ·
[Revision identity](../src/workspace-revision.ts) ·
[Review](../web/workspace/work-review.tsx) ·
[Publication](../src/conversation/workspace-publish.ts).

**Contract.** `GET /api/conversations/:key/workspace/publish` passively reports
the observable selection, pending request and latest receipt for the binding.
New requests to the same path use `POST` with a request ID, the reviewed binding,
base, commit, tree and expected remote head, and optional title and body. A
request ID alone resumes or replays retained work. Completed legacy receipts
also accept their earlier request shape. Work and signed Slack use the shared
operation, and Work reuses `GET/PUT /workspace/repository` for optional binding.
Inventory external HTTP callers and confirm that they send a reviewed revision
before rollout. Work can retry a saved request from cold. Observing a new
checkout selection in Review requires a warm runtime.

The worker explicitly prepares an idle runtime when the operation needs its
checkout. The versioned container operation verifies the binding and committed
tree, imports the objects into controller-owned Git metadata, and guards the
exact fast-forward or branch creation with the reviewed remote ref as a lease.
Older images cannot accept that operation. The publication journal writes the
request before the push and retains up to eight entries. Retries verify the
remote branch and matching GitHub pull request before issuing a receipt.
Uncertain lease failures stay pending until remote readback confirms the result.
[Publication request](../src/workspace-publication.ts) ·
[HTTP routes](../src/index.ts) · [HTTP example](runbook.md#publishing-a-bound-branch).

**Acceptance.** Use one disposable staging repository
and an authorized Slack thread. Submit a benign change, observe one accepted
turn after retrying a transient dispatch failure and replaying the same signed
event, then record the reviewed binding, base, commit, tree and remote branch
head. Wait for idle shutdown. Use the normal Slack command to publish that
revision through the same operation as HTTP. Restore the workspace without
starting a model turn or taking a hold, then independently verify the exact
head and one draft PR. Exercise an intervening local or remote commit and
require a stale refusal before pushing. Inject response loss after push and
after draft creation. Replay the same request and confirm one draft and a
truthful receipt. Repeat through Work on a fresh binding and cover cold refusal
when the exact checkout cannot be restored. Exercise a cold Slack publication
that reaches the intake dispatch deadline and verify that status and retry use
the same saved request. Run the default native image-size gate on the candidate
and record each hosted run.

The private HTTP fixture established warm creation, a checked update and cold
replay of a completed receipt. The separate sync fixture established cold
restore and a managed fetch with a fresh exact-tree check. The E14 hosted
candidate still needs its own cold publication, partial-effect reconciliation,
Work and Slack evidence. [Private publication](evidence/workspace-private-publication-live-2026-11-23.md) ·
[Private sync](evidence/workspace-private-sync-live-2026-11-23.md).

**Native E16 receipt (2026-11-24).** GitHub Actions job `138807598078` qualified
source `ef4b1ceb02759019f9b92c7d3c485e099b6858cd`. Its child commit
`95970ac5f6c299e2f5e77bedd0cdaf67459c30f2` changes only the CI wrapper.
Both the runner and Docker daemon reported Linux x86_64. Docker reported
193,737,722 bytes for `linux/amd64` image ID
`sha256:38b85a6f393928314dbb742808215fb0b9cda476883c77cecbeb0adfa05b8b5f`,
under the default 600,000,000-byte cap. The full smoke passed, including
passive workspace preflight, native Stow, account-seed isolation and cold
restore from both archives. The job also matched the three packaged E14
source hashes against the checkout. [Native job and logs](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/45496297223/job/138807598078) ·
[Image size gate](../scripts/smoke-container.sh).

The earlier local E16 build produced a 592,184,741-byte Linux amd64 image under
emulation, below the default 600,000,000-byte cap. The same image passed a
`csvcut` projection and an openpyxl workbook save and reopen as the agent
user. Full emulated smoke stopped at workspace preflight with HTTP 503. The
previous local smoke image returned the same 503, and all five host control
preflight tests passed.

<a id="slack-delivery-settlement"></a>
#### Slack final reply and settlement (E17, G0)

**Hosted baseline.** The December 3 deployment used the original 96 KiB limit.
It delivered a short Work notice above that limit. A full outbox records a
turn-attributed delivery refusal and preserves all pending rows. The initial
local proof was based on `28edaf3`.

The local Workers run passed 64 tests across eight files with synthetic Slack
and runtime fixtures. It covered an exact-size answer, UTF-8 one byte over,
outbox recreation and wake recovery after a refused release acknowledgement,
successor dispatch, and one durable refusal at capacity. In the December 3
hosted smoke, Slack posted one oversized fallback and the queued successor
completed in the same thread. The later production rollout independently
verified Work retention and delivery on both sides of the new envelope.
[Regressions](../test/turn-reply-delivery.test.ts) ·
[Hosted Slack receipt](evidence/workspace-slack-hosted-2026-12-03.md#oversized-final-reply-and-queued-successor).

**Segmented delivery.** The implementation prepares and saves
Slack-native Markdown segments before sending. The new envelope supports
replies up to 256 KiB when they fit within the segment count and size limits.
Replies exceeding the envelope still send a short notice. Work keeps the
original answer. Delivery resumes from the first segment without a recorded
acknowledgement. Existing outbox entries keep their saved position and format.
The focused regressions verified complete delivery of a 98,305-byte UTF-8
reply, code fences across segment boundaries, and retry of partially delivered
replies. The isolated implementation `611f092` passed 50 focused Worker tests,
eight renderer tests, full typecheck and the quality gate. The working-tree
integration passed 49 focused Worker tests, 15 unit tests and TypeScript
checks. The scoped production rollout rendered the 132,544-byte test answer
in 35 Slack messages, retained the exact Work reply and delivered the queued
successor. In a separate run the 278,418-byte reply exceeded the envelope.
Slack sent one Work notice and the original turn settled with the exact reply
retained. [Production receipt](evidence/workspace-slack-hosted-2026-12-03.md#production-markdown-rollout).
[Segment preparation](../src/conversation/slack-reply-segments.ts).

**Production rollout.** The Engineering Manager activated a compatible reader
before enabling Markdown writes from
[PR #216](https://github.com/chester-hill-solutions/cf-opencode/pull/216). The
approved test channel passed with `markdown:<channel>`. Cloudflare then enabled
`markdown` for all traffic on the existing deployment and returned a healthy
Worker response. A fresh Slack reply rendered a native heading after global
activation. To stop new Markdown writes, deploy the legacy flag value on the
compatible code so prepared segments can still drain. The separate disposable
Worker rehearsal covered the active-controller restart.

**Owner** Conversation and Slack connector maintainers. Extend the durable
outbox to retain a bounded reply or explicit delivery fallback when full text
exceeds its envelope. Keep the frozen target, verified-stop suppression, chunk
acknowledgements and durable recovery of delivery. Release accounting only
after terminal usage is proven. Preserve the turn's retained reply under its
existing limits and record delivery failures separately from usage failures.
No public API change is required.
[Final reply outbox](../src/conversation/final-replies.ts) ·
[Settlement](../src/conversation/turn-execution.ts).

**Acceptance.** Exercise UTF-8 on both sides of the former 96 KiB limit, the
current envelope boundary, and code blocks that cross segment boundaries.
Restart between durable preparation and accounting release. Verify the original
completion, original reservation release, next FIFO turn and an attributable
Slack reply or fallback. Exercise outbox saturation separately. Keep the
reservation held when terminal usage evidence is missing, and preserve
interruption suppression and acknowledged-chunk replay behavior. Rehearse a
bounded delivery on a hosted test thread after the local regressions pass.
[Worker fixture](../test/turn-reply-delivery.test.ts) ·
[Prior ordinary-reply and stop receipt](evidence/workspace-slack-final-reply-live-2026-11-23.md).

<a id="work-submit-recovery"></a>
#### Work submit recovery (E18, G1-C)

**Status.** Implemented and verified on isolated staging. Recovery is scoped to the
current tab and deployment credential. Work saves the conversation, key,
timestamp and fingerprint before sending and keeps the exact turn ID when
it learns the result. Reload restores the conversation through reads. The
user explicitly re-enters the same text to retry or chooses to send new work.
Known but unconfirmed dispatch opens the reported turn.

**December 10 follow-up (E26).** The server then retained at most 200 keys per
conversation. The earlier browser age check could outlive that mapping.
Work now uses replay-only recovery (#283). #345 checks the 199, 200 and
201 newer-key boundaries. New work after eviction needs a separate choice. Hosted G1-C acceptance includes a pending submission across
the key-cap boundary with the original turn still retained.
[Admission probe](evidence/code-assessment-2026-12-10.md#e26--request-key-eviction-inside-the-retry-window).

Seven local Chrome scenarios exercised same-panel retry, reload of an
unpublished conversation, changed text, conflict, expiry, admission in
progress, and known receipts. The browser fixture intercepts requests and
uses synthetic results. [#449](https://github.com/chester-hill-solutions/cf-opencode/issues/449) tracks its outdated sign-in and replay fixtures. The current test stops before the submission scenarios.
[Browser regression](../scripts/smoke-work-submit.ts) ·
[API and storage regressions](../tests/ui-workspace.test.ts).

**Hosted receipt (2026-11-24).** Chrome ran the deployed Work bundle from
`ef4b1ceb02759019f9b92c7d3c485e099b6858cd` on isolated Worker version
`8e9e87d3-baeb-466f-a967-abf7ea1e0142`. The first POST returned HTTP 202 for
`turn_cbc74f48-b7f4-4667-87fe-e70cf93dbea5` before the browser received a
simulated network failure. The same-panel and reload retries returned HTTP 200
with the original key and turn. Reload alone sent no POST. Edited text was
refused in the browser before any POST.

After the original turn settled, the idle controller recycled, returned HTTP
500 when it aborted, and read back cold. The next browser retry returned the
same turn ID, session and retained reply while the runtime stayed cold. The
conversation listed one turn. One queue entry drained, one settlement was
recorded, and replay left aggregate usage unchanged. Sending
the identical text intentionally used a fresh key and produced the separately
settled `turn_0cfed15e-dfc0-4356-bd47-a84eaa2117d8`. The session retained two
prompt records and two responses with token usage across the two turns.
Aggregate spend remained $0.00, with zero held usage and the staging budget
restored to $0.01. A simulated 25-hour-old browser recovery record disabled
retry, offered an explicit new request and sent no writes. The server's
expired-receipt response is covered
by the local replay regression. [Hosted Work page](https://aboiteau-e14-rehearsal-ef4b1ce.chester-hill-solutions.workers.dev/workspace/) ·
[Server replay regressions](../test/turns.test.ts).

**Owner** Work and caller-contract maintainers. Save the pending key before the
POST and scope it to the deployment, conversation and exact normalized input.
Keep a payload fingerprint so recovery does not require storing another bearer
or a plaintext prompt. Restore the pending conversation after reload, including
a new conversation whose first receipt was lost. Let the user explicitly
retry with the same text and key through `POST /messages`. Resume by turn ID
when a receipt is known. Keep intentional new work, key conflict, and expired or
unresolved outcomes distinct. For ordinary queued messages, keep duplicate
protection for seven days from acceptance, independent of the 200-key index
and execution history. At expiry a normal submission can start new work.
A lookup through `POST /messages/replay` never submits work. Preserve unresolved
turn identities until reconciliation. See the [receipt contract](plans/r1-4a-caller-contract.md#submission-receipts).
[Composer](../web/workspace/work-composer.tsx) · [Work API client](../web/workspace/work-data.ts) ·
[Turn retention](../src/turns.ts).

**Acceptance.** Drop the first response after durable acceptance. Retry in
the open panel, after reload, and after controller restart. Verify one turn,
one prompt dispatch and one eventual settled usage record on the hosted
fixture. Exercise a new conversation, changed text, an expired receipt and an
intentional second request with identical text. A reload alone issues no
submit. Reuse the monitor lost-submit case for shared caller conformance.
[Server replay regressions](../test/turns.test.ts) ·
[Dispatch friction](#dispatch-friction).

#### Remaining coding workflow acceptance

**Target experience.** Connect a repo, prove the environment ready, describe the
outcome and checks, work on an isolated branch, inspect the result/evidence, then
request a revision or explicitly publish a draft PR. Resume later at a known
commit or take a patch to a local checkout. Start with public API/reference CLI,
GitHub review and equivalent Slack outcomes. OpenCode remains the harness.

| Workflow stage / parent work | Existing coverage | Missing acceptance to add |
|---|---|---|
| **1 — Repo readiness (R2-2/3/4, R2-9.1)** | General work can start without a repository. Work puts optional repository selection before the first request and exposes a passive inspection for a running checkout. The internal canary verified file, Git and session recovery and unbound Slack admission. Local sequential proofs and internal canary warm/cold binding and restore passed. Settings has metadata-only GitHub inspection. | Run authorized setup without service credentials and expose required services and network. Add an agent-scoped GitHub code/publish credential separate from metadata inspection (#629). Retain setup evidence by repository, lockfile and image identity. Measure ready-to-work time including clone and setup. Qualify the deployed paths and remaining private credential boundaries. |
| **2 — Completion criteria (R1-4, R2-9)** | Repository binding, exact-turn reads and typed interactions exist. Hosted CLI issue input opened the exact Work turn. The local structured slice carries the goal, selected context, constraints and acceptance criteria through Work, HTTP, CLI and MCP. | Qualify the structured slice on the next hosted candidate. Add explicit workspace selection and retention, carry review evidence with the durable handle, and expose authorized repository and publication policy. Qualify the shared caller contract under G1-C. |
| **3 — Exact-change evidence (R2-9.2, R0-2/3)** | Committed export, immutable check intent, offline collection and authenticated completion are implemented. Local Review separates base, exact observed head, historical and unverified records and compares like-for-like receipts. It lists committed changed files with test and configuration paths first. An authorized `!check --base` can collect a fresh receipt for the saved base after the working branch advances. Local Review also retains GitHub Actions push runs for the reviewed commit and carries matching observations into the summary. [Private receipt](evidence/workspace-private-sync-live-2026-11-23.md) · [Full-tree receipt](evidence/workspace-check-own-repo-2026-11-23.md) | Add independent task acceptance evidence and review of test or configuration behavior. Preserve command, exit and log identity and confirmed cleanup for the exact input. Qualify changed files and base checks against the matching runtime image and collector. Qualify the GitHub read on the hosted path with its scoped credential. Add a browser-authorized exact check request from Work Review with server-pinned collector settings and cold/unavailable refusals (#630). |
| **4 — Review/local handoff (R2-9, R1-4c)** | **Verified patch and review summary implemented locally.** Work downloads a companion text summary for the same repository, base, commit and tree as the patch. The summary includes the chosen retained turn's recorded criteria and exact-revision check evidence. Applying the patch on a clean checkout at the recorded base verifies the expected Git tree. [Handoff runbook](runbooks/workspace-repository.md#download-a-review-handoff) · [Clean-checkout regression](../tests/workspace-patch.test.ts) | Add review rationale, cost and trace ID when the sources are available. Qualify the deployed pair and the explicit [repository publication flow](#reviewed-repository-handoff). |
| **5 — Requested revision (extend R2-9)** | **Live-qualified on isolated public and private draft PRs.** Both runs restored the same session and tree after a controller restart, blocked a stale revision after an independent edit, and checked the exact revised commit. The private revision used operator-assisted reconciliation and managed HTTP publication. A later hosted run verified managed fetch on that draft under default Manual Sync and opt-in Keep synced after restart. [Public revision](evidence/workspace-revision-live-2026-11-23.md) · [Private publication](evidence/workspace-private-publication-live-2026-11-23.md) · [Hosted private sync](evidence/workspace-private-sync-live-2026-11-23.md) | Qualify Slack invocation and production rollout. Broader release gates remain open. |
| **6 — Actionable Status (R1-4b/c, R2-4, PORT traces)** | Hosted restart and stop verified retained progress, the waiting turn and its hold, and one follow-up reply. A real Slack approval click settled the original Work turn. A separate hosted controller restart preserved a real OpenCode approval and rejected a signed callback replay. [Hosted progress receipt](evidence/workspace-actionable-status-live-2026-11-23.md) · [Hosted Slack checks](evidence/workspace-slack-hosted-2026-12-03.md). | Prove steering consumption. The Slack UI click and controller restart were exercised in separate environments. Keep observe-and-alert timeout semantics and explicit unknown spend. [Dispatch friction](#dispatch-friction). |
| **7 — Project guidance (readiness/harness configuration)** | OpenCode documents project instructions, skills and integrations; our qualified configuration is narrower | Expose permitted repo guidance/skills/selected tools using the pinned harness, with effective configuration identity and visible missing capabilities. Store reusable knowledge as reviewed, versioned project guidance with provenance; no hidden cross-project memory. Add custom indexing only for measured retrieval failures. |
| **8 — Agent automations (R2-9.7)** | Daily rules passed isolated restart qualification. Local Daily runs history shows retained execution separately from admission and Slack delivery. Both PR fixtures passed signed webhook ingress and replay checks. A signed feedback label delivery completed one Work turn, and GitHub redelivery returned its original receipt. | Qualify the outcome display on the next hosted candidate. Qualify review execution on both fixtures, including exact-head accounting and restart. Complete the hosted feedback restart and authenticated manual issue intake cases. Add later trigger types through the same rule and admission path. See §5.7.1. |
| **9 — Live updates in Work (R1-4b/c, R2-9)** | Isolated E14 verified browser reconnect, an injected reset followed by a real reply read, and a pending approval through the recycle refusal. Local fixtures cover a controller abort with seeded active state and production event-log eviction. | Verify active-controller restart and server-driven cursor expiry on a hosted candidate. Then add observed file changes and check results. [Live updates](#live-work-updates). |
| **10 — Actions in existing tools (R2-9.8)** | Slack exposes status, questions and checks. The reviewed publish command currently takes a selection copied from Work. GitHub hosts the published draft. | Finish routine publish and recovery in Slack, attach the evidence to the GitHub revision, and carry the authorized actor and exact-turn state through existing caller contracts. [Actions in existing team tools](#actions-in-team-tools). |

The current candidate's repository-readiness and exact-change slices include
the E23/E24 cold recovery and symlink checks in the
[current product sequence](#current-product-sequence).

The integrated local handoff uses the same binding, base, commit, and tree
for both files. At 390 px and 1240 px, the rendered journey verifies the
patch, the selected turn's summary, and cancellation when either the
selected turn or observed tree changes. It keeps base results, exact head
results, and both setup receipt types distinct. The portable summary includes
only authoritative checks for the selected head. The native container
smoke checks the recorded base while the working branch is on a newer
commit and confirms that the working head stays intact.
[Browser smoke](../scripts/smoke-work-publish.ts) ·
[Worker regression](../test/workspace-review-summary.test.ts) ·
[Native base and head smoke](../scripts/smoke-composite-workspace.ts).

**Default-branch landing review.** PR #296 brings the validated local Work
slice together, including the recorded-base check, exact patch and summary,
and authenticated project setup evidence. Its first integrated run verified
those flows in Chromium at 390 px and 1240 px, in the native container, and
through the RatchetStrap Work protocol. The individual PRs retain the design
and test history for each part. [Landing review](https://github.com/chester-hill-solutions/cf-opencode/pull/296) ·
[Integrated verification](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/48736863939) ·
[Native RatchetStrap evidence](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/48736863928).

During a hosted rollout, the main-branch Worker build precedes the
conversation image repin. The recorded-base request is refused before
admission if its control route is unavailable, and ordinary exact-head
checks keep using the existing routes. Use the matching controller image
and collector when rehearsing the recorded-base flow. Hosted publication
and the remaining acceptance gates stay in their existing rollout sequence.
[Mixed-version Worker regression](../test/workspace-check-dispatch.test.ts) ·
[Deployment sequencing](runbook.md#a-source-change-lands-in-two-parts).

**Local GitHub Actions evidence.** An authorized reviewer can read
push-triggered workflow runs for the repository and exact reviewed commit.
Review shows GitHub's outcomes, the observation time and links to the run
attempts. When the checkout advances, prior runs stay under their original
commits and the new revision is unverified until GitHub returns matching
evidence. The companion handoff carries only observations for its commit
and tree. Work check receipts continue to identify the tree, command and cleanup.
[Review runbook](runbooks/workspace-repository.md#read-github-actions-evidence) ·
[GitHub workflow-run API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository).

The local Git fixture runs the same retry-window regression on the saved base
and the corrected commit. It then applies the reviewer-requested revision
to a clean checkout at the recorded base, verifies the staged tree and runs
the regression again. A separate Workerd fixture exercises the authenticated
GitHub read, historical and exact observations, a moved checkout, and honest
empty and inaccessible results. Chromium exercises refresh, keyboard
focus, source links and previous runs at 390 px and 1240 px. Hosted
qualification requires the scoped GitHub credential for a private repository.
[Git and handoff regression](../tests/workspace-patch.test.ts) ·
[Workerd review regression](../test/workspace-review-summary.test.ts) ·
[Rendered Review smoke](../scripts/smoke-work-github-ci.ts).

**Extend existing work.** Keep R2-9's four current slices and refine readiness and
check output above. Qualify **R2-9.5 review package/local patch handoff** and
**R2-9.6 caller-requested revision on an existing branch/PR**. The first revision
entry is explicit API/CLI input. **R2-9.7 agent automations** adds opted-in
scheduled and event-driven runs through the same workspace, queue, usage, trace,
and permission contracts. **R2-9.8** brings the decisions and results to the
originating thread, GitHub and connected clients. An owner explicitly
authorizes any write or publication that the agent may perform.

**Related Ingress experiments (2026-10-22).** The former GangCode repository
(`chester-hill-solutions/ingress` at `5ab390e`) recorded each published output's
declared input revisions and exposed stale dependents. Its deterministic replay
improved correctness on the selected invalidation workload. Its deployed
recovery trial also found that two of six regenerations produced identical
bytes. Use that evidence to guide revision freshness and explicit rechecks in
R2-9.6. Ingress also retained independent grader results and supported regrading
the same frozen artifacts. See `docs/checkout-invalidation-results.md`,
`docs/mission-recovery-results.md`, and `docs/mission-analytics-results.md`
in Ingress.

**Demonstration.** Follow the current product sequence in §5.3 and qualify the
shared task and result contract on each supported host. See §4.3 for hosted
release and pilot gates.

The first demonstration is one bounded bug fix: ready a repo, freeze base and
regression criterion, make the change, record checks, export a reviewable result,
accept a requested revision, and publish a draft PR only when authorized. Include
a controller restart and verify branch/evidence/trace/accounting continuity.
Repeat later without builder help. Local fixtures do not close a product gate.

For Slack-originated work, request the revision and authorize the handoff in
the originating thread, inspect the diff in GitHub, and read the outcome back
in Slack. [Actions in existing team tools](#actions-in-team-tools).

**Measure usefulness (extend R0-3/G2).** Freeze tasks and acceptance before runs.
Report request-to-reviewable-change time, human intervention/review minutes,
accepted/partial/blocked/failed outcomes, revisions, setup/baseline failures and
full cost per accepted task, with unknowns and infrastructure explicit. Record
review rejection reasons and later reopen/revert signals; a merged PR is not a
correctness oracle. Keep failed/unsupported attempts in their proper denominator.
Existing independent install, later-day repeat use and non-Slack G2 criteria stay.

TRAIN follows useful permissioned traces and verified outcomes. Broad multi-agent
teams, custom context engines, arbitrary images, multi-repo changes and preview
platforms remain demand-gated. Browser/check artifacts for a web task can start
as bounded task outputs before building preview hosting.

**Harness reuse.** Qualify upstream capabilities against the pinned integration.
[OpenCode instructions](https://opencode.ai/docs/instructions/),
[skills](https://opencode.ai/docs/skills/),
[MCP](https://opencode.ai/docs/mcp-servers/).
Iterative research/plan/diff/revision is also a peer capability, not a unique
feature claim: [GitHub workflow](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/research-plan-iterate).

<a id="agent-automations"></a>
#### 5.7.1 Agent automations (R2-9.7)

**User outcome.** In Workspace, choose an agent, save its task and allowed
workspace or repository scope, and choose when it should run. Preview the next
scheduled occurrence or explain whether a sample event would match. Enable or
pause the rule, run it on demand, and see why a run started, was skipped, or was
blocked. An on-demand run uses the saved permissions and budget. Each run opens
a Work view with the same progress, stop controls, and results as a submitted
task.

| Slice | First supported workflow | Hosted acceptance |
|---|---|---|
| **R2-9.7a — Scheduled runs** | Run a saved task daily at a chosen local time and IANA time zone. For example, run a repository health report at 09:00 America/Toronto and save the result in Work. Show the next run and let the owner choose whether to skip missed occurrences or catch up once. Default to skipping missed occurrences. Run once when a local time repeats and skip a local time that does not occur. | Save and enable a daily rule, observe one run and one usage reservation for a due occurrence, and find its result after a controller restart. Test both daylight-saving cases, downtime under each missed-run policy, pause and resume, and an on-demand run. |
| **R2-9.7b — Conditional GitHub runs** | Start with a pull request review request on a connected repository. Match the requested reviewer or team, target branch, draft status, and required labels. For example, start an agent review when the selected reviewer is requested on a non-draft PR targeting `main` with the `agent-review` label. Pin the PR head commit and save the review in Work. | A matching review request starts one run for its exact head. A nonmatching event shows which rule failed. Duplicate deliveries, a repeated request for the same head, and a restart between receipt and dispatch still produce one run. Revalidate the PR head and conditions before dispatch. A changed head supersedes stale queued work, and each result remains attributable to its own commit. Qualify on dedicated public and private fixtures. |
| **R2-9.7c — Additional triggers** | Extend the same rule model to weekday or cron schedules, other approved PR events such as ready-for-review, and signed webhooks with a declared payload and scoped credentials. Add event filters such as changed paths as their data can be validated. | Each new trigger defines its allowed source, match conditions, duplicate and replay policy, and supported result delivery. It passes the same restart, pause, budget, and audit checks as the initial triggers. |

**Owner controls and delivery follow-on.** Extend the existing daily and
conditional PR rules with a named owner, allowed repository or workspace,
configured destination and visible rule revision. Preview the next occurrence
or a proposed event match with its would-run or skip reason before enabling the
rule. Reuse existing preview, pause and run-receipt behavior. Route a daily
report to its authorized Slack thread and a PR result to its matching revision
in GitHub when the owner opts in. Preserve the trigger, rule revision, exact
turn and settled or pending usage on the receipt. Verify that a preview creates
zero turns and holds, a paused rule skips the next trigger, and redelivery after
restart recovers the original result and one visible delivery. GitHub result
delivery reuses §5.7.5. [Automation contract](../src/conversation/automations.ts) ·
[OpenHands rule history](https://docs.openhands.dev/openhands/usage/agent-canvas/git-sync) ·
[Claude trigger patterns](https://claude.com/resources/articles/introducing-routines-in-claude-code).

<a id="slack-destination-verification"></a>
**First Slack delivery increment.** In the daily rule editor, let the Work
operator verify one preauthorized Slack destination before opting in. Use the
existing authenticated Work route and active persistent profile and repository
binding. Resolve an operator-authorized destination record to the installed
Slack team, channel and root message timestamp. A channel match or a pasted
link alone conveys no delivery authority. Work-only remains the default.

Use the existing Slack installation identity and a read-only lookup of the
authorized root message. Check the returned team, channel and root against the
selected record. Treat inaccessible roots, transients and mismatches as
unverified. Bind the result to the current Work scope, rule revision and exact
target. An edit supersedes the in-flight result. The check creates zero posts,
runs, holds or schedule writes. [Slack installation identity](https://docs.slack.dev/reference/methods/auth.test/) ·
[Exact message permalink](https://docs.slack.dev/reference/methods/chat.getPermalink/).

The local interactive prototype exercises same-channel root mismatch, revocation,
retry, and a draft change during verification. For production, verify that the
operator's authorization survives neither a scope change nor a revoked grant.
The eventual save and delivery paths must independently recheck authorization.
If Slack access is lost after work completes, retain the Work result and
record why delivery was blocked.

The Work implementation merged at `76f3b23e` and verifies one operator-configured
destination. Signed-in Work opens **Verify thread** only for the matching
configured scope. Local Worker tests cover exact bot identity and target,
allowlists, redirects, and concurrent rule changes. A desktop and mobile
browser fixture checked keyboard
focus, retry, and removal of superseded results. The automatic production build
deployed version `f1a07382` and passed the Worker health check. The optional
destination binding is unset in production. Saving a Slack destination onto
the rule and live Slack delivery are subsequent increments. [PR #220](https://github.com/chester-hill-solutions/cf-opencode/pull/220) ·
[Main CI and native smoke](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/47271132204).

**Harness feedback (R2-9.7c).** An opted-in coding agent reports harness friction
through `report_harness_feedback`. A GitHub collaborator applies `feedback-ready`
to authorize one Work turn on the issue's own branch. The agent investigates,
makes a focused fix when warranted, and reports the result for Review. Local
Workerd tests cover report deduplication, lost write responses, current approval,
and redelivery across a restart. On the isolated Worker, the first signed label
delivery for #147 returned 202 and the turn completed in Work. GitHub redelivery
returned 202 with the same turn and `replayed: true`. Hosted replay across a
controller restart remains a separate check. Manually filed issues also need an
authenticated intake path before the current fingerprint-based webhook can
dispatch them. [Hosted feedback fixture](https://github.com/chester-hill-solutions/cf-opencode/issues/147) ·
[Harness feedback runbook](runbooks/harness-feedback.md).

**Execution and recovery.** Store the trigger rule and its version, owner, agent,
task, scope, and limits. Persist a unique run intent before admission. Use the
rule and occurrence for scheduled work, and the rule, repository, PR, and head
commit for the initial GitHub review policy. Verify webhook authenticity and the
connected repository before evaluating rules. Record the match or skip reason
and link the trigger to the turn, usage receipt, and result. The saved task and
scoped grant define the agent's instructions and allowed actions. Webhook
contents are input data. The first review workflow returns a report in Work.
Apply existing admission limits, cancellation, and spend controls. A denied
budget or revoked grant yields a blocked receipt before dispatch. Pausing
affects future admissions. An active run retains its ordinary stop control.

**Runtime path.** The Conversation controller persists each enabled rule and
uses its Lifecycle job queue to arm a Durable Object alarm for the next due
instant. The alarm dispatches `automation:run`, which checks the rule revision
and occurrence before admitting a turn and scheduling the next wake. Workspace
edits take effect in application state without a deployment. Fixed UTC duties
that apply to the whole Worker, such as alert checks, use source-controlled
Cron Triggers and the Worker’s `scheduled()` handler. PORT-2 carries the same
durable wake contract to the standalone host. See §5.3 for the build order.
[Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) ·
[Worker Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/).

##### Daily runs build sequence (R2-9.7a)

**Current status.** The calendar, durable admission, and Workspace controls
(R2-9.7a.1–.3) are locally verified. Worker tests recover an occurrence through
a controller restart with one Work turn and one usage reservation. Budget
denial leaves a blocked receipt. The browser flow covers preview, save, pause,
resume, retrying Run now, and opening the exact Work turn from run history.
Hosted verification (R2-9.7a.4) passed on the isolated Worker. The alarm fired
after a restart, a replay left one receipt and one reservation, and the live
Work UI and Codex MCP opened the same completed turn.
[Daily run qualification](evidence/workspace-daily-run-codex-live-2026-11-23.md).

Daily runs history projects the execution state of each retained linked turn.
Admission, execution and Slack delivery have independent states. A missing
turn leaves its original admission receipt and a history-unavailable state.
Opening a retained result uses the same Work turn handle as a manual run.
[Automation history issue](https://github.com/chester-hill-solutions/cf-opencode/issues/160).

Start with one daily rule on a selected persistent Work conversation. The rule
uses that conversation's configured agent and granted workspace or repository
scope. Store rule revisions and occurrence receipts with the Conversation
controller. The existing Lifecycle scheduler re-arms from that state on
startup and recovery. Workspace controls use the existing owner authentication,
and run history opens the same Work view as manual runs. The initial rule
applies to Work conversations with no active Slack delivery target.

Use the rule ID and local date as the scheduled occurrence identity. Keep the
rule revision in the receipt and fence older wakes after edits. Claim the date
and link the run receipt to the ordinary queue entry and turn in one serialized
storage transaction. Keep a processed-date cursor when pruning receipts. The
ordinary message idempotency window is seven days. A replayed wake must still
recognize a consumed date after that window. Recheck scope before admitting the
turn and use the existing budget gate before dispatch. Blocked runs record a
reason. Serialize pause, edits and cleanup against automatic admission. Reset
or discard retires the rule with its original workspace profile. A controller
restart or container recycle retains it.

| ID | Owner | Work and acceptance |
|---|---|---|
| **R2-9.7a.1** | Calendar and rule batch · `gpt-6-luna` medium | Add the daily occurrence calculation and revisioned rule contract in `src/automation-schedule.ts` with pure tests. Resolve local time in the saved IANA zone. Run once at the first instant of a repeated local time and skip a nonexistent local time. Use five minutes as the initial late-wake tolerance. After that, skip missed dates by default or catch up once using the latest eligible occurrence. |
| **R2-9.7a.2** | Durable admission batch · `gpt-6-luna` high, parent owns the transaction contract and review | After .1, add `src/conversation/automations.ts` and wire the Lifecycle job and queue receipt through `src/conversation.ts`, `src/conversation/jobs.ts`, `src/conversation/scheduler.ts`, and `src/conversation/admissions.ts`. In `src/index.ts`, route owner reads and writes through `/api/conversations/:key/workspace/automation`, with a separate `/run` action. Exercise early and duplicate wakes, restart before and after queue commit, stale revisions, workspace discard, and denied spend. The same due date creates one turn and one usage reservation. |
| **R2-9.7a.3** | Workspace batch · `gpt-6-luna` medium | Add owner controls to the Work panel and use typed calls in `web/workspace/work-data.ts`. Save the task, preview next run, set missed-run behavior, enable or pause, and run now with a separate request ID and the saved grant and budget. Link admitted receipts to the existing Work turn. Show why a skipped or blocked run did not start. |
| **R2-9.7a.4** | Parent integration and hosted verification | Run `bun run typecheck`, `bun run build:ui`, `bun run check:quality`, and the affected Worker suites. Extend `test/lifecycle-jobs.test.ts`, `test/admission.test.ts`, and `test/budget-http-admission.test.ts` where they cover the relevant boundaries. Use `cf` on the isolated Worker for one due repository health report, replay the wake across a restart, and verify one reservation and one visible Work result. Pause the rule before restoring the prior Worker version. |

Run now is an explicit owner action and remains available while automatic
runs are paused. Pause stops future automatic admissions. Active work retains
its ordinary stop control. The hosted example uses the public repository
fixture. Conditional GitHub review requests, cron expressions, and signed
webhooks remain in R2-9.7b and R2-9.7c.

##### Conditional GitHub review build sequence (R2-9.7b)

The owner can preview a proposed reviewer or team, target branch, and required
labels against a PR in the repository selected in Work. Workspace and Codex
show the first match failure and the exact head observed on GitHub. Preview
does not create a rule, reserve usage, or start a turn.

| ID | Owner | Work and acceptance |
|---|---|---|
| **R2-9.7b.1** | Event contract · `gpt-6-luna` medium | Normalize signed review-request data and check repository, reviewer or team, target branch, draft status, and labels. Identify occurrences by rule, repository, PR, and head SHA. Test signature rejection, changed conditions, and superseded heads. |
| **R2-9.7b.2** | Snapshot and Workspace preview · `gpt-6-luna` medium, parent owns API and Codex | Read current PR state from the selected repository. Return a match reason and exact head through the authenticated Workspace API and `preview_github_review` MCP tool. Verify that preview creates no turn, budget hold, or alarm. |
| **R2-9.7b.3** | Immutable source and text-only report · parent, `gpt-6-luna` high for GitHub source | Read and validate a bounded comparison between commit SHAs. Bind the report to the verified base, merge base, head, tree, and input digest. Recheck GitHub before admission and send one text-only model request through the scoped provider route. The model receives no tools, checkout, or GitHub credential. |
| **R2-9.7b.4** | Durable event-driven admission | Save revisioned rules and verify raw webhook signatures before parsing. Require the saved repository identity. Commit the event receipt and queue intent atomically. Confirm the durable usage owner before starting inference. Store the returned report and settle observed usage. Keep unconfirmed charges for reconciliation. Supersede stale queued work and exercise retries, restart, pause, revoked access, and denied budget. |
| **R2-9.7b.5** | Parent integration and hosted verification | Exercise matching and skipped GitHub deliveries on dedicated public and private PRs. Verify one report and reservation per head, restart recovery, new head attribution, and exact-turn read from Codex. |

The contract and preview checks passed locally for .1 and .2. The .3 source
reader verified head `9434433bc5b201aea14a11f6eecc6d662dd91ddf` and tree
`06bb023a9cfb3d292bd9f9afa5677308e74b8cb5` on the public fixture. Local tests
verified report execution with a synthetic provider, including stale PR state,
incomplete diffs, requests for tools, and lost acknowledgements. The first
report path uses the scoped OpenAI provider and complete textual comparisons.
The .4 backend accepts signed events into its durable journal and uses the
Conversation Lifecycle scheduler. The rule, repository, PR and head identify a
run across GitHub delivery IDs. Local Workerd verification aborted the controller
after journaling, replayed the signed event in the new incarnation, and observed
one provider call, one retained report and one settled reservation. A changed
head was skipped before reservation, and a head change during admission released
the granted hold before inference. Pause, lost repository access, and budget
denial also produced no provider call. An unknown dispatch kept its hold through
controller restart and replay. The five review unit suites and two Workerd
suites passed again on November 24, for 53 tests.

**Hosted preflight (November 24).** On the isolated Worker, each fixture's
signed GitHub ping and redelivery returned 204. Invalid signatures returned
401, both journals stayed empty, and no usage hold was created. MCP and HTTP
returned the same exact-turn reply for the earlier feedback turn. Both hosted
PR lookups returned 503, and the Worker lacked a connected GitHub credential and
the OpenAI review provider credential. The temporary hooks were removed and
the prior deployment restored with `cf`.

R2-9.7b.5 still requires a fixture-scoped GitHub credential, a project-scoped
OpenAI key, and a non-draft fixture with an approved review request. Use the
public fixture first. Verify one report and one settled reservation for the
exact head, no work for a nonmatching request, replay across a controller
restart, supersession of stale queued work, and an exact-turn Codex read of the
review report. Operator recovery for an unknown charge remains a release gate.
[Public fixture PR](https://github.com/chester-hill-solutions/aboiteau-revision-fixture-c1c028/pull/1) ·
[Private fixture PR](https://github.com/chester-hill-solutions/aboiteau-private-qualification-20261123/pull/1) ·
[GitHub commit comparisons](https://docs.github.com/en/rest/commits/commits#compare-two-commits) ·
[GitHub webhook signature verification](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) ·
[Review request event](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request).

<a id="cli-work-submission"></a>
#### 5.7.2 CLI work submission (R1-4f)

**Status.** File and model submission passed local CI and isolated hosted
qualification. The fixture restored the prior Worker version after testing.
GitHub issue lookup passed with the real GitHub CLI and a local receiver.
The hosted CLI-to-Work episode opened the exact turn from a synthetic issue
and verified recovery in Chrome, HTTP and MCP.
[CLI reference](../README.md#reference-cli) · [Repository binding](runbooks/workspace-repository.md) ·
[Hosted model check](evidence/cli-work-submission-live-2026-11-23.md) ·
[Hosted recovery](evidence/workspace-cli-work-recovery-2026-12-03.md).

1. **File submission implemented.** `submit` accepts exactly one of `--text`,
   `--file <path>` and `--issue <url>`. It sends the contents through the
   authenticated message route with the conversation key, idempotency key
   and turn receipt.
2. **Per-turn model selection implemented.** CLI, HTTP and MCP submit accept
   an optional model for queued turns. The selected reference is persisted
   with the turn and included in the idempotency comparison. Status shows
   requested and applied models. Local coverage verifies that an unavailable
   model fails before prompt dispatch or a budget hold. [Worker regression](../test/turn-model.test.ts).
3. **Isolated qualification passed.** A queued Markdown request kept its
   selected model through controller restart and a default-model change.
   Same-key replay returned the original turn, and changing its model under
   that key produced `409 idempotency_conflict`. OpenCode confirmed the model
   in use and applied the new default to the next unpinned turn.
4. **GitHub issue input verified locally (2026-11-24).** `--issue <url>`
   resolves HTTPS `github.com` issue URLs with the caller's authenticated
   GitHub CLI. The existing work-order route receives the title, body and
   canonical URL. Repository routing uses the explicit conversation binding.
   `bun test tests/cli.test.ts` covers the request fields and verifies that
   invalid sources or failed lookups send no work order. The hosted check
   completed with a synthetic issue lookup and the canonical CLI.
   [CLI regressions](../tests/cli.test.ts) · [Worker conformance](../test/cli-conformance.test.ts).
5. **Portable Work links verified locally (2026-11-25).** `link --conversation
   <key> --turn <id>` verifies the turn through the authenticated status route
   and returns its browser URL with only the conversation key and turn ID.
   Chrome verified that a fresh browser waits for a valid connection, opens
   the exact retained turn outside the recent list, reads its reply, and shows
   the expiry message for a missing receipt. The link caused no submission.
   MCP `submit` also returns the link in `workURL`. An idempotent replay points
   to the original turn, using the current MCP endpoint's origin. Hosted
   recovery confirmed the same turn and reply across callers.
   [Browser smoke](../scripts/smoke-work-submit.ts) · [MCP regression](../test/mcp.test.ts).
6. **Structured work order.** The existing request provides the goal. Callers
   can add context or source, constraints and acceptance criteria to an ordinary
   queued request. The turn stores the normalized order and returns it through
   the authenticated exact-turn read. Work Review shows the selected turn's
   inputs alongside the independent checker evidence. The same order replays
   the original receipt. Changing an input requires a different key. These
   fields convey task intent within the selected workspace's existing access.
   The CLI exposes `--context`, `--constraints` and `--acceptance-criteria`,
   and the MCP `submit` tool and HTTP route accept `workOrder` properties.
   Disposable workspace selection and retention policy remain part of the
   broader handoff. [Structured handoff issue](https://github.com/chester-hill-solutions/cf-opencode/issues/134).

**December 3 preflight.** The CLI resolved an existing public synthetic
issue with GitHub CLI, preserved the title, body, source and submission key
at a local receiver, and generated the link after reading its exact receipt.
[Issue #147](https://github.com/chester-hill-solutions/cf-opencode/issues/147).

A local Worker run with synthetic GitHub and OpenCode inputs replayed the same
turn through a durable restart, read it from both clients, applied one
approval and settled accounting. The hosted run uses a deterministic issue
fixture that pauses real OpenCode for one bounded approval.

HTTP and MCP use the shared submission contract for work-order contents and
model selection. Signed PR events and scheduled runs are covered in §5.7.1.

<a id="dispatch-friction"></a>
#### 5.7.3 Friction observed in dispatched work

**Evidence (2026-11-23 ET).** The CivicSignal chat dispatched the GEDS work order
through the authenticated CLI after selecting the repository and branch. An
exact-turn status read confirmed it was running. The deployed turn-list endpoint
returned `404` for both CivicSignal and the Cloudflare monitor smoke conversation.
The monitor chat recorded a timed-out synthetic submit and checked whether it had
been accepted before retrying. It independently verified a synthetic reply. The
isolated daily run demonstrated that Work and Codex can already read a recovered
result by turn ID. [Daily run qualification](evidence/workspace-daily-run-codex-live-2026-11-23.md).

| Observed friction | Roadmap acceptance |
|---|---|
| **Starting and finding work.** Aboiteau Work was installed in CivicSignal, but the chat lacked a callable `submit` tool. The operator had to supply the conversation key, the CLI needed the deployment credential loader, and the turn status check relied on the exact ID retained in chat. | **R1-4c/e/f.** The checkout exposes turn listing over HTTP and CLI. Verify connector capability and the target deployment before dispatch. Use the CLI when MCP is unavailable. Resolve an authorized repository binding or create one with explicit operator intent, then return a reusable conversation and turn handle. Qualify discovery and exact-turn recovery on the same hosted candidate. |
| **Blocked work looked like running work.** The CivicSignal chat reported `running` while approval was pending. The chat polled `questions` separately and relayed requests by hand. | **R1-4b/c/e.** Turn `status` now returns approval or settlement attention when applicable, and bounded CLI/MCP `wait` returns on those blockers. Keep the existing question and answer contract. Prove that an authorized second client can identify the pending request and answer once after reconnect. Qualify opt-in notifications after the reconnect flow. |
| **Completed work looked active while usage was unresolved.** A supervisor verified the delivered Git tree while the exact turn still showed `running` and the successor remained queued. Retrying settlement did not resolve the missing usage acknowledgment. [Issue #148](https://github.com/chester-hill-solutions/cf-opencode/issues/148). | **R1-4b/c/e.** Work records completion before accounting and keeps the held reservation and queued successor visible. The observer retains timestamped tool activity on the active turn. The hosted rehearsal passed for fresh overdue activity, approval recovery, delayed terminal usage evidence and lost Settings acknowledgement. [Hosted verification](#hosted-148-verification) · [Settlement design](plans/settlement-visibility.md) · [Regression](../test/slack-long-turn-recovery.test.ts). |
| **Denying one tool request interrupted the turn.** The hosted API accepted narrower instructions and a one-time denial, then ended the turn with `Step interrupted`. [Issue #149](https://github.com/chester-hill-solutions/cf-opencode/issues/149). | **R1-4b/c/e.** An isolated hosted rehearsal verified that an optional tool denial with feedback reached OpenCode and the original turn completed after steering. A bare denial carries a default note and an explicit operator note can contain up to 500 characters. The runtime-interruption continuation and approval after controller reconnect remain separate acceptance cases. [Denial regression](../test/questions.test.ts) · [Hosted receipt](#hosted-dispatch-rehearsal). |
| **Feedback capability was unknown at dispatch.** Two bound workspaces lacked the reporting tool, and a supervisor filed their feedback. [Issue #150](https://github.com/chester-hill-solutions/cf-opencode/issues/150). | **R1-4f and harness feedback.** #150 closed after [PR #154](https://github.com/chester-hill-solutions/cf-opencode/pull/154) shipped the bounded `feedback` field and a bound live preflight reported the unavailable state with the exact opt-in variable and four missing configuration names. Local fixtures verify a positive issue receipt and approval replay. A positive hosted filing receipt needs a dedicated configured destination and remains on hold with publication. [Preflight evidence](evidence/runtime-plugin-paths-2026-11-24.md#feedback-capability-in-the-preflight) · [Positive fixture](../test/harness-feedback.test.ts). |
| **Routine steps kept interrupting CivicSignal.** Checking archive headers, downloading official sources, extracting into task scratch, and profiling local data each required separate decisions. The operator asked to reuse approval for routine work. A request to save a persistent search provider remained a separate decision. | **R1-4b with R1-4f authority.** Let an operator grant repeatable actions for a single task by action, destination or path, and expiry. Verify approved checkout reads, bounded fetches from declared sources and inspection in task scratch continue without another prompt. Surface out-of-scope and persistent changes for a separate decision. Retain an audit of the grant and its uses. Keep sandbox and credential enforcement under G1. |
| **The monitor had to reconcile a timed-out submit.** Its HTTP caller already uses a stable idempotency key and keeps the primary Slack alert independent of agent triage. | **R1-4a/c, R2-9.7.** Return a durable admission receipt on cold start within the monitor's 12-second client deadline. After a lost response or restart, replay the same key and verify one accepted turn, one prompt dispatch and one settled usage record. Keep budget denial and unknown outcomes distinguishable. [Monitor integration](https://github.com/chester-hill-solutions/chester-hill-solutions/tree/main/apps/cloudflare-monitor). |
| **Slack controls could look active after a click.** Isolated readback verified the stop card update, queue survival and a single final reply. The earlier answer-card test required a separate edit after the question stayed pending. | **R1-4b, Actionable Status.** A live Slack **Approve once** click cleared the request, removed the original card's action buttons and settled the turn. A separate disposable Worker restarted during a real OpenCode approval, then processed the signed test callback once and refused its replay. [Live Slack click](evidence/workspace-slack-hosted-2026-12-03.md#approval-via-slack) · [Hosted controller restart](evidence/workspace-slack-hosted-2026-12-03.md#hosted-controller-restart-and-signed-callback-replay). |

<a id="hosted-dispatch-rehearsal"></a>
**Hosted dispatch rehearsal (2026-11-24).** On isolated Worker version
`8e9e87d3-baeb-466f-a967-abf7ea1e0142`, a repository-free Work turn
`turn_e5877701-e3cf-461c-bc00-f6d117d39824` requested permission for one optional
`printf` command. A second client used MCP to read the pending request with the
original turn ID. The HTTP caller sent narrower instructions, received a
steering acknowledgement for that turn, and denied the exact request once.
The runtime recorded `permission.rejected` with the supplied note. The same
turn retained the expected reply, completed and settled. Turn history showed
one turn. Staging returned to a $0.01 daily budget with zero usage holds and
no spend for the fixture. The pending turn's progress timestamp remained at
turn start while OpenCode recorded a newer tool-part creation timestamp. That
observation grounded the local #148 tool-activity fix. [Issue #149](https://github.com/chester-hill-solutions/cf-opencode/issues/149) ·
[Issue #148](https://github.com/chester-hill-solutions/cf-opencode/issues/148).

The focused local checks passed 54 Worker tests and 49 Bun tests. They
covered retained tool progress, the held settlement and queued successor,
denial feedback, and synthetic feedback capability and receipts.

<a id="hosted-148-verification"></a>
**Hosted #148 verification (2026-12-03).** The disposable Cloudflare Worker
ran source `eb43dfac` with the qualification wrapper at `b7ae0bd`, version
`4e3f1b4b-46cd-4bd5-a329-64ebac2f3400` and deployment
`b550aec7-3ff6-4c68-a280-b24fdb39c9fc`. The OpenCode image matched
`sha256:dfb49125624924e7e819de6a2ed610ec2d2cf73841173b0b147588a1b6248473`.

The fixture aged only the synthetic turn's start time by 31 minutes and let
the live observer run for 35 seconds. Work showed the turn as overdue and
active with fresh tool activity, a pending approval and one queued successor.
A separately authenticated MCP client recovered that same approval. An
authenticated Work request answered it once on the original turn.

The fixture withheld a real terminal OpenCode log row. Work showed the first
turn completed with usage held and kept the successor queued. After releasing
the same durable row, the fixture dropped the Settings acknowledgement after
the native usage source committed. Retry preserved one matching source and
retired the original reservation once. Both turns completed in the same
session. Independent Work API and event replay readback verified one retained
reply and one durable settlement event per turn. The runner restored the
original budget and measured zero held usage and $0.00 model spend.
Product cleanup stopped the runtime and left the checkpoint bucket empty.
Cloudflare readback confirmed removal of the temporary Worker, container app
and checkpoint bucket. [Sanitized receipt](evidence/workspace-settlement-hosted-148-2026-12-03.json) ·
[Issue #148](https://github.com/chester-hill-solutions/cf-opencode/issues/148).

A separate hosted Work dispatch exposed repeated approval prompts for routine
reads and searches within a checkout. [Issue #142](https://github.com/chester-hill-solutions/cf-opencode/issues/142) adds a regression case for a turn-scoped inspection grant.

The isolated Vitest runner reported a Zod import failure while the pinned
native runner passed the suite. Track the resolver reproduction as
qualification infrastructure. [Issue #151](https://github.com/chester-hill-solutions/cf-opencode/issues/151).

**CivicSignal queue and source recovery.** The current checkout terminalizes
queued turns that exhaust startup retries, preserves the remaining queue, and
replays the original receipt for the same key. An independent verified source
checkpoint lets Work and the CLI recover a patch while the runtime is cold and
the full archive has failed. Local regressions verify these cases and reproduce
an exact dirty Git tree at its recorded base. Qualify the matching Worker and
runtime image on a disposable fixture before relying on the changes in hosted
work. The later CivicSignal tree remains unverified.
[Queue incident](https://github.com/chester-hill-solutions/cf-opencode/issues/140) ·
[Source incident](https://github.com/chester-hill-solutions/cf-opencode/issues/141) ·
[Recovery runbook](runbooks/workspace-repository.md#recover-source-after-a-checkpoint-failure).

Use the CivicSignal sequence and monitor retry as hosted acceptance cases for the
shared HTTP, CLI and MCP contract. The existing CLI slice in §5.7.2 is the first
submission entry point for the broader structured handoff tracked in
[Issue #134](https://github.com/chester-hill-solutions/cf-opencode/issues/134).
[PR #133](https://github.com/chester-hill-solutions/cf-opencode/pull/133) added
the private integration and notification plan. Keep client presentation after
the core dispatch and follow-up flow.

Use one sanitized dispatch regression to qualify approved feedback intake
through investigation and Review. Issues #148–#151 were filed manually with
`harness-feedback`. The current webhook also requires the reporter fingerprint
and `feedback-ready`. Track manual intake as part of the supervisor filing path,
and compare the same dispatch before and after the fix.
[Harness feedback runbook](runbooks/harness-feedback.md).

<a id="live-work-updates"></a>
#### 5.7.4 Live updates in Work (R1-4b/c, R2-9)

**Status.** Work streams assistant snapshots for the selected turn and polls
turn status separately. Local reply reads retain the latest assistant text for
as long as the turn receipt is retained. Isolated staging verified browser
reconnect, saved-cursor replay, a pending approval and the retained final reply.
The December 3 hosted run also verified active-controller restart, replay
cursor expiry and a scoped decision from Chrome after refreshing questions.
[Event stream](../src/conversation/event-stream.ts) ·
[Work reply view](../web/workspace/work-turn-reply.tsx) ·
[Stream tests](../tests/work-reply-stream.test.ts) ·
[Worker replay fixtures](../test/worker.test.ts).

First-party Work uses the signed-in browser session to read pending questions,
answer forms or approval requests, stop an active turn and remove a queued
turn. Writes use the session's CSRF and conversation authorization checks.
CLI and MCP keep their existing authentication. Work still distinguishes a
stop request, observed interruption and settlement. The broader runtime
interruption case remains tracked in [issue #149](https://github.com/chester-hill-solutions/cf-opencode/issues/149).

**Hosted transport receipt (2026-11-24).** Chrome used the frozen E14 Work
bundle (`b3383057368b1b5d441378a9ba21fab50ba85fbdbffce7cffd0851cae790e388`)
on the [isolated E14 staging Worker](#reviewed-repository-handoff). Cloudflare
readback confirmed version `8e9e87d3-baeb-466f-a967-abf7ea1e0142` at 100%. On turn
`turn_01b83c87-93a6-4568-b8b9-9fdbab308b21`, Chrome displayed assistant snapshot
1 before settlement and received permission event 2. A browser-side stream
cut led the same open reply panel to reconnect with `Last-Event-ID: 2`.
The original permission remained actionable, and Work's rejection
returned HTTP 204. The reopened stream received steering 3, the replacement
assistant snapshot 4 and settlement 5. The Chrome panel, authenticated reply
route and exact-turn MCP read agreed on the retained final text. A fresh SSE
request from cursor 2 replayed exactly 3–5. Turn history contained one settled
turn. The stage returned to its $0.01 budget with zero holds and zero spend.

**Hosted guard and reset receipt (2026-11-24).** On the same E14 bundle, turn
`turn_a3c7eb43-4cd3-4dbe-b5df-7bbb6df490f8` held one pending approval after
assistant event 1 and permission event 2. `POST /recycle?restart=1` returned
HTTP 409. The exact turn was still running with the same approval and usage
hold. Chrome then received a synthetic `reset` frame at the browser boundary.
Work fetched the real exact-turn reply (HTTP 200, cursor 2), preserved the
visible text and reopened the hosted stream with `Last-Event-ID: 2`. Work
rejected the optional fixture permission (HTTP 204). The original turn then
received steering 3, the final assistant snapshot 4 and settlement 5. Chrome,
HTTP and exact-turn MCP agreed on the retained reply. Replay from 2 returned
3–5, and the stage returned to its $0.01 budget with zero spend and zero holds.
The retained logs on recent synthetic Work conversations began at 1, so they
could not provide a genuinely expired cursor.

**Local fixtures.** The Worker test harness aborts a real local Conversation
Durable Object with seeded running-turn and approval state. On reopen, the
public routes retain the same state, text and cursor. The fixture appends the
later assistant snapshot and settlement and verifies replay and the final
reply. A separate Worker test appends 202 events through the production store,
observes a server reset for cursor 1 after the 200-entry log rolls over, and
recovers the selected turn's latest reply from the public route after both of
its assistant snapshots have left the replay log. The response still carries
the current conversation cursor, and the status route still reports available
output. Reply records follow the existing turn retention policy and are
removed on workspace cleanup. An upgrade can preserve older snapshots still
in the replay log at rollover. Replies already evicted before the upgrade stay
unavailable. On 2026-11-25, all 694 local Worker tests and 57 targeted Bun tests
passed, including turn pruning and workspace discard. Typecheck passed.
[Restart fixture](../test/work-reply-restart.test.ts) · [Retention fixture](../test/worker.test.ts).

**Local quality checks (2026-11-25).** The Work link and rehearsal client
strict-type fixes and the stale lint baseline cleanup passed `check:quality`.
The focused run passed 27 Bun tests, 14 Worker tests and eight Work browser
scenarios, including opening an authenticated exact-turn link.

**Hosted recovery result (2026-12-03).** The dedicated fixture restarted the
controller while a native approval was pending and expired the saved cursor
on that same turn. Work resumed from an exact-turn snapshot. Its approval
controls became available after **Refresh questions** cleared the transient
restart error. Work then sent one scoped decision, and the retained reply
matched the public HTTP and MCP reads. The recycle guard remains in effect for
ordinary hosted traffic. Publishing remains on hold.
[Hosted recovery receipt](evidence/workspace-cli-work-recovery-2026-12-03.md) ·
[Recycle guard](../src/conversation.ts) · [Durable Object code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/).

**Dedicated rehearsal fixture ready locally (2026-11-24).** A separate Worker
entrypoint bundles the frozen E14 application and routes fixture controls to
one reserved conversation. The controls require their own bearer token and
fence the exact active turn, controller boot ID and cursor while the native
container is running and the turn has a dispatched hold and pending approval.
The restart control aborts only the controller. The expiry control advances
the production replay log and retains the selected reply without calling
OpenCode. A Wrangler dry run on `ef4b1ceb02759019f9b92c7d3c485e099b6858cd`
bundled the fixture and E14 assets. A local Miniflare smoke used a synthetic
container and approval. It observed the boot ID change with the same session
and pending approval, then expired cursor 2 and read 200 retained events from
4 through 203 plus the exact-turn snapshot at 203.
[Fixture Worker](../scripts/work-reply-qualification/worker.ts) ·
[Isolated configuration template](../scripts/work-reply-qualification/wrangler.template.jsonc) ·
[Route tests](../tests/work-reply-qualification.test.ts).

The original runner used the E14 Work bundle and two approval-held turns for
restart and expiry. The December 3 isolated rehearsal adapted the runner to
the current Work bundle and exercised both faults on one CLI turn. Future
rehearsals use dedicated Settings, conversation and checkpoint resources,
fresh stage credentials and pinned assets and images. Verify the original
permission and OpenCode generation after the controller boot changes, then
verify the server reset and fresh snapshot on the stale cursor.

**Hosted availability check (2026-11-25).** The isolated E14 Worker served
Work with HTTP 200 and challenged a request to `/api/health` without a bearer
with HTTP 401. The dedicated qualification origin returned HTTP 404 at its
health route, so neither case was verified on November 25.

**Runner verification (2026-11-24).** Chrome ran the frozen E14 Work assets
against a localhost stage simulation. Both cases reached their exact-turn final
reply. A separate prevented-expiry run exercised failure cleanup and restored
the original budget with no active synthetic turn. A filled private stage
configuration passed Wrangler dry-run with the matching Work assets and both
pinned E14 images. The December 3 hosted receipt covers both cases.
[Rehearsal runner](../scripts/work-reply-qualification/rehearse.ts) ·
[HTTP client tests](../tests/work-reply-qualification-client.test.ts).

1. **Qualify the implemented reply stream.** Confirm that the selected turn
   replaces its in-progress snapshot, reconnects from the last applied
   sequence, ignores duplicate events and reloads the latest retained reply
   after expiry. Keep the existing question and permission routes.
   **Acceptance.** Observe evolving text before the turn settles. Disconnect
   the client, restart the controller while the turn is still open, and reopen
   the same turn from its cursor. Verify that the reply resumes without repeated
   text, reaches the same retained final reply, and keeps any pending approval
   actionable. Exercise an expired cursor separately.
2. **Show changes as they happen.** After reply streaming passes, record bounded,
   turn-scoped updates for observed file changes and actual check results.
   Show changed paths and, where available, an on-demand diff marked **In
   progress** against a recorded base. Keep the latest change summary recoverable
   from durable state, including when the replay window has expired. Attach each
   check result to its input and show when later edits make it stale. Review owns
   exact-tree verification and the final patch. Use the same retained change
   and check evidence for [existing team tools](#actions-in-team-tools).
   **Acceptance.** In a disposable workspace, edit files and run a check. Confirm
   that the changed paths and check result appear before the turn finishes.
   Disconnect Work, restart the controller, and reconnect after another edit.
   Verify that earlier updates still appear, the new edit appears once, and
   the earlier check is marked stale when its input changes. Compare the final
   Review tree with the workspace and confirm that replay ran neither tools nor
   checks again.

Run both acceptance cases against the isolated Worker and record the observed
event sequences, turn IDs, and evidence of a controller restart.

<a id="actions-in-team-tools"></a>
#### 5.7.5 Actions in Slack, GitHub and connected clients (R2-9.8)

**Planned.** Slack already supports questions, status, checks and a signed
`!publish` command. Its publication instructions currently require a selection
copied from Work. E14 supplies the reviewed-revision and interrupted-publication
contract. Reuse it and the shared R1-4 turn state. Work serves direct use and
operator recovery. Hosted E14 qualification and publishing stay on hold.
[Slack workspace commands](../src/slack-workspace-commands.ts) ·
[E14 contract and rehearsal](#reviewed-repository-handoff).

**R2-9.8a — Slack publication summary and action.** Show the bound repository,
base and exact candidate commit in the originating thread, along with check
results for that commit, gaps in verification, and the action an authorized
maintainer can take. Resolve the reviewed selection on the server and bind the
action to it. Use the existing E14 request ID for status, retry and receipt
replay. Display whether it is pending, stale, blocked or already published,
with the appropriate next action and the confirmed PR link when available.
If the checkout cannot be verified, show that state and offer an explicit
refresh when available. Preserve the separate authorization for a remote write.

The first slice adds `!review` to existing authorized Slack workspace threads.
It reads the shared Work Review and publication status, attributes check results
to the exact committed revision and tells the user when the checkout or checks
are unverified. It uses the existing signed-event receipt to suppress duplicate
event delivery. A signed local Worker fixture verified one reply after intake
mailbox eviction and redelivery, a cold read that kept the runtime stopped, and
refusals for an unauthorized actor, a disabled channel and a different thread.
The command created zero new turns, usage holds, checks or remote writes. The
shared bot has no configured workspace-command channel. Activation there and
scheduled result delivery are still open.

The normal build deployed the merged Worker at version `57145042`. The
production health check returned HTTP 200 and the existing Slack Markdown
binding remained present. [PR #218](https://github.com/chester-hill-solutions/cf-opencode/pull/218).

**Acceptance.** Using Slack and a disposable GitHub fixture, submit a change,
request a revision in the originating thread, and publish the reviewed candidate
from the thread. The existing publisher checks the immutable selection and
current remote. A moved head makes the action stale and requires a fresh
selection. Replay the same signed action after lost acknowledgements and a
controller restart. Verify one publication and draft, a readable result in the
thread, and zero additional model turns for status or publish retry. Develop
against local fixtures until the hosted publication hold is lifted.

**R2-9.8b — Review evidence on the GitHub revision.** Put the durable review
summary in the GitHub PR with the exact commit and verified tree. Include what
changed, which checks ran and their provenance, and what remains unverified.
Link GitHub's diff from the Slack receipt. On a head change, keep evidence
attributed to its original revision and make the current revision's unverified
state visible. Retry a lost evidence write against the same publication and
revision so it updates one record. Report the draft and evidence-delivery
outcomes independently. Repository owners keep their existing merge rules.
[Exact-change evidence](../web/workspace/work-review.tsx) ·
[GitHub status checks](https://docs.github.com/en/pull-requests/reference/status-checks).

**R2-9.8c — Shared turn and recovery controls.** Reuse the existing R1-4b/c/e/f
status, questions, cancellation and return handle. Put the result, blocker and
next authorized action in the originating thread or connected client. Show what
selected source context was used with the task, subject to the caller's access.
Follow-ups act on the intended turn and pending question. Exercise reconnect,
replay and competing answers across authorized clients. Show a requested stop,
an observed stop and financial settlement as separate states. Preserve the
same exact-turn links, retained results and scoped access on reconnect.
[Caller and delegation contract](#codex-delegation).

**R2-9.8d — Attributable approval and publication.** Reuse R1-5/6 and G1 for
principal and repository authority. At action time verify the current caller's
scope for approval, publication or retry. Record the initiating actor, the
authorizing actor, the repository and revision, and the effect confirmed by
GitHub. Exercise revoked access, copied or expired interaction references,
unrelated actors, and duplicate delivery. External multi-user rollout follows
the existing authorization gates.
[G1](#g1--safe-execution-boundary) ·
[GitHub caller authorization in Slack](https://docs.github.com/en/copilot/how-tos/copilot-integrations/integrate-cloud-agent-with-slack).

Use one bounded bug-fix handoff as the product acceptance case. Slack contains
the request, pending decision, follow-up and outcome. GitHub contains the diff,
evidence and ordinary review. A connected client can recover the same result
through its authenticated handle. Keep scheduled and event-triggered delivery
under [R2-9.7](#agent-automations).
[Slack follow-up pattern](https://learn.chatgpt.com/docs/third-party/slack) ·
[GitHub review pattern](https://claude.com/resources/articles/introducing-claude-ship).

<a id="agent-browser"></a>
#### 5.7.6 Agent browser — headless and headed (R2-11)

**User outcome.** When an explicitly opted-in task needs a real browser —
reading a rendered page, exercising a UI or capturing a screenshot — its
conversation can use one isolated, disposable CrabScape browser through the
existing agent surface. The standard standalone distribution must include the
separately pinned browser component outside the harness image and make it
available on demand; no manual per-conversation provisioning is required. A
conversation that does not opt in behaves exactly as today. This is an agent
browser, never a person's profile or session.

**Two modes, one contract.**

- **Headless (default).** `crab-headless` runs headless Chromium in its own
  container or VM and publishes the own-tab MCP surface over a support directory
  (Unix socket) or an authenticated loopback TCP bridge. This is the normal mode
  for server-side work and keeps the harness image free of Chromium.
- **Headed (opt-in).** `--headed` (or `CRAB_HEADLESS_HEADED=1`) runs a real
  Chromium window on the image's Xvfb display. The viewport and screenshots stay
  at the emulated 1280×800 layout; the user agent changes from
  `HeadlessChrome/...` to `Chrome/...`. Use it only when a site treats headless
  browsing differently. It is a virtual display, not a person-facing remote
  desktop, and it exposes no VNC.

**Attachment.** Reuse the existing contract rather than adding a second browser
path. The standalone supervisor provisions one instance per opted-in conversation
and exports
`CRAB_BROWSER_MCP`, exactly one of `CRAB_BROWSER_SUPPORT_DIR` or
`CRAB_BROWSER_TCP`, and `CRAB_BROWSER_TOKEN_FILE` for TCP. The `crab-browser`
plugin turns that into the `crab-browser` MCP server and `crab-mcp` proxies to
the instance. The bearer token stays in a `0600` file; only its path enters the
OpenCode environment. Chromium is not added to the harness image.
[Toolchain](harness-toolchain.md#browser-attachment) ·
[plugin](../runtime/opencode/crab-browser/server.ts) ·
[environment contract](../src/browser-mcp.ts).

**Status and pin reconciliation.** The attachment contract and plugin exist with
focused tests for support-directory attachment, token-protected TCP attachment, mode
validation, unload removal and the environment allowlist. CrabScape's upstream
integration contract was written against `61826cd0` and landed at `480efa31`;
the current repository bridge source pin is `ec3c33f4d6274acb014079536fa81226a8314ae7`
in `.github/workflows/image.yml` and `scripts/build-crab-mcp.sh`. The
`crab-headless` image digest and bridge are separate artifacts. The 2026-12-02
evidence records the historical v0.1.0 `crab-mcp` release asset
(`sha256:40574452aa966607f560c9e8f14b0eb1d0dda674ede2c9a10773e115c6cecc70`)
and a then-current image digest; it is not proof that either is the current
standalone distribution pin. Before release, select and record supported
image and bridge digests, distribution rights/availability, and compatibility;
the source pin must not silently substitute for that release decision. The
current local host CLI provisions a container, but the standard standalone
installer/bundle and end-to-end lifecycle are not yet qualified.
[Historical pin and runtime evidence](evidence/crab-browser-pin-2026-12-02.md).

**Local implementation (2026-12-02).** `src/browser-attachment.ts` owns the
shared validation and discovery wait; the plugin and control server use it.
`/start` refuses a stale or half-configured endpoint only when
`CRAB_BROWSER_REQUIRED=1`; otherwise it reports the browser as degraded.
`src/browser-host.ts` and `scripts/browser-host.ts` build the standalone
`crab-headless` container spec and `up|down|status` CLI. `scripts/build-crab-mcp.sh`
builds the pinned bridge; `Dockerfile` installs it when present, and the image
workflow checks out the pinned source. These are implementation pieces, not the
portable release bundle: normal standalone install must carry the compatible,
independently pinned artifacts so first use needs neither manual provisioning,
Cloudflare nor an online registry login. Conversation attachment remains
explicit opt-in; omission or failure is visible and never silently downgrades
the install. Headless is default and `--headed` is opt-in.

**Recorded upstream contract.**

- **Artifacts and pin.** The browser image and bridge are separate, independently
  pinned artifacts outside the harness image. Historical evidence records a
  `crab-mcp` v0.1.0 release asset and SHA-256; current repository source is
  pinned separately at `ec3c33f4…`. Choose release artifacts and verify digests,
  distribution rights, private-artifact availability and bridge/image
  compatibility before claiming a portable bundle. The prepared bundle must install
  offline and must not require registry login or Cloudflare at install/use time.
  The discovery record is `protocol_version: 1`; `crab-mcp` relays it without
  enforcing it, so compatibility needs an explicit gate.
- **Modes.** Headless is the default. `--headed` (or
  `CRAB_HEADLESS_HEADED=1`) runs Chromium on the image's Xvfb display with the
  same 1280×800 layout and screenshots and a non-headless user agent. Budget
  about 1 GiB per idle conversation; headed needs the image's 512 MiB `/tmp`
  tmpfs, and `/dev/shm` is not required.
- **Shared directory.** The browser and `crab-mcp` must run as the same numeric
  uid; `run-<pid>/` is `0700` and the socket and discovery file are `0600`, so a
  group does not grant access. The harness runs as UID 1001. The support
  directory may be mounted at a different path.
- **Transport.** Use the support directory on one host with a shared filesystem.
  Use the authenticated TCP bridge when there is none. Cloudflare Containers
  have neither a shared host filesystem nor an inbound port, so they need an
  outbound tunnel or a sidecar. TCP carries MCP but not file bytes.
- **Readiness.** Wait for `rust-agent-headless.json`, then use
  `crab-headless --probe` or `crab-mcp` plus `tools/list`. `crab-mcp --check`
  only proves the socket accepts. Discovery is typically 0.8–1.6 s; allow 15 s,
  or 30 s for a cold page. Exit `70` means Chromium died; restart and reconnect.
- **Artifacts.** `screenshot` is inline base64 PNG. Downloads land in
  `<support>/downloads/<name>` and `list_downloads` returns metadata only.
  `upload_file` reads `<support>/agent-uploads/<name>` (≤ 1 MiB, no symlink or
  traversal). Downloads and uploads need the shared directory.
- **Capabilities.** `tools/list` advertises 70 descriptors and `capabilities`
  reports the 28 executable tools. Gate on the required verb names, not the
  list length.
- **Isolation and teardown.** One support directory is one browser, profile and
  audit log. SIGTERM/SIGINT closes the browser and removes the discovery file
  and socket with exit `0`; `SIGKILL` exits `137` and may leave a stale socket
  that the next start replaces only when it refuses. There is no in-band
  close/restart tool; process lifecycle is the contract. The supported host
  path also removes the browser container, which kills any surviving Chromium
  or Xvfb child; a direct binary teardown on macOS is not the supported path.
- **Sensitive origins and egress.** The standalone host must enforce the
  conversation's network policy at the host boundary and fail closed. The
  image's `--allow-sensitive` list is not a general egress firewall and cannot
  replace policy enforcement. A refused destination is policy-blocked, distinct
  from an unavailable browser; neither may trigger a bypass or silent fallback.
- **Agent boundary.** The support directory and token file are readable by the
  agent uid by design; they keep other users out, not the agent. Use only a
  dedicated disposable browser profile, never a personal profile or credential.

**Storage boundary.** Stow is the durable workspace authority, not the browser's
filesystem. Here Stow is `stow-s3 workspace serve` over the local `/workspace`:
an S3 API, not a POSIX mount. The browser needs a real local support directory
for `run-<pid>/read.sock`, Chromium's profile and its download/upload paths; S3
cannot hold the socket, file locks or atomic renames, and a Stow-backed browser
would require the FUSE/POSIX shim §9 rejects. It would also mix ephemeral
runtime state into the workspace and add a second writer (I9). Use a local
ephemeral support volume owned by the same uid. Keep Stow for artifacts the
harness deliberately copies into `/workspace`: downloads land in
`<support>/downloads`, uploads are staged in `<support>/agent-uploads`, and the
harness/agent is the single writer that promotes chosen bytes. Over TCP there
is no file channel, so only inline screenshots are available. A future
file-artifact tool or a browser-side staging uploader is a new decision, not
part of R2-11.

**Portable standalone work plan.** Keep this work within R2-11; do not add
personal-profile access, human takeover or change R2-12.

**Next scoped implementation after recovery:** package and wire the separately
pinned browser artifacts into the standard standalone install, with explicit
per-conversation opt-in and no online registry prerequisite. First close the
rights/digest/compatibility decision; then implement the install/lifecycle slice.
Qualify headed mode separately before completing R2-11. Keep hosted transport
(outbound Access tunnel or same-namespace sidecar) and R2-12 separate.

1. **Distribution and artifact decision.** Confirm rights to redistribute the
   separately pinned CrabScape image and bridge, including private artifact
   access and offline prepared-bundle availability. Record immutable digests,
   source/release provenance and bridge/image compatibility. No mandatory
   registry login or Cloudflare dependency is permitted; fail release readiness
   if rights or bytes cannot be secured. Never omit the component silently.
2. **Install and opt-in lifecycle.** Include the browser artifacts in the
   standard standalone distribution outside the harness image. Make them
   available on demand without manual provisioning. Keep browser use off unless
   the individual conversation opts in; allocate one disposable profile,
   support directory, bridge and container per conversation. Headless is the
   default; headed/Xvfb requires explicit opt-in. Report `unavailable`
   separately from `blocked` by policy, with no fallback that weakens policy.
3. **Policy and teardown.** Enforce host egress restrictions fail-closed for
   browser traffic, with no secret injection into browser-visible state. Bound
   startup/restart attempts and teardown; cancellation and close must stop all
   browser descendants. Do not replay an action when its outcome is ambiguous;
   surface the unknown result for explicit resolution.
4. **Verification.** On a clean Linux host with no network/registry credential
   dependency, verify the prepared bundle and ordinary standalone work. Exercise
   two isolated conversations and an approved local fixture: navigate, read,
   interact and capture a screenshot. Prove cross-conversation isolation,
   denied egress, cancellation/close without orphan processes, and that ordinary
   work is unchanged when the browser is unused or unavailable. Record exact
   artifact digests, observed mode, policy decisions, lifecycle outcomes and
   compatibility evidence. Do not infer external-site or hosted qualification
   from a local fixture.

**Acceptance.**

1. Standard standalone install contains the independently pinned, compatible
   browser component outside the harness and can provision it on demand without
   manual setup, mandatory registry login or Cloudflare. Rights, availability
   and digests are recorded; missing artifacts fail explicitly, never silently.
2. Browser use is conversation opt-in. A conversation that does not opt in, or
   whose browser is unavailable, retains ordinary work. Policy-blocked requests
   are reported distinctly and never bypassed. No personal profiles or human
   takeover are present.
3. A clean Linux smoke runs in two concurrent isolated conversations against an approved
   local fixture: navigate, read, interact and capture a screenshot. It verifies
   headless default and repeats the task with explicit headed/Xvfb opt-in.
   Record user agent, viewport and observed mode. Verify inline screenshots
   on both transports and file transfer only on the shared directory.
4. Each conversation has separate support directory, disposable profile,
   endpoint and browser instance. Cross-conversation state, cookies, files and
   logs are inaccessible.
5. Host egress enforcement fails closed; denied navigation is proven. No
   secrets enter browser-visible state or agent arguments/environment.
   Require operator approval of sensitive origins at launch. Refuse remote
   binds without both the explicit flag and token.
6. Cancellation, eviction and close stop the instance and descendants without
   orphans. On exit 70, bound restart attempts. Ambiguous browser actions are not replayed automatically.
7. Ordinary work is unaffected when the component is unused or unavailable;
   browser failure does not silently weaken policy or block unrelated turns.
8. The capability gate checks required executable tool names, not descriptor
   counts, and records exact image/bridge digests and compatibility evidence.
   Missing required verbs disable the browser for that conversation while
   admission and settlement continue.

**Deliberately out of scope.** Bundling Chromium in the harness image; a
person-facing remote desktop, VNC or shared browser; arbitrary network exposure
of the bridge; treating page content as trusted instructions; and any claim of
feature parity between the desktop CEF product and the headless backend. R2-12 is
the separate, demand-gated human-handover path; it does not widen this section.

<a id="browser-handover"></a>
#### 5.7.7 Browser handover — human takeover (R2-12)

**Status: proposed, planning only; not implemented.** R2-11 deliberately excludes
a person-facing remote desktop. R2-12 is the separate, demand-gated path that
adds one. The existing `crab-browser` attachment contract and the harness image
boundary are unchanged: Chromium, Xvfb and the VNC server stay in the browser
image.

**Research (2026-12-02).** A three-pass review of RFC 6143, x11vnc/noVNC,
Cloudflare Containers, the local `crab-browser` checkout and the browser-live-view
market is recorded in
[browser handover research](evidence/browser-handover-research-2026-12-02.md).
It changes four things in the plan: RFB is justified because the human needs
browser chrome and native dialogs that CDP cannot show; the WebSocket must
terminate at the relay so the DO only forwards the upgrade; a single-use ticket
conflicts with RFB's lack of resumption, so the lease token must be
reconnectable; and the VNC socket must not live in the shared support directory
because the harness `agent` runs as the same UID 1001. It also recommends a real
lease with an epoch, since no surveyed product ships one, and rejects KasmVNC
because it breaks RFB and requires its own client. noVNC has no IME, which is
recorded as a handover limit rather than solved.

**User outcome.** The agent reaches a step it must not decide alone — a sensitive
origin that returns `confirmation_required`, a captcha, a 2FA prompt, a payment
sheet, or a download whose destination matters. The operator is offered the live
tab, takes control for exactly that step, releases, and the agent continues with
a recorded note of what changed. Inspection (watching a run) is supported as a
read-only side effect of the same feed; approval is the priority path.

**Locked decisions (2026-12-02).**

- **RFB, not CDP screencast.** The human sees the Xvfb desktop, including browser
  chrome and native dialogs, not only the page surface. CDP is not a fallback.
- **Standalone host first.** The browser already runs on the host path. The
  hosted Container/DO transport is deferred and conditional on demand.
- **Handover implies headed.** RFB needs an X display, so a handover-capable
  conversation launches `--headed`. This is the existing ~1 GiB and 512 MiB
  `/tmp` headed budget and the `Chrome/...` user agent, not a new size.
- **View-only is free.** One display, two listeners; `view` and `control` are
  ticket scopes and separate server-side sockets, not separate feeds.

**Transport.** Two `x11vnc` instances run beside Xvfb in the `crab-headless`
image on Unix sockets in a browser-private `0700` directory: a view-only listener
and a control listener that starts only while a lease is armed. The socket is not
in the shared support directory, because the harness `agent` runs as the same
numeric UID 1001 and could reach it; the volume is mounted only into the browser
and the host/product relay. The relay terminates TLS, validates the ticket and
serves `noVNC`; the RFB stream never enters the Conversation DO, SSE or the
workspace. The hosted path reuses the tunnel or a browser DO, and the DO forwards
the WebSocket upgrade rather than parsing frames. `x11vnc` (or TigerVNC
`x0vncserver`) and a cooperation/lease projection are upstream prerequisites
owned by `crab-browser`; Aboiteau does not put a VNC server in the harness image.

**Control lease.** At most one control viewer. The lease is a durable record with
`owner`, `epoch`, `expiresAt` and `reason`, not socket state; reconnecting does
not reset it. While held, mutating MCP verbs (`navigate`, `click`, `type`) return
`person_takeover` (`can_write: false`), and the next action requires a fresh
read; read verbs may complete with `stale_authority`. Release is explicit and
emits `browser.handover { leaseId, operator, duration, finalUrl, screenshot }`.
The default is auto-resume on release. An operator may instead **hold**, which
keeps the agent paused. A viewer that disconnects without releasing is
auto-released after two minutes; a hold is capped at two hours and then
force-released with an alert. No viewer can strand a turn. Tickets are signed,
short-lived and scoped; a redeem ticket exchanges for a lease-scoped token that
survives a reconnect, and a second control redeem closes the first.

**Handover is not approval.** A human acting in the browser resolves the site's
block; it does not answer a harness permission. A pending
`confirmation_required` still needs its normal answer, and the agent re-plans
after a handover rather than treating the human's action as a grant.

**Security boundary.** No public VNC port. Unix socket or loopback only; the
listener is off unless armed, and the control socket exists only for the lease.
Authentication is a short-lived, scoped redeem ticket exchanged for a
lease-scoped token — not the shared bearer and not the RFB password. Audit
records operator, start, end, duration and final URL, not keystrokes. The
security review extends G1 with interactive remote input; it does not close it.

**Slices.**

| # | Slice | Exit evidence |
|---|---|---|
| P0 | x11vnc two-socket + relay + `noVNC` spike on a Linux host | Measured fps, latency and bytes; `-viewonly` and control exclusivity proven; clean teardown |
| P1 | View-only on standalone | Browser-private VNC volume and host relay; operator watches through a `view` ticket; the agent cannot reach the socket |
| P2 | Control lease | Durable lease with epoch; `person_takeover`, `browser.handover`, reconnect/hold/timeout, audit row, sensitive-origin recheck |
| P3 | Hosted transport (demand-led) | Tunnel relay or browser DO; no public port; Access hostname application |

P0 is tracked as
[#194](https://github.com/chester-hill-solutions/cf-opencode/issues/194).

**Acceptance.**

1. A conversation without handover behaves exactly as today.
2. The approval story completes: the agent blocks, the operator takes control,
   completes the step, releases, and the agent continues with a recorded
   handover and no change to approval state.
3. Only one viewer can control; a second is view-only or refused.
4. A disconnected viewer cannot strand a turn past the timeout.
5. No VNC port is reachable except through the authenticated relay, and the
   agent's shell cannot reach the RFB socket directly.
6. Teardown removes the VNC processes with the browser container.
7. A viewer reconnect preserves the lease; a disconnect past the grace period
   releases it.

**Open items, deliberately unsolved.** Keystroke redaction, session recording
(as opposed to audit metadata), and whether a view-only ticket persists across
turns or ends with the active turn.

**Out of scope.** VNC into the harness container; a public VNC port; an
always-on desktop; shared displays across conversations; CDP screencast as a
substitute transport; hosted Container/DO transport before standalone
qualification and demand.

### 5.8 Memory — soul, team, user, and a decision filter

**Authority and status.** User-directed, 2026-11-16. Design settled. MEM-1 deployed
2026-11-16 (inert until a decision credential is set); MEM-2 shipped 2026-11-16. Not a general memory platform, transcript search or context engine:
the session already owns compaction, and nothing here replaces it. Provider research
and API shapes: [decision-model providers](evidence/decision-model-providers-2026-11-16.md).

**Three layers, ordered by stability.** `soul` is who we are — voice, values and
boundaries — and lives in the repo as a reviewed constant, not in storage, because
character is a product decision and the agent may never rewrite it. `team` memory is
what is true about this place (environment, conventions, deploy traps). `user` memory
is who the harness is talking to (preferences, standing instructions). Team and user
memory are bounded records in the harness, injected by `buildPrompt` ahead of the
existing Slack and workspace context, so they answer while cold. Soul carries
instructions; memory carries statements, quoted as data. A remembered sentence never
gains authority over the soul.

**The filter is a decision model, not judgement prose.** After a turn, one typed
`Noul` question answers whether the turn states something worth keeping; a second
typed question picks the scope. The stored sentence is verbatim from the turn — the
model never authors memory — so a wrong accept is visible noise rather than an
invented fact. Provider: OpenCode Console System One (`jev-1.13`), through the
provider already configured; the neutral `DecisionPort` keeps OpenAI Decisions,
Cloudflare Clef and OpenRouter behind the same contract, and `rules` is the offline
fallback. Confirmed defaults: threshold `P(yes) ≥ 0.9` for unattended writes,
shadow mode first, no provider swappable without measurement.

**Constraints carried from this repo.** Writes are hard-capped with an error rather
than silent eviction; duplicates are rejected; entries are scanned for injection and
invisible characters; team writes require approval; each decision call is a spend and
therefore takes an auxiliary reservation with a per-turn token cap, recorded in the
ledger. Failure at any hop means no write and no turn impact. The call runs in the
harness, not through `src/provider-egress.ts`, which is chat-only by design.

| Slice | Depends | Work | Done when |
|---|---|---|---|
| **MEM-1 / M — decision port** | **IMPLEMENTED**; live proof pending `DECISION_API_KEY` | `DecisionPort` (`decide({state, questions})` → typed answers) with the System One adapter on OpenCode Console, `rules` fallback, and shadow recording. No host is hardcoded; the credential comes from the vault. | One real turn produces a `Noul` answer with probability and latency recorded; provider failure yields no decision and no turn impact; adapters pass shared fixtures. |
| **MEM-2 / M — memory + soul** | **DONE locally, 2026-11-16** — Soul constant; bounded team and user records in the Settings DO with provenance, caps, dedupe and injection scan; `!remember`/`!memory`/`!forget` (cold-capable, harness-only); `buildPrompt` injection in fixed order. | `!memory` answers with no execution running; soul/team/user appear in prompt order; cap overflow errors instead of evicting; no memory reaches the prompt as an instruction. |
| **MEM-3 / S — gated writes** | MEM-2 + shadow evidence | Candidate queue with `!memory pending`/`approve`/`reject`; unattended user-scope writes only after a shadow review shows acceptable precision. | Shadow decisions are reviewed against hand labels; auto-write stays off until that review is recorded. |

**Open questions.** Whether the existing Console key authorises `/systemone`;
whether gateway-served `gpt-6-luna-decision` and `gemini-decision-1` share Jev's
calibration; the retention of `jev-1.13-free`; and every request and response shape,
which is documentary only because research made no authenticated call. The first
adapter call settles the key question; the rest bind only the writes that rely on
them.

<a id="codex-delegation"></a>
### 5.9 Delegation from AI surfaces — ChatGPT first-class client (2026-11-23)

**User outcome.** From an existing AI conversation, say "spin this up in an
Aboiteau." The originating assistant delegates a bounded job to a remote or
operator-owned Aboiteau environment and receives a durable return reference.
The user can close the initiating conversation, later inspect progress, answer
a question, authorize a publication or request a revision from any supported,
authorized client. No enduring local agent worktree is created. Aboiteau owns
execution and conversation state, not the originating AI surface. Remote
continuation remains subject to explicit quotas, leases, permissions and host
availability; a handoff is not a guarantee of uninterrupted execution.

**Existing integration and ownership.**
- **R1-4e is in use for the one-operator pilot.** Its seven core MCP tools use
  the existing turn, question and cancellation routes. The connector also
  exposes PR review preview and accepts per-turn model selection on submit.
  Each host configures its connection and a per-tenant API key; the operator
  token is rejected on `/mcp` and tenant routes.
- **R1-4a/b/c own turn identity, event replay, questions, permissions, stop and
  read semantics.** Do not add another FIFO, chat database, retry runner or
  independent message settlement flow. A durable project/workspace reference
  may outlive a bounded turn receipt; explicitly document retention/expiry and
  fetch remaining work through existing owned workspace/conversation APIs.
- **R2-9 owns repository attachment, readiness, change evidence, review package,
  revision and explicit PR publication.** Delegation may begin without Git.
  A ChatGPT plugin cannot silently grant GitHub access or publish a PR.
- **PORT owns hosting changes.** MCP, handoff, events and the plugin must target
  the public caller contract, not Cloudflare-specific DO internals. Current
  deployment remains supported until qualified replacement.
- **G1/G1-C are still open.** Operator-only prototyping may use the current
  scoped environment, but external plugin installation requires verified
  per-principal authorization, tenant separation and least-privilege operations.

**Branch delegation pilot (2026-12-12).** The [scoped MCP connector](../integrations/harness/README.md)
uses the existing repository binding and queue. One expiring grant covers a
supervisor or a single worker. The original turn receipt commits with the
order. A fresh client can recover it by slot, check the observed base and
checkpoint evidence, and request a stop. Local tests cover receipt loss,
rotation, concurrent admission, cancellation and isolation between slots.
A grant now pins the starting commit. The operator can limit daily agent
admission. The [offline review command](../integrations/harness/README.md#recover-or-combine-committed-changes-offline)
combines disjoint reviewed trees in a fresh checkout and refuses overlap.
Separate [local recovery checks](evidence/production-readiness-2026-12-12.md#recovery-evidence)
verified the restored pinned base, ARM64 upgrade and rollback between
image builds, and approval replay across a Worker restart. Both local
image sizes passed the default limit. Native AMD64 qualification and
hosted evidence remain open.
This is a trusted operator pilot. It does not close G1 or G1-C.

The [browser setup walkthrough](evidence/production-readiness-2026-12-12.md#browser-onboarding-and-agent-settings)
covers the verified owner's model, optional repository and progress settings.
Operator credentials, command rules and limits stay outside the editable
preferences. [Branch preparation in Work](evidence/production-readiness-2026-12-12.md#branch-preparation-in-work)
now supports explicit pinned starts and recovery before the first request.
The next check is a hosted, agent-scoped run and reconnect.

For a broader rollout, prove three workflows in order.

1. A user can issue, narrow and revoke per-principal access in Work with
   enforced cost, tool, credential and network limits. Revocation shows which
   jobs continue and provides an explicit stop action.
2. Parallel orders start from one verified commit. The owner can compare
   patches, spot overlapping paths, run integration checks in a fresh
   workspace and authorize publication of exactly the reviewed result.
3. After losing the client and runtime, restore the selected checkpoint into
   a clean workspace. Verify the source tree, session, pending approvals,
   accounting and replay behavior through upgrade and rollback. Record the
   recovery time and any work after the last verified capture.

**R1-4f — structured handoff contract.** Work, the reference CLI, HTTP and MCP
now share an optional work order on the existing queued submit contract. The
first slice immediately returns a durable turn receipt and records the goal,
selected context, constraints and acceptance criteria. The broader envelope
adds a user-approved target workspace
(create disposable / keep / existing), goal, concise selected context with
source/provenance, acceptance criteria, known constraints, repository and base
when chosen, allowed tools/actions, limits, and publication authority.
Avoid shipping the whole upstream transcript by default; no assumption that
ChatGPT exposes the original conversation ID or prior messages to the plugin.
Record the originating client as optional opaque metadata, never as a trusted
identity or a required callback address. Use authenticated account/workspace
identity for all reads and writes. A client-generated idempotency key and
payload digest must preserve replay/conflict semantics across a restart. Return
the existing conversation/turn reference plus an owned workspace identity and
a stable user-visible link/handle; avoid a second mutable "run" authority.
Status exposes accepted/running/blocked/reviewable/failed/cancel-requested,
current question, last meaningful progress, known/reserved/unknown usage,
retention and next user action from existing states. Do not imply exactly-once
side effects or permanent turn receipts.

**Questions and answers.** R1-4b's pending question/permission surface is the
single truth. Aboiteau records every interaction with a scoped first-answer-wins
acknowledgement; an authorized second client can reconnect and continue.
Notifications never decide on behalf of the user. Sensitive actions (credential
connections, expanded execution permissions, destructive discard, remote
publication) require their own policy/explicit approval. Do not copy provider
secrets into the execution filesystem. A client that disconnects is not a lost
approval; the pending question remains discoverable through status/polling.

**R1-4g — ChatGPT/Codex plugin and delegation skill. Private pilot in use.**
The repository includes the local marketplace, plugin, `aboiteau-work` skill and
instructions to connect the remote MCP server separately. The operator has been
delegating real work from Codex, with CLI submission available when the chat
lacks the tool. The hosted daily-run receipt verified `status` and `read` from a
fresh Codex session. [Plugin setup](../integrations/codex/README.md) ·
[Hosted Codex readback](evidence/workspace-daily-run-codex-live-2026-11-23.md).

Remaining acceptance is one end-to-end handoff on a supported, connected host:
submit from the chat, follow progress, reconnect and answer a pending request
once, then retrieve the verified result. Use only task-scoped tools. External
distribution requires OAuth and per-account/workspace scopes for submission,
reading, answering and cancellation, enforced on each server request. The skill
uses only context and authority supplied by the host and caller.

**R1-4h — optional MCP Events for the conversation loop.** The MCP Events
integration supports subscribed ChatGPT Work/cloud chats and dots, not arbitrary
Instant chats; implement only with explicit subscription. Advertise and filter
`run.needs_input`, `run.review_ready` and `run.failed` by authorized run;
store subscription identity, signing secret reference, expiry and cursor outside
the agent execution and survive restart. Verify HTTPS callbacks (challenge,
destination/SSRF restrictions), sign deliveries with Standard Webhooks, dedupe
event IDs, handle retry/backoff, revoke on permission loss and prevent loops.
A payload is a short status+run reference, never hidden prompts, credentials or
unfiltered repository content. Polling/status and the user's own Aboiteau view
remain sufficient without events or an active subscribed chat.

**R2-10 — ChatGPT extension UI (after the tool flow works).** Optional
conversation-side panel for one run and sidebar list for owned workspaces:
progress, current question, spend/unknowns, review artifacts, resume/stop and
retention/discard. Make the same capabilities available from plain tools and
HTTP; no promise that every plugin extension surface is on every ChatGPT
client. Composer integration and cross-conversation message sending are
capabilities to qualify on supported hosts, not requirements of delegation.

**Acceptance fixture and sequence.**
1. Start a bounded bug-fix from an originating AI surface using explicitly
   selected context. Confirm task is admitted, local worktree count/bytes do
   not grow, the remote workspace is owned and the accepted reference survives
   source-client closure and controller restart.
2. While execution is blocked, produce a permission/question. A second
   authorized surface reads and answers it once; stale/foreign/racing answers
   fail safely. No subscription is needed to recover the question.
3. Read an attributable result with verified/unknown checks, diff or patch when
   applicable, cost status, residual risks and any PR URL. Explicitly authorized
   publication/revision reuses R2-9; cancelling preserves proper settlement.
4. Verify replay/conflicting retries, expired bounded turn receipts, restored
   workspace continuity, notification duplication/out-of-order delivery,
   account revocation, cross-tenant refusal and callback failures. Tests use
   deterministic providers first; one live supported ChatGPT client and real
   external auth are separate recorded acceptance checks. No G1/G1-C/G2 gate
   closes on a local mock or plugin installation alone.

**Priority.** Follow §5.3 for actionable dispatch and live replies. Use the
existing private pilot to qualify the structured R1-4f handoff over the public
API and MCP. Events (R1-4h) follow reliable reconnect and recovery through the
existing tools. Apply the shared turn and recovery acceptance in §5.7.5 to the
plain tools. R2-10 remains optional. Measure
handoff-to-accepted time, return-to-reviewable time, local disk avoided,
questions answered after reconnect and user intervention minutes alongside
the existing R0-3/G2 measures.

**External integration references (capability claims, not implementation
evidence):** [OpenAI plugin/MCP quickstart](https://developers.openai.com/plugins/build/app-quickstart),
[plugin extensions](https://developers.openai.com/plugins/build/extensions),
[MCP Events](https://developers.openai.com/plugins/build/mcp-events),
[plugin packaging](https://developers.openai.com/plugins/build/plugins).
These APIs and host availability must be checked again during implementation.

## 6. Gate definitions and exit criteria

### G0 — dependable task completion

- A Slack mention produces a real reply; the same turn works over HTTP/SSE.
- Slack acknowledges accepted events only after durable intake. A transient
  dispatch failure followed by restart or a duplicate delivery yields one
  admitted turn and a visible outcome.
- A completed Slack turn releases its hold after terminal usage proof and
  advances the FIFO. A long reply persists ordered Slack Markdown segments or
  one Work notice when it exceeds the delivery envelope. [E17](#slack-delivery-settlement).
- A frozen set of ≥10 representative coding tasks meets observable outcomes (files
  changed as requested, relevant checks pass, changes survive restart). Report
  successes/total, runtime/model versions, cold/warm conditions, latency, provider
  cost and every intervention. `READY` is connectivity only.
- Cold start, checkpoint, restore and recovery numbers exist in `bench/RESULTS.md`
  with raw commands and conditions.
- R0-15 proves files and S3 use the same registered Workspace, with readiness
  reported and no supported data lost after R2-only cold recovery.
- Accounting holds cannot self-block; reservations do not exceed the admission
  budget concurrently; actual turn cost is measured and the remaining exposure is
  documented.
- Approval notifications recover from connector failure and restart (R0-21).
  Timeout policy is explicit (R0-22); overdue observation, requested stop,
  observed stop and settlement are not interchangeable. A $0.10 estimate never
  implies a provider-spend ceiling (R0-3/I4).
- The explicit trusted-operator/trusted-repository limit remains until R1-7.

### G1 — safe execution boundary

- Two tenants run concurrently in separate containers; A cannot read B's state,
  events, settings, checkpoint, repo, account seed, questions, permissions,
  cancellation or recovery.
- No global Settings singleton in the request path; a spec change restarts only
  that sandbox.
- A sandbox cannot reach a host outside its allowlist; no provider or git token is
  readable inside it. Repository-controlled test/typecheck code must fail to
  recover synthetic credentials through files, child env, process inspection,
  clone args or internal APIs. Verify with OS/network enforcement, not strings.
- Strict resolution handles absent, unknown, invalid and unavailable identities
  explicitly; resolver outages never start legacy work or select global settings.
- Tenant scope holds through HTTP, SSE, permissions, questions, cancellation,
  recovery and checkpoints; revoked credentials cannot steer new or existing work.
- The OpenCode API self-approval residual is documented and excluded from claims
  about a secure approval boundary.

### G1-C — public caller contract

- A persistent turn reference identifies accepted/queued work, idempotent retries
  and terminal outcomes across DO restart. One active turn plus a bounded FIFO
  queue; submit supports `queue`, `steer` and `interrupt`; steer is refused when
  no turn is running; interrupt reports requested/observedStop/settled and keeps
  the follow-up.
- Public status reports execution state, cancellation progress, accounting state,
  runtime generation and last verified recovery point without raw DO state or
  secrets. `unknown` is a first-class state with a retained hold.
- A non-Slack CLI submits/follows up, answers a question, approves/rejects a
  permission, cancels, reconnects output and inspects recovery using only public
  HTTP/SSE.
- Shared conformance covers retries, queueing, expired replay, restart, ambiguous
  dispatch, cross-tenant requests and cancellation. No duplicated lifecycle or
  accounting engine.
- Work restores the conversation and pending key after a lost submit response
  and browser reload. An explicit retry within the server replay bounds
  resolves to the original turn (E18).
- Applied configuration identity is recorded per turn (credential-free), with
  `null` rather than a fabricated digest. R1-4a D1–D7 sign-off was recorded
  2026-12-09 (contract packet §6, §10); it locks the contract wording as amended
  there and does not by itself close this gate.

### G2 — own-account operation

- Five external teams install in their own accounts and complete a predeclared
  coding task without builder intervention; every attempt and help request is
  reported. Setup and ready-prerequisites → verified-task times are recorded
  against targets frozen before recruitment.
- Each team repeats useful work on a later day and completes the prescribed
  upgrade plus rollback/restore rehearsal without builder intervention, preserving
  history and accounting evidence.
- At least one independent developer integrates a non-Slack application using
  public contracts and examples, without server-source imports or a bespoke
  backend patch.
- At least one independent pilot completes R2-9's selected GitHub repo →
  workspace → tested branch → draft PR using only those public contracts, and
  receives a verified PR URL. Connector-specific access to server internals does
  not satisfy this requirement.
- An operator sees actual/reserved/unknown usage and named limits, inspects
  recovery and revokes access unaided. Security review is signed off with no
  critical findings.

### G3 — demand gate

Record the blocked workload, affected teams, existing-preset workaround, smallest
required change and expected measurable benefit. Try the smallest supported preset
before any catalogue, sizing or template editor. If demand is absent, keep the
defaults and improve the core service.

### Sandbox gates (SL-A…SL-E)

Use §4.4. They gate sandbox efficiency work only. Passing them does not close G0,
G1, G1-C or G2.

## 7. Verification and measurement

**Integration gate for any source change.**

The commands below remain required while the Cloudflare adapter is supported.
PORT adds standalone controller/storage/native-runtime tests and the selected
light profile's compatibility checks; a shared-core change runs both supported
hosts' checks. At PORT-12, replace CF-only build/config/Worker test commands with
their qualified standalone equivalents and retire only tests for removed host
capabilities. Preserve shared domain, archive, API, credential and fault tests.
The final CF-free release must install/build/test without CF tooling or accounts;
historical CF qualification receipts remain evidence, not active dependencies.

```sh
bun run typecheck
bun run check:config
bun run test                 # Bun unit + runtime tests
bun run test:workers         # Worker/DO tests (vitest)
bun run build:ui
bun run check:quality
bun run check:client-bundle
git diff --check
```

`bun run ci:local` owns the checked-in aggregate, including the offline provider
preflight. Run it on the combined candidate after focused development checks.
Ordinary lint's zero-error exit is insufficient: the identity ratchet can still
reject new debt or stale allowances, as E21 did on December 1. Documentation-only
reconciliation needs link/anchor and diff checks; it does not establish a new
application test or deployment result.

**Runtime/image change adds** `bash scripts/smoke-container.sh` on a native
amd64 runner. Record the image size, artifact digests, platform and any environment
limitation. A host-side observer timeout is not a product assertion; re-run on
native CI before claiming the revision.
For E22–E24, use the
[candidate image and composite workspace cases](testing.md#candidate-image-and-composite-workspace-regressions)
to verify startup, cold recovery and exact-commit checking on that artifact.

**Live/deployed evidence** is required for G0/G1/G1-C/G2 and for any claim about
Cloudflare Containers, R2, Slack or model behavior. Local mocks never substitute.

**Measurement protocol.** Keep one task/fault inventory and one results record.
Before a paid/live run, record: destination/resources, workload, case selection,
runtime/image/model versions, cold/warm conditions, success criteria, numeric
thresholds and spend budget. Report all attempts, failures and interventions;
unsuccessful attempts stay in the denominator. Unknown costs stay unknown, never
zero. Report operator time separately; a monetary value needs an explicit rate.
Small authored samples describe those tasks, not overall model accuracy or an SLA.

**Comparative protocol (R0-23/C0).** Use the same inventory and cost record for
the equivalent Linux/OpenCode baseline. Freeze artifact/model/tool/repo/resource
conditions, success criteria, repetitions and decision thresholds before runs;
report unsupported or non-equivalent cases explicitly. Separate source/API
availability, local mocks, native runtime results and deployed task outcomes.
Keep maintenance/reuse recommendations distinct from demonstrated cost, speed,
security or coding-quality advantages. No comparative claim closes a product
gate, and no comparative decision alone authorizes a runtime cutover.

<a id="delegated-work-measures"></a>
**Delegated work comparisons (R0-2/3/23, COMP-011).** Independent QA freezes
at least ten representative tasks across at least two repositories, independent
acceptance tests, matched revisions, resources and conditions, repetitions,
pairing and uncertainty reporting. Specify cleanup and cost attribution.
Require explicit spend approval and enforceable pre-call bounds before paid runs. An
admission estimate is insufficient.

For the collaboration study the unit is one whole objective, graded once
on the integrated revision. A successful tool call or child task contributes
no separate success. Keep the existing R0-23 matrix and diagnostic suite.
The proposed arms below supplement them. B–D require explicit selection
for the study. Use a common hidden grader in every arm, including when
the harness has no internal verification step.

| Arm | Treatment |
| --- | --- |
| A · Single | One capable agent using ordinary OpenCode. |
| B · Parallel | Independent workers on fixed isolated assignments with ordinary integration and no shared coordination evidence. |
| C · Agent-led | Within the user’s explicit delegation request and allocation, the agent chooses assignments and sequencing. Provide relevant messages and revision invalidation. |
| D · Prescribed | Hold authority, harness and model constant against C. Fix the task graph and prerequisites externally. |

Include isolated fixes, semantic changes without an import edge, multi-module
integration, ambiguous specifications and sequential work. Randomize order
and repeat clean and fault-injected pairs. Freeze sampling, tools, permissions,
failure schedule, aggregate spend and time before admission. Record substrate
differences as confounds. Within C compare context alone, then add messages,
invalidation and finally an independent operational check one at a time.
Never expose the held grader to the worker. Predeclare improvement and
non-inferiority thresholds by workload. Results cannot change the
[single-agent default](#single-agent-acceptance) or authorize a prompt to
delegate. Prefer the least restrictive qualifying mechanism and require
matched evidence and review before enforcing a graph in an opted-in study.

**Cost per independently accepted task** equals total attributable inference,
compute, storage and human review/intervention cost across all attempts
divided by independently accepted tasks. Include failures, retries and
rejected work. Report human time separately and monetize only at an agreed
rate. Unknown charges or missing rates leave the full cost unknown. With zero
acceptances the ratio is undefined. Report known totals, unknowns, counts,
acceptance rate, time to first accepted result and review effort alongside it.
Record provider spend in USD, billing uncertainty, total currency and conversion.
Include queue wait, repeated calls and task-level variation in the results.

For [objective continuity](#objective-continuity), divide total attributable
cost by the number of independently accepted objectives. Count each once.
Include light and native work, failed attempts, recovery and operator
effort across clients. Deduplicate shared receipts. Report acceptance,
time to first useful output, lost work, native occupancy, fairness and
unresolved outcomes alongside cost. Preserve the separate
[hybrid per-task comparison](#hybrid-qualification-review).

- **Product outcomes (WP-00, WP-08).** For each cohort report independently
  accepted Objectives per attempted Objective and incorrect acceptances per
  audited acceptance. Count every unauthorized effect, including during
  ordinary runs. Report duplicate-free recoveries per interruption and
  successful continuations per attempted harness switch. Count evidence
  bundles independently verified and customer exports successfully restored
  against all attempts at each. For opt-in reviews report outcomes sustained
  at the agreed observation point, missed reviews and inconclusive findings
  separately. Include counts, observation windows and missing data.
- **Unaided journey (WP-07, WP-12).** Rehearse locally, then observe
  independent operators only when G2 access and outreach are authorized.
  Separate clean host installation from first use on a configured deployment.
  Record prior experience. Measure actions, elapsed time and active time for
  each step to set up an account and provider, connect a supported harness and
  reach the first independently accepted Objective. Repeat for device or
  credential loss, upgrade and rollback. Exercise keyboard and narrow screens.
  Require no Slack, additional agent, secret in chat or shell troubleshooting.
  Log retries, abandonment and interventions. Keep assisted completions
  separate.
- **Matched comparison (WP-00, WP-08).** Freeze equivalent inputs, limits,
  faults and independent checks. Include a no-switch run and each
  [transition](#objective-portability) separately. Record time to first
  usable result, time from interruption to verified recovery, manual
  reconstruction steps and minutes, repeated effects, successful swaps
  per attempt and the independently audited outcomes above. Retain failures,
  denominators, unknowns, operator time and cost receipts for each run.
  Report missing proof as inconclusive. These measurements authorize no
  paid comparison or rollout.

- Compare native OpenCode with supervised execution, isolated work with
  relevant context then dependency checks, self-report with independent
  checks, warm with cold recovery, and existing with proposed cache or
  placement behavior. Compare scoped broker behavior against a trusted
  fixture. Evaluate other coordinators only on matched supported work.
  Keep the [frozen 108-assignment Ingress replay](https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/docs/checkout-invalidation-results.md)
  separate from authorized model trials. Two scripted conditions give 216
  assignments and no evidence of model effectiveness.
- Inject duplicate deliveries, key expiry, lost claims and acknowledgements,
  crashes around dispatch and settlement, missing or false inputs, cycles,
  conflicting edits, stale heads, corrupt archives and incompatible images.
  Test exhausted budgets, provider timeouts, unavailable recipients, prompt
  injection, revoked and cross-tenant operations and missing route evidence.
- Report every refusal, failure and inconclusive outcome. Count duplicate
  effects, unauthorized access, eligible data loss, false acceptance, missed
  stale inputs and uncovered dependencies. Record unnecessary regeneration
  and extra turns, bytes, time and cost per recovery. A serious safety failure
  blocks rollout. Synthetic success establishes only the named cases.
- The proposed ≥80% acceptance and under-five-minute first delegation targets
  are **unapproved**. Keep SL-A first-token timing distinct from health and
  install time. Freeze G2 installation and activation targets before recruitment.

**Why test the alternatives.** The [varied Ingress study](https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/docs/checkout-varied-results.md)
compared checkout grants. Correct missions were 3/9 under current rules,
1/9 with block grants and 2/9 with graph grants. Native turns were 36, 40
and 73. Provider-reported totals were USD 0.6233, 0.7223 and 0.9465,
excluding infrastructure and labour. Keep the [initial pilot](https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/docs/checkout-native-results.md)
separate. Neither compares orchestration strategies. In the scripted replay
above, invalidation plus regeneration reduced published wrong results from
14/108 to 0/108. Six current-rule regenerations produced identical bytes
and six graph refusals remained. The [Ingress recovery exercise](https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/docs/mission-recovery-results.md)
passed 42 checks across 11 container starts. Neither exercise establishes
live-model repair costs or Aboiteau's hosted reliability.

**Alerting floor.** `turn.failed`, `turn.timedout`, `checkpoint.failed`,
`snapshot.failed`, `capacity.rejected`, budget high-water, and paused settlement
must be visible. A paused hold needs an operator-actionable signal, not only a
status field.

## 8. Reconciliation record

<a id="document-index"></a>
### 8.1 Document roles after this revision

| Document | Role now | What was folded into this plan |
|---|---|---|
| [Live work register](../TODO.md) | Current assignments, evidence, stops and next actions | Priorities and gates stay in this plan. [Update rules](../AGENTS.md) govern contributions. |
| `docs/plans/execution-service-delivery.md` | **Historical delivery record**; evidence for R0-15/R0-16 and the measurement protocol | Delivery order, R1-4 slices, measurement/pilot protocol, gate-honesty rules |
| `docs/plans/sandbox-lighter-plan.md` | **Technical evidence** for shape, image, cold path and the Computer spike | SL decisions, targets, gates SL-A…SL-E, non-goals, cost model |
| `docs/plans/stow-workspace-integration.md` | **Storage evidence** for R0-15 | Native Workspace startup, split recovery, recovery inventory, cutover rule, artifact provenance |
| `docs/plans/r1-4a-caller-contract.md` | **Contract proposal awaiting sign-off** (design input) | Turn record, status, questions, cancellation, event framing, six decisions, acceptance matrix |
| `docs/plans/conversation-lifecycle-adoption.md` | **Implementation evidence** for the Lifecycle kernel | Job contracts, idle-close gate, sealing, backout constraints |
| [Settlement visibility](plans/settlement-visibility.md) | **Design and verification** for #148 | Completion and accounting projections, local regressions and [hosted verification](#hosted-148-verification) |
| [Harness feedback triage](plans/harness-feedback-triage.md) | **Design proposal** for R2-9.7c | Deterministic intake, triage, explicit approval and retained feedback receipt (§5.7.1) |
| [Ticket intake and backlog](plans/ticket-intake-and-backlog.md) | **Implementation evidence** for R2-9.7c | Signed `issues.opened` intake, scoped triage publisher and draft-PR path; the pasted CallCaster sweep prompt is an external example and `ISSUE_BOARD.md` belongs to that repository, not this one |
| [Agent permissions and transcripts](plans/agent-permissions-and-transcripts.md) | **Historical requirements and design input** | R1-4 owns neutral permissions and retained replies. Any wider transcript or unattended permit scope remains subject to product and credential decisions. |
| [Workspace agents and tenancy](plans/workspace-agents-and-tenancy.md) | **Identity design proposal** | R1-5/6/8/9 own strict isolation and tenant migration under G1. |
| `docs/design/r1-agent-boundary.md` | **Design input** for G1 | Credential/egress boundary, residuals, required probes |
| [CodeMode durability](design/codemode-durability.md), [hybrid source review](evidence/hybrid-execution-source-review-2026-12-01.md) and [storage comparison](evidence/hybrid-storage-comparison-2026-12-01.md) | **Historical interpreter proof, current source review and narrow local storage/boot probes** | PORT-4a/5b/7a own first-release hybrid execution, bounded recovery, independent Stow and lazy native jobs; R0-24 owns later interpreter resume. Library interfaces, the older remote-tool benchmark and in-memory workerd boot do not qualify the current hybrid. |
| `docs/design/conversation-lifecycle.md` | **Contract summary** for the kernel | Public limits, bounded dedupe, replay semantics |
| `docs/plans/operator-reconciliation.md`, `r0-held-turn-reconciliation.md`, `r0-reliability-iteration.md`, `r0-simplification-research.md`, `slack-usability.md`, `roadmap-evidence-2026-11-11.md` | **Historical evidence and permanent invariants** | Accounting/recovery invariants, Slack limits, dated receipts |
| `docs/plans/agentos-storage-research.md`, `wasm-runtime-options-research.md`, `wasm-sandbox-feasibility.md`, `stow-local-branch-impact.md` | **Dated research reference** | No independent schedule. Applicable non-VM harness and Stow questions now feed PORT-4a/5b hybrid qualification; broad Computer/backend expansion retains its separate gates. |
| `docs/production-audit.md` | **Audit evidence** | Findings 29–33 status, audit 32 open item |
| `docs/evidence/code-assessment-2026-11-14.md` | **Local assessment evidence** | E7 permission-delivery failure, E8 observation-only timeout, E9 admission-budget exposure; 768 existing test passes and three diagnostic observations; no native/live gate closure |
| [November 23 assessment](evidence/code-assessment-2026-11-23.md) and [November 24 assessment](evidence/code-assessment-2026-11-24.md) | **Revision-specific local evidence** | E13–E16 and E17–E18, Work repository handoff and buyer comparison. The gate ledger continues to track native, hosted, task and pilot qualification. |
| [December 1 assessment and reconciliation](evidence/code-assessment-2026-12-01.md) | **Working-tree local evidence and plan validation** | E19 cross-tool `.env` guardrail, E20 browser decision parity, E21 quality-gate blocker; 820 + 16 + 695 local test passes. Existing timeout/budget policy, hosted receipts, PORT and holds remain intact. §5.3 owns the adjusted queue. |
| `docs/evidence/cloudflare-harness-comparison-2026-11-14.md` | **Comparative primary-source evidence** | E10–E12; upstream durable harness overlap, external credential placement, Exo peer and E2B/Daytona substrate boundaries; R0-23/C0 measurement/reuse decision; no benchmark or superiority result |
| `docs/evidence/r0-23-harness-edge-comparison-2026-11-15.md`, `r0-23-sdk-harness-peers-2026-11-15.md`, `r0-23-durable-harness-peers-2026-11-15.md` | **Broader harness primary-source comparison** | Exo, Cloudflare, OpenHands, LangGraph/Deep Agents, Open SWE, Claude and Codex overlap; integrated operating experience remains a hypothesis, with operator/recovery/cost proof criteria; no peer runtime qualification |
| `docs/evidence/cloudflare-replacement-primitives-2026-11-15.md`, `cloudflare-replacement-host-research-2026-11-15.md`, `rivet-agentos-replacement-fit-2026-11-15.md`, `cloudflare-replacement-plan-review-2026-11-15.md` | **PORT design evidence and plan validation** | Current Stow/Vault/control reuse, replacement-host requirements, lightweight-runtime limits and corrected migration/API/transaction handoffs; §5.6 alone owns status/order; no implementation or runtime qualification |
| `bench/comparison/README.md`, frozen protocol manifests, `docs/evidence/r0-23-smoke-2026-11-15.md`, raw live receipts and source archives | **Shared diagnostic inventory, code and live evidence** | R0-2/R0-3/R0-23 protocol, native tool/lifecycle qualification, retained failures/repairs and v11 4/4 model smoke; matched equivalence, full matrix, billing/infra/operator measurement and G0/C0 closure remain open |
| `docs/testing.md` | **Verification reference** | Layer separation and required regressions |
| `docs/runbook.md` | **Operational reference** | Deploy, recovery, rollback, onboarding procedure |
| `docs/secret-requests.md` | **Credential intake** | Slack workspace access with same-turn continuation, plus standalone tunnel intake and redacted command use |

### 8.2 Conflicts resolved

1. **Several documents claimed to be "canonical."** Only this file is. The
   sandbox, storage and delivery documents are evidence; their open work is in §5.
2. **Lifecycle queue and agent automations.** I5 defines durable wake intents
   and one active turn per conversation. R2-9.7 uses that path to admit
   owner-configured scheduled and event-driven work (§5.7.1).
3. **Idle close 30 s vs 5/10 minutes.** Production default is 300 s (SL-1.3);
   the runbook now matches. R3-6 is per-tenant configurability, not the default.
4. **Stow build pin and deployment.** The [Dockerfile](../Dockerfile) now pins
   Stow 0.4.4. Retain the historical 0.4.3 binary and two-runner restore
   evidence separately from the [0.4.4 offline recovery](evidence/hybrid-owner-rollback-464.json). R0-15 still needs current-image rollout and
   custom-shape evidence. [Stow pin PR](https://github.com/chester-hill-solutions/cf-opencode/pull/135).
5. **C2 evidence on `standard-1` vs the custom shape.** The cold-recovery proof
   must be repeated on the current shape before production cutover.
6. **R1-4d extraction before/after the lifecycle refactor.** The lifecycle work
   already extracted most seams; R1-4d is re-scoped to close or handle a
   demonstrated seam, not repeat the refactor.
7. **Permanent receipt vs bounded status.** The public turn record is bounded
   status (I7), not an exactly-once or permanent-receipt promise.
8. **Permission rules as a security boundary.** They are UX guardrails (I8).
   R0-19/R1-7a/R1-7 own the real proof and fix.
9. **Live reply snapshots.** HTTP and Slack parity covers turns, questions,
   permissions, cancellation, replay and accounting. The planned Work stream
   uses the existing reply-snapshot contract. See §5.7.4 for restart acceptance.
10. **R0-16 "implemented" vs deployed.** Implemented and locally verified; the
    production rollout is still open in W1.
11. **Sandbox gate names A–E.** Renamed SL-A…SL-E to avoid colliding with G0–G3.
12. **Image/node_modules numbers.** Current measured image: 514 MB arm64 / 469 MB
    amd64; node_modules 416 → 214 MB in the shipped prune. The older 235 MB
    exploratory measurement remains historical, not current state.
13. **Tenancy "partially implemented" vs usable.** Code exists; D1 is not bound
    and Settings/vault/budget are global. R1-5 must provision or remove it.
14. **Custom orchestration versus upstream capability.** The baseline includes
    OpenCodeHarness plus Linux tools, not just a minimal Agent or DO-only file
    example. Existing FIFO/steer/interrupt and notification repairs establish
    parity; their completed status is preserved. R0-23 measures operator and
    recovery outcomes before expanding or replacing the supported stack,
    except the user-directed PORT track and its separate qualification gate.
15. **File/history restoration versus memory resume.** Compare the promised
    recovery boundary explicitly. Aboiteau's archives, container snapshots and
    E2B/Daytona memory-preserving modes are not interchangeable guarantees.
16. **Market research and product acceptance.** The November assessments record
    practices to consider. §5.7.5 owns the product work and evaluates completed
    tasks in the team's existing tools. R0-23/C0 concerns internal runtime reuse.
17. **December 1 assessment versus recorded policy/evidence.** E19 extends E1,
    E20 extends R1-4b/c and #142. E21 blocked the December 1 candidate
    and passed the combined local gate on December 2. E8/E9 remain deliberate observe-and-alert/admission-only policies;
    hard stop or hard provider caps require a new decision. Prior native and
    hosted passes retain their artifact scope even when a later local review
    does not rerun them. The current dependency image still needs native smoke.
18. **Historical proposals versus immediate implementation.** The old missing
    non-Slack permissions/output observations do not describe today's R1-4
    contract. Reuse advertised question choices, existing grants and retained
    replies; broader presets/transcripts remain design input to scoped authority
    and owned traces. The tenancy proposal's default legacy backfill is subject
    to the canonical hard-cut rule and a named retained-data requirement.
19. **December 2 independent assessment.** A fresh code-first pass at `b843e4a`
    ran `bun test tests` (932 pass), the OpenCode runtime (37), `test:workers`
    (767), typecheck, config drift, ordinary lint (0 errors, 955 warnings), every
    quality ratchet and the UI build; it did not run the two qualification suites,
    native image smoke, the client-bundle scan or any hosted workflow. The counts
    differ from §4.1's aggregate (952 + 18 + 767) because direct `bun test tests`
    omits the qualification suites and runtime counts drift by revision; they are
    regression evidence, not quality evidence. E21 stays closed locally: the 955
    warnings are ratcheted baseline debt, not a gate failure. E19/E20 remain the
    only open policy/UI findings. The telemetry check's 817 new/49 stale advisory
    identities are baseline maintenance for PORT-9's owned traces, not a gate.
    `wrangler` remains only where the runbook documents that `cf migrate` cannot
    move containers. The `cf-opencode`/Aboiteau naming gap is R1-10/R1-11,
    deployment friction is G2, and market position is R0-23/C0; none is a new
    item. Contributor concentration and the Worker suite's form-body and
    connection-lost console noise are delivery hygiene, not scheduled product
    work. `docs/testing.md` now points here instead of repeating a stale gate
    status.

<a id="integrated-review-map"></a>
### 8.3 Integrated competitive and engineering review · 12 December 2026

[§5.3](#delegated-work-review) owns sequencing. WP and COMP numbers below
trace the proposal to existing owners. COMP-001 records this reconciliation.
The remaining review questions do not start a sprint. The Engineering Manager
owns shared contracts, integration, independent review and release advice.
Product owns fit, limits, capacity and demand. Any change to a locked decision
requires separate review.

**One execution contract.** Aboiteau owns admission, turns, FIFO, decisions,
dispatch, usage, settlement, recovery and public handles. Objective claims
reference existing turns. Preserve original key and digest, distinguish logical
work, dispatch attempt, immutable configuration fingerprint and lease. Record
uncertainty before dispatch and reconcile external outcomes before retry.
Retain existing reservations, including separate broker call holds where
applicable. Release only with settlement proof. OpenCode remains the harness,
Stow the sole workspace authority and Vault the credential store.

**Authority.** Resolve workspace membership, subject, acting agent and delegation
on the server. Apply the operator floor, tenant, agent, repository and task
constraints in order. Each can only narrow authority. Record allow, deny or
approval required with policy revision, reason and route evidence. A decision
is separate from a grant. Recheck operation, audience, resource, budget, parent,
expiry and revocation on use. Neither messages, skills, models, restored history
nor a channel identity can authorize an effect. Require eligible execution host,
inference endpoint and network path before scoring. Stale required evidence
blocks placement. Observation alone cannot enforce a route.

**Candidate contract for user-requested collaboration.** Reuse the [branch connector](../integrations/harness/README.md)
and its five operations. Extend [startupBrief](../runtime/opencode/startup/brief.ts)
with bounded assignment, revisions, blockers, current grants, recovery,
remaining allocation, slot and cost facts. Label unknown and stale facts.
Keep supervisor and operator tokens out of workers. Prefer scoped Code Mode
compositions for status, inspection, handoff, evidence, review, waiting
and escalation. Keep mutation identities and receipts at the trusted
boundary. Limit delegation depth, fan-out, retries and turns.

Reuse the [mailbox](../src/objective-mailbox.ts) and [evidence kernel](../src/objective-evidence.ts)
for a durable objective record of members, intentions, handoffs, immutable
artifacts and their exact input revisions. Deliver only relevant notifications.
Use Ingress as the reference for context and revision semantics. Aboiteau
retains admission, execution and accounting. Do not add a shared writable tree, team transcript or
second execution queue. Recovery of a workspace does not imply process restoration.

The brief proposes P0 for WP-00–04, WP-07 and WP-08, P1 for WP-05–06
and WP-09–11 (WP-10 conditional), and P2 for WP-12. These labels carry
no sequencing authority. Follow [the current sequence](#delegated-work-review).

| Review reference | Existing owner and scope | Disposition and acceptance |
| --- | --- | --- |
| WP-00 · COMP-001, COMP-002, COMP-003, COMP-011 | Engineering Manager, Runtime and independent QA · W0, R0-1/2/3/15/23, G0/G1/G1-C | Refresh the [source and serving inventory](#delegated-work-review), retain E25–E27 regressions, prepare [Q1–Q4 receipts](#qualification-baselines) and freeze the [measurement protocol](#delegated-work-measures). Keep exact-artifact release qualification separate. |
| WP-01 · COMP-005, COMP-012 | Control Plane and Product/UX · R1-4a/f, R2-9.7 | Reuse the existing work order and version the objective, assignment, criteria and authority. Compare manual, scheduled, webhook, branch and delegated requests for equivalent scope, goal, trigger, completion criteria, recovery and applied settings. Preserve the signed-off caller contract and simple task path. |
| WP-02 · COMP-008 | Control Plane and Ingress · R1-4b/e/f, R1-5/6/8 | Keep the first handoff direct and scoped. Extend the existing mailbox with typed intentions and references only after the single-recipient check. Persist delivery ID before wake. Limit size, expiry, depth, queue, rate, fan-out and cumulative spend. Refuse cross-scope or revoked senders. An alias grants no access. |
| WP-03 and WP-03B · COMP-006, COMP-008, COMP-012, COMP-014 | Control Plane, Product, Ingress and Assurance · R1-4, R2-9 | Extend existing objective claims and recovery with scoped membership. Separate authorized prerequisites from publication dependencies. Inferred edges stay advisory. Exercise causal invalidation and revalidation in the [three-task case](#delegated-work-exercise). The four-task stress case and 32-task, four-worker, depth-two defaults remain proposals. Existing grants permit at most eight pinned slots on qualified deployments. |
| WP-04 · COMP-004, COMP-007, COMP-014 | Security, Control Plane and BranchWeave reviewer · R1-7a/7, R1-5/6/8/9 | Map BranchWeave attenuation and placement cases to existing controls. Qualify the fixed-model broker and settlement crash windows on the exact native and hosted artifacts first. Consider a second operation only for exact reviewed publication. Keep credentials outside repository execution on qualified paths. Reject generic authenticated forwarding. |
| WP-05 · COMP-013 | Product, Security and Ecosystem · R2-9.7/9.8 | After WP-01/04, consider a restrictive manifest and reviewed skills. Pin portable role profiles and digests, discover actual tools, show a side-effect-free preview and reject weakened checks. Skills confer no authority. Neither filename nor new trigger is approved. |
| WP-06 | Runtime and Assurance · R0-15, PORT, R2-9 | Defer forks until demand, WP-08 and supported recovery. Only settled, verified workspace and session pairs, new workspace and budget identities, fresh authority and no inherited grants, credentials or live handles. |
| WP-07 · COMP-010 | Product, Ecosystem and Runtime · R2-2/3/4, PORT-G, G2 | Build guided own-account setup on the existing diagnostics and connector doctor. Measure the unaided path through installation and upgrade. Separate passive checks from resource creation. Qualify interrupted setup, first task, recovery, rollback, cleanup and independent operation on each supported host. |
| WP-08 · COMP-009 | Assurance and independent QA · R2-9.2, R0-15, G0/G1-C | Bind the existing checker and portable redacted receipt to the exact integrated revision. Separate historical and current evidence. Include parentage, configuration, authority, coverage, costs and publication evidence. Verify freshness and authenticity separately on another host. Reject a changed tree, checker or cache. Retain failed newer checks. |
| WP-09 · COMP-007 | Runtime, Stow and Security · PORT-4a/5b/7a, PORT-G | Test [bounded Code Mode](design/codemode-durability.md) waits with deduplicated wakes and resume reconciliation. Require quiescence and durable proof before releasing compute. Preserve one session, one Stow writer, lazy native execution, effect receipts and Cloudflare support. Broader placement needs evidence. Never migrate a live generation or fall back across a denial. |
| WP-10 | Runtime, Stow and Assurance · R2-9.2, R0-3/23 | Measure setup cost, duplication and verified reuse first. After WP-08 consider scoped immutable caches keyed by trust, runtime, platform, lockfile, policy and digest. Test corruption, pin retention and isolation. No cross-tenant sharing. |
| WP-11 | Ecosystem, Product and Assurance · R2-9.7b/9.8 | After WP-01/04/08 and demand, deduplicate authorized review events against the current head. Cap revisions and cost, preserve human approval and expose stop controls. Deduplicate [attributable, sanitized feedback](runbooks/harness-feedback.md) for human triage. No autonomous harness changes. No automatic publication. |
| WP-12 | Ecosystem · R1-4e/f/g, R2-10, G1-C | Qualify existing Codex, OpenCode and MCP clients first. Keep Claude integration experimental. Consider one requested public-API adapter after conformance, license and maintenance review. Prefer upstream contracts. Keep additional platforms demand-gated. |

**Component decisions still open (COMP-006, COMP-007, COMP-014).**
Review with source maintainers before adopting dependencies.

- [Ingress invalidation at 301aaa5](https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/src/product/invalidation.mjs)
  computes stale inputs from versioned evidence. Compare a small package with
  an adapter or verified port using shared fixtures. Consume only supported
  [storage facts](https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/docs/realtime-repository-boundary.md).
  Preserve [context gaps](https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/docs/harness-context.md).
  Prior replay results warrant testing versioned inputs. They do not establish
  a benefit from shared writes or graph-based checkout locks.
- Map [BranchWeave simulator scenarios 1–10 at ca0fb8a](https://github.com/chester-hill-solutions/branchweave/blob/ca0fb8a6669b0fb105526ba12bdbefe1509db34c/docs/mvp-acceptance-criteria.md)
  to deterministic cases with frozen policy, inventory, evidence and time.
  Validate [adapter behavior](https://github.com/chester-hill-solutions/branchweave/blob/ca0fb8a6669b0fb105526ba12bdbefe1509db34c/docs/adapter-contracts.md)
  against existing enforcement. No service, language migration, network
  integration or new dependency is approved.

## 9. Deliberately not building

- Our own agent loop or model as part of PORT. OpenCode remains the harness;
  TRAIN plans optional trace contribution, not an authorized training run or
  harness replacement.
- Our own VM kernel or general-purpose scheduler. Durable supervisory wakes and
  the scoped agent runs in §5.7.1 cover the scheduling requirements.
- An unbounded execution rewrite, stow POSIX shim or full WASI/POSIX layer. PORT
  explicitly authorizes planning owned supervision and runtime adapters under
  §5.6; the separate Computer/workerd experiment retains SL-C/SL-D gates.
- Snapshot-first recovery or a second writable workspace.
- Per-tenant arbitrary Dockerfiles or broad image catalogues before G3.
- A general job/process manager, connector framework or large SDK before the
  public contract and reference client demonstrate the need.
- Billing, marketplace, managed hosting, previews or a Git review UI before their
  demand gates.
- Chromium inside the harness image, personal browser profiles, or human takeover
  as part of R2-11. The standard standalone distribution includes the pinned
  CrabScape component separately; each conversation opts in to an isolated
  browser. Headed mode is opt-in and remains a virtual display. R2-12 is not
  changed by this plan. The TCP bridge is not a file transfer: downloads and
  uploads require shared storage.
- A multi-tenant or credential-isolation claim before R1-5/6/7/9 pass.

## 10. Decisions locked by this revision

1. **One canonical plan**: this document; all others become evidence/design/research.
2. **W0 correctness first**: R0-17/R0-18/R0-21 repairs and the R0-20 delivery
   implementation retain their recorded local/native qualification; deployed
   checks and steering-consumption proof remain owed. R0-19 records the isolation
   gap as evidence, not a fix. R0-22 keeps the confirmed observe-and-alert/manual
   stop policy; observability is not cancellation.
3. **G1 order**: R1-7a before R1-7; R1-5/6/8 before R1-9; R1-3 before R1-4a.
4. **Caller contract (signed off 2026-12-09).** All seven R1-4a decisions are
   locked as amended in the [decision packet](plans/r1-4a-caller-contract.md#6-decisions-to-lock):
   D3/D4/D6 wording amended to match implementation, D5 accepted as a pre-alpha
   exception until R1-5/6/G1, D1/D7 carry recorded nuances. Sign-off ratifies the
   contract wording only; G1-C remains OPEN until its §6 exit criteria are met.
   The caller receives bounded status and snapshot output.
5. **Storage**: one supported native path; re-qualify on the current pin and shape;
   name retained/reset data at cutover.
6. **Sandbox**: keep the current container path and 300 s warmth until SL-A
   evidence or qualified PORT cutover; Computer spike stays bounded and optional.
7. **Truthfulness**: no gate closes on plans, builds, mocks or pattern strings.
8. **Comparative investment**: R0-23/C0 precedes optional backend and broad
   W5/R3 expansion; reuse R0-2/R0-3 evidence. Accounting/operator policy is the
   candidate distinction; generic durable harness features are parity. Retain
   the current production path until a separately reviewed cutover is justified.
   User-directed PORT is the explicit exception to the C0 prerequisite, not a
   comparative win or a product-gate closure.
9. **Core dependencies.** Retain OpenCode for coding, Stow for workspace
   authority, and Vault for credential storage. Aboiteau owns supervision,
   scheduling, accounting and recovery. Keep execution infrastructure
   replaceable and qualify lightweight startup end to end.
10. **Owned traces**: local capture, correlation, inspection, retention and portable
    export are required. Optional OTLP/collector integrations never own the only
    copy; trace coverage/loss is explicit and accounting stays authoritative.
11. **Training permission**: optional, default off and separate from local capture,
    support and evaluation. Only authorized, specifically contributed data enters
    a provenance/permission-checked dataset; withdrawal and trained-model limits
    must be explicit. Owned-trace/PORT qualification never authorizes a training run.

12. **Useful coding outcome**: R2-9 owns the repo/task/check/review/revision path.
    Extend existing work with readiness, exact-change evidence, local patch
    handoff and requested revisions. Measure accepted work and human effort;
    portable hosting and training data do not substitute for task completion.
13. **Actions in existing tools.** Slack carries routine decisions and outcomes.
    GitHub carries the diff and review evidence. Connected clients use the same
    turn and permission contract. Work supports direct use and recovery.
    [Delivery slices](#actions-in-team-tools).
14. **Hybrid first (2026-12-01).** Ship qualified OpenCode/CodeMode execution and
    Stow workspace access outside the disposable task VM, with lazy native jobs
    for required capabilities. Reuse upstream harness/provider/environment
    seams and one authority/usage path. PORT-4a/5b/7a own the first release;
    a native-only port does not complete it. The full-machine capability and
    independently durable storage remain part of the supported product. Bounded
    recovery with durable receipts comes first; arbitrary interpreter resume
    follows under R0-24. Storage selection follows the embedded/native comparison.
    One working tree has one writer; parallel worktrees are a later extension.
15. **Agent-browser storage boundary (2026-12-02).** Stow remains the durable
    workspace authority and is not mounted into the browser. The browser uses a
    local ephemeral support directory for its socket, profile and file paths;
    only artifacts the harness deliberately copies into `/workspace` reach Stow.
    Downloads and uploads require that shared local directory; TCP carries
    inline screenshots only. A Stow POSIX/FUSE shim stays out of scope (§9), and
    any browser-side uploader is a separate decision.

## 11. Change log

- **2026-12-28 (portable work)** — [joined delivery and recovery](#portable-work-delivery)
  connects P0 to the existing PORT sequence. Retain Stow 0.4.4 until a stable
  Blood release passes compatibility checks. No gate or cutover change.

- **2026-12-16 (G1/G1-C deployed extended qualification)** — collected serialized disposable staging receipts into [deployed evidence summary](evidence/g1-deployed-2026-12-16.md) and receipts under `docs/evidence/g1-deployed-2026-12-16/`: R1-9 extended 7/7 (run `g1q-1216r19x`), R1-8 extended 10/10 (`g1q-1216r18xd`), R1-3 lifecycle mutations 8/8 (`g1q-1216r13w`), G1-C synthetic-provider parity 5/5 (`g1q-1216g1c4`), and R1-7 production-image egress 7/8 (`g1q-1216r17r`, self-approval residual intentionally non-passing). All five receipts validated (`validateReceipt` clean), redaction-scanned clean, cleanup confirmed, and staging Worker/container/D1/R2 independently verified absent. **G1 stays OPEN** for the real self-approval residual, explicit fault-injection/resolver-outage residuals, trusted-placement residual and broader/e2e qualifications; **G1-C stays OPEN** for Work/browser E20/E26 and Slack E27 manual phases, reset/unreadable residuals and public-API e2e. #643 browser check request and #645 agent GitHub code/publish credential are merged with their documented browser/GitHub external residuals. No gate closed.

- **2026-12-15 (G1 deployed core qualification)** — ran disposable staging
  qualification on merged main `356b344` (run `g1q-1215aq`, strict tenancy,
  profile `custom-1cpu-2gib`, pinned images, migrations through `0006`):
  **R1-9 core 27/27, R1-8 quota 8/8, R1-3 lifecycle 6/6 passed**; G1-C parity
  2/5 passed with three failures kept in the receipt (no synthetic provider
  fixture). Cleanup confirmed all disposable resources absent and was patched
  into every receipt. G1/G1-C remain **OPEN** for extended probes, lifecycle
  mutations, production-image egress probes and synthetic-provider parity;
  recorded in [the deployed evidence summary](evidence/g1-deployed-core-2026-12-15.md).
  No gate was closed.

- **2026-12-15 (tracker reconciliation)** — recorded R1-6/R1-4e authentication
  status, added E28/E29 for the missing agent-scoped GitHub code/publish
  credential (#629) and browser check request (#630), and clarified that the
  Settings GitHub connection is metadata-only. Updated component-audit and
  live-register status without changing release gates.

- **2026-12-13** — link the [live work register](../TODO.md) and reconcile
  local stop evidence through #432. All release gates remain unchanged.

- **2026-12-12 (product direction)** — define [accountable delegation](#accountable-delegation),
  the [delivery order](#product-work-order) and privacy and outcome tests.
  Preserve the current gates and optional one-time review.

- **2026-12-12 (accountability)** — added an independent reconstruction
  test and an optional [post-delivery review](#objective-outcome-review)
  to the backlog. Delivery order and release gates stand.

- **2026-12-12 (ownership and portability)** — separate [harness, provider
  and exit tests](#objective-portability) and measure the unaided path and
  cost of recovery. No change to release status or collaboration defaults.

- **2026-12-12 (priority update)** — [sequence delivery](#product-work-order)
  around one durable Objective, independent acceptance and evidence for
  G0, G1 and G1-C. Defer coordination and institutional expansion. Keep
  light-first routing conditional on the existing comparison and release gates.

- **2026-12-12 (goal document)** — added [cross-client acceptance](#objective-continuity)
  and whole-objective cost reporting to the existing review. The sequence,
  single-agent default, release gates and approvals remain unchanged.

- **2026-12-12 (hybrid follow-up and user direction)** — defined the
  [complete one-agent path](#single-agent-acceptance) and made coordination
  strictly user-initiated. Mapped the [hybrid proposal](#hybrid-qualification-review)
  to existing owners, experiments and gates. No rollout or spend approved.

- **2026-12-12 (Chief of Staff brief)** — reconciled [the #344 mapping](#integrated-review-map)
  with the #377 baseline and #380, the single-agent hypothesis, four proposed
  qualification packets and [matched comparisons](#delegated-work-measures).
  No gate, locked decision, approval or release status changed.

- **2026-12-12 (integrated review)** — mapped proposed collaboration,
  authority, setup and verification work to [existing owners](#integrated-review-map).
  Retained the current order, locked decisions and open gates. This change
  authorizes planning only.

- **2026-12-09 (R1-4a sign-off)** — recorded user sign-off on decisions D1–D7 as
  amended/noted in §10 and the [decision packet](plans/r1-4a-caller-contract.md#6-decisions-to-lock),
  based on the EM read-only implementation map (board blob `db2-r1-4a-map-dec9`).
  G1-C remains OPEN pending its §6 exit criteria.

- **2026-12-03 (Slack workspace access)** — made Slack-initiated access and
  same-turn continuation the first pre-alpha workflow, starting with campaign
  check-ins and following with signed-in exports.
  [Slack workspace access](#slack-workspace-access).

- **2026-12-03 (pre-alpha priorities)** — switched routine work to current-branch
  verification, prioritized the local repository handoff, and deferred release
  freezes and staged rollout rehearsals until they are needed for rollout or
  retained-state migration.

- **2026-12-03 (native amd64 qualification)** — the private runner passed the
  default image size gate, full container smoke, and composite restore and
  exact-commit check for `d47364ef`. The checker used Docker API 1.51. Staged
  Worker/image verification and rollback remain open.
  [Receipt](evidence/code-assessment-2026-12-03.md#native-amd64-qualification-result).

- **2026-12-03 (release repairs)** — fixed E22–E24 locally and ran a synthetic
  checkpoint-to-check round trip on native arm64.
  [Verification](evidence/code-assessment-2026-12-03.md#remediation-verification).

- **2026-12-03 (assessment reconciliation)** — recorded the December 3
  working-tree checks and assigned E22–E24 to existing image, storage and
  repository work. Added acceptance for packaged startup, visible cold-restore
  failure and the exact restored commit reaching the check runner.
  [Assessment receipt](evidence/code-assessment-2026-12-03.md).

- **2026-12-02 (browser handover research)** — added
  [browser handover research](evidence/browser-handover-research-2026-12-02.md)
  and reconciled §5.7.7: two x11vnc Unix sockets in a browser-private volume
  (not the shared support dir, which the UID-1001 agent can reach), host/product
  relay for standalone, DO forwards the WebSocket upgrade, durable lease with
  epoch fencing, reconnectable tickets, two-minute disconnect grace. No
  implementation, image or deployment change.

- **2026-12-02 (browser handover plan)** — added R2-12 and §5.7.7 as planning
  only: RFB (not CDP), standalone host first, headed/Xvfb implied, separate
  `browser:view`/`browser:control` tickets, auto-resume with hold and timeout,
  and an upstream `--vnc` prerequisite in `crab-browser`. No implementation,
  image, gate or deployment change; G1 gains an interactive-input review item.

- **2026-12-02 (browser host readiness and teardown)** — `browser-host up` now
  waits for discovery and cleans up a failed start; `down` is idempotent; the
  host CLI passes locale, timezone, user agent, proxy and exact sensitive
  origins. Added the standalone browser runbook. Recorded that direct SIGTERM of
  a macOS development binary can leave a Chrome network helper; the supported
  host path removes the browser container, which is the hard cleanup boundary.
  Local headless receipt otherwise matched the upstream contract (discovery,
  28/70 tools, inline screenshot, download). No deployment.

- **2026-12-02 (agent-browser local slice)** — added a shared attachment
  validator and discovery wait, a default-off `/start` supervisor and `/status`
  report, a standalone host provisioning spec/CLI, a pinned `crab-mcp` build
  script with optional image install, and image-workflow wiring. The plugin now
  reuses the same validation. No end-to-end browser qualification, installer
  integration or Cloudflare transport yet.

- **2026-12-02 (agent-browser storage boundary)** — recorded that Stow is the
  workspace authority, not the browser filesystem: the support directory,
  socket and Chromium profile stay on a local ephemeral volume, and only
  deliberate artifacts enter `/workspace` and Stow. Downloads and uploads
  require shared local storage; TCP remains screenshots-only. No implementation
  or runtime change.

- **2026-12-02 (CrabScape attachment contract)** — reconciled R2-11 with the
  upstream `rust/crab-headless/INTEGRATION.md` (`480efa31`): image digest pin,
  source-built `crab-mcp` `0.1.0`, same-numeric-uid shared directory, authenticated
  TCP for hosts without one (Cloudflare needs an outbound tunnel or sidecar),
  probe/exit-`70` readiness, inline screenshots with shared-directory
  downloads/uploads, the 28-tool name gate and clean SIGTERM. Narrowed the
  remaining Aboiteau work to baking the bridge, per-conversation provisioning
  and end-to-end qualification. No runtime or deployment change.

- **2026-12-02 (agent browser)** — added R2-11: one optional CrabScape browser
  per conversation, headless by default and headed on Xvfb when a site needs it.
  Reused the existing `crab-browser` plugin, environment contract and
  `crab-headless` agent surface; recorded that provisioning, conversation
  lifetime, artifact return and end-to-end headed/headless qualification remain
  open. No image, runtime, plugin, deployment or gate changed.

- **2026-12-01 (hybrid decisions and local storage comparison)** — recorded the
  user's bounded-recovery-first choice, deferred interpreter resume from the
  first-release dependency chain, and selected one writer per task working tree
  as the initial development flow. Kept storage selection evidence-driven.
  Native and Node-Wasm each passed eight common object checks, native bytes
  survived orderly restart, workerd boot/binary passed, and twelve focused Stow
  tests passed. Retained scripts and receipts. Persistent embedded storage,
  process-loss recovery, aligned harness integration and all release gates remain
  open; no deployment or production behavior changed.

- **2026-12-01 (hybrid-first execution direction)** — made off-VM OpenCode and
  CodeMode plus independent Stow lifetime required delivery work, with native
  execution as a durable job capability. Refined PORT-4a/5b/7a and R0-24,
  replaced the separate chat-loop proposal, added workspace fencing and lazy
  escalation/return acceptance, and corrected current-versus-historical package
  evidence. Retained the PORT host cutover, one-writer policy, existing holds
  and security/task gates. Source research and planning only; no runtime or
  deployment qualification was performed.

- **2026-12-01 (assessment reconciliation and next steps)** — recorded the
  current working-tree test/build passes and failing lint identity gate; added
  E19–E21 under existing owners; replaced §5.3 with ordered work packets,
  dependencies, verification and conditional/parallel tracks. Preserved
  observe-and-alert/admission-only policy, earlier artifact-scoped native and
  hosted results, the publication/feedback holds, PORT and all open gates.
  Updated the required verification list and historical-plan pointers. No
  product implementation, live qualification or operational hold changed.

- **2026-11-25 (existing team tools)** — added R2-9.8 for Slack publication and
  recovery, GitHub review evidence, shared turn controls and attributable
  actions. Extended R2-9.7 with owner and delivery controls. Product acceptance
  follows the team's workflow in Slack and GitHub. Hosted publishing remains
  on hold.

- **2026-11-24 (master plan reconciliation)** — refreshed the active queue,
  entered E17 and E18 under the existing delivery and caller contracts,
  extended R2-9 to Work, and updated local versus hosted status for dispatch
  and reply streaming. Added the November 24 assessment receipt and scoped
  the comparison to buyer workflows.

- **2026-11-24 (hosted automation and dispatch reconciliation)** — recorded
  signed PR webhook preflight, the remaining review credentials and live
  acceptance, first-delivery feedback completion and replay, and the order of
  the Work dispatch fixes from issues #148–#151.

- **2026-11-23 (checkout reconciliation)** — recorded isolated CLI file/model
  qualification and private Codex use, linked local CivicSignal queue and source
  recovery, and clarified the remaining Slack handoff and live Work checks.

- **2026-11-23 (live updates in Work)** — sequenced streamed replies before
  live change summaries and added disconnect and controller-restart acceptance
  for both in §5.7.4.

- **2026-11-23 (code assessment)** — recorded E13–E16, scoped the prior private
  draft evidence to HTTP, and added Slack-to-draft acceptance after idle
  shutdown. Reopened the current image-size regression under SL-B.

- **2026-11-23 (AI-surface delegation / ChatGPT plugin)** — reconciled the
  already-deployed R1-4e MCP route with structured AI handoffs (R1-4f), a
  private-first ChatGPT plugin/skill (R1-4g), opt-in MCP Events (R1-4h) and
  optional extension UI (R2-10). Added the no-local-worktree and scoped-context
  contract, remote question/reconnect fixture and host/security gates. Existing
  caller, R2-9, PORT, G1/G1-C/G2 authorities remain unchanged; no implementation
  or live plugin verification is claimed.

- **2026-11-23 (dispatch friction)** — captured evidence from CivicSignal, the
  Cloudflare monitor and the isolated Slack tests. Added acceptance for work
  discovery, pending input, scoped approvals and lost-submit recovery in §5.7.3.

- **2026-11-23 (CLI work submission)** — added R1-4f for Markdown file input,
  durable per-turn model selection and subsequent GitHub issue input. Updated
  the current sequence to reflect local conditional PR review evidence and its
  pending hosted qualification.

- **2026-11-23 (current product sequence)** — reconciled isolated PR revision,
  private publication and sync evidence with the local Actionable Status and
  patch handoff results. Sequenced hosted Actionable Status, daily agent runs,
  and conditional PR review runs in §5.3.

- **2026-11-23 (browser stop and resume)** — added removal of one waiting
  turn and fenced active cancellation to the requesting turn. Confirmed
  interruption comes from the durable execution log. Usage settlement
  follows the normal accounting path. Resume work opens a new follow-up
  in the same conversation. Deployment and live-provider verification
  remain open.

- **2026-11-23 (browser questions and approvals)** — added typed form answers
  and explicit permission decisions to the workspace. The public read uses an
  already running runtime, and the answer checks the requesting turn under the
  admission lock. Local browser fixtures verified validation, stale conflicts,
  and refresh after a lost acknowledgement. Deployment and live-provider
  qualification remain open.

- **2026-11-23 (browser work and turn history)** — added browser submission and
  follow-up for API conversations, passive turn listing for HTTP and CLI, and
  public reads of the latest retained assistant snapshot. The browser fixture
  verified retry with the same request key, queue-to-completion refresh, and
  reopening work at desktop and mobile widths. The full local Worker suite
  passed 602 tests. Live provider and deployment qualification remain open.

- **2026-11-15 (disposable and net-new persistent work)** — made repository-free
  work an independent product outcome; added names, persistent defaults,
  explicit disposable/keep/discard controls and durable replay protection.
  Full 466 Worker/type/config gates and 43 focused unit tests pass. Deployed
  only the internal canary and verified promotion/discard/successor replay in
  a new empty Slack thread without runtime/model/user files. No TTL or shared
  catalogue is implied; retained control records and external-history limits
  are explicit. Existing native persistence evidence and broad gates retained.

- **2026-11-15 (workspace-first correction)** — removed mandatory repository
  selection, added truthful general-workspace/transfer context and preserved
  existing work in repository controls. Full 454 Worker/type/config gates and
  25 command tests pass. Deployed the isolated canary, verified a real unbound
  Slack answer, and proved authored file carry/Git/Stow/session cold recovery
  offline on the frozen image. Root binding guards and trusted-check scope stay
  intact; nested registration, private credentials and autonomous transfer
  qualification remain open. Supersedes the preceding prerequisite policy.

- **2026-11-15 (Slack answer repair)** — corrected the earlier provider-only
  verification claim, required repository readiness before canary prompts, and
  added independent durable final delivery with chunk acknowledgements and
  restart/unseal recovery. Full 453 Worker/type/config gates passed; the final
  attempt-bound correction passed 9 delivery regressions and Worker-test types.
  Deployed only the isolated canary and read back distinct real model replies
  before/after deployment, plus repository guidance in the original thread.
  Callcaster remains unattached; broad release/product gates remain open.

- **2026-11-15 (read-only preflight implementation)** — implemented the portable
  bounded inspector, shared report validation, passive HTTP/DO/control route,
  local/remote CLI and usage/tests. Removed working-tree Git probes after a
  reproduced concurrent-filter execution risk; local changes stay unknown.
  Preserved frozen storage artifact pins/receipts and moved current-source
  rejection to the actual qualification preflight before side effects. Full local
  source/test/build gate passes; Docker image smoke is blocked by read-only build
  storage/100% host disk usage. No deployment, model call, publication or gate closure.

- **2026-11-15 (committed-check evidence)** — implemented immutable check intent,
  encrypted raw-object export, owned offline checker and local collector receipts.
  Final 562 Bun/409 Worker tests and six-case Linux smoke passed. Retained OOM,
  proxy and metadata deadline findings; removed duplicate Git verification and
  blocked implicit preparation/checkpointing through warm-only export. Baseline
  comparison, server-authenticated completion and deployed qualification remain
  open. No model inference, publication or deployment occurred.

- **2026-11-15 (public task repository binding)** — implemented intent-only API
  and reference CLI, durable immutable selection/base receipt, unprivileged
  public checkout, matching cold-restore proof and account-seed separation.
  Final checks: 530 Bun/394 Worker tests, full type/config/UI gates and rebuilt
  image binding smoke passed. Broader sequential native smoke also passed on
  its recorded image. Fixed metadata symlink races, Git worktree/ancestry
  ambiguity and non-idempotent repeated-`.git` URL normalization. No model
  inference, deployment, private credential boundary or release gate closed.

- **2026-11-15 (usefulness gaps)** — refined R2-9/R1-4/onboarding acceptance with
  repo readiness, completion criteria, exact-change evidence, review/local
  handoff, requested revision, actionable status and upstream guidance reuse.
  Added outcome/intervention measures and one bounded end-to-end demonstration.
  Existing host/security/pilot gates retained; no feature implementation, live
  provider run, publication, demand validation or comparative win claimed.

- **2026-11-15 (optional training contribution)** — added TRAIN-0…3 for a
  default-off, purpose-scoped contribution option, operator-reviewed bundles,
  consent/provenance checks, separate dataset eligibility, withdrawal/retention
  and synthetic qualification. Local ownership/use stays independent. No trace
  upload, permission grant, model training or harness replacement was performed.

- **2026-11-15 (trace ownership)** — made locally owned agent traces an explicit
  PORT requirement, with persistent correlation, versioned records, encrypted Stow
  bundles/index rebuild, offline inspect/export, payload/redaction/retention policy
  and collector/storage failure acceptance. Reuse existing lifecycle telemetry;
  no trace implementation or runtime qualification is claimed.

- **2026-11-15 (Cloudflare replacement / owned core)** — added PORT-0…12 and
  PORT-G with each configured Cloudflare replacement, private SQLite controller,
  owned wake intents, Stow/Vault reuse, native/light execution qualification,
  deployment/backup/security checks and fenced retained-data migration/backout.
  Incorporated user clarification that OpenCode remains the harness and execution
  runtimes stay replaceable. Superseded the blanket C0 prerequisite for this
  bounded user-directed track only. Source research/planning only; no replacement
  implementation, deployment, provider spend or gate closure.

- **2026-11-14 (comparative findings)** — added E10–E12 and the source-backed
  OpenCodeHarness/Cloudflare/Exo/substrate comparison. Scheduled R0-23 and C0
  within the shared R0-2/R0-3 measurement work before optional backend and broad
  W5/R3 expansion; strengthened R1-7a with inspected external-injection patterns.
  Preserved delivery-batch completion, confirmed timeout policy and native CI
  receipts. No comparative runtime result, superiority claim, rewrite, live run
  or product-gate closure is claimed.

- **2026-11-14 (R0-21 local repair)** — separated pending permission ownership
  from durable notification acknowledgement/backoff, isolated per-request failures
  from batch progress and terminal accounting, and pruned resolved/stale records.
  Five new regressions and all 356 Worker/DO tests pass locally. Existing
  assessment edits are preserved; no deployed repair or product gate claimed.

- **2026-11-14 (follow-up code assessment)** — added E7–E9 with reproduction
  details and local-check limits. Scheduled R0-21 as the next correctness repair,
  added R0-22 for explicit timeout/stop semantics, and expanded R0-3 to measure
  admitted-turn budget exposure. Preserved R0-17/R0-18 completion and the earlier
  native CI/storage evidence. No implementation, production rollout, hard
  provider-spend cap or product-gate closure is claimed.

- **2026-11-14 (R0-15 metadata remediation)** — added a source-pinned downstream
  refusal patch and SDK/selector regressions; native CI on `fa5411b` passed the
  complete consumer gate and independently verified the corrected binary hash.
  The corrected frozen image passed 17/17 live fixed outcomes. Recorded safe
  receipts and a no-reset cutover runbook; removed temporary resources. Live
  account-seed rehearsal and production cutover remain open.

- **2026-11-14 (R0-15 expanded live matrix)** — implemented the versioned
  17-case recovery probe, raw signed-path transport, imported synthetic history,
  bounded writer and registry fault recovery. Live Cloudflare/R2 preserved 14
  cases and safely refused 2 registry faults, but metadata failed before capture.
  Recorded both incomplete developmental local attempts and the live failure;
  removed temporary resources. Local Worker regression run had 5 timeouts and
  one assertion failure during host contention; it is not a green gate. No
  production cutover or product gate closure.

- **2026-11-14 (repo-to-PR scope)** — added R2-9 as the next product workflow:
  per-workspace repository/base selection, branch/edit/checks, credential-scoped
  push and draft-PR publication, recovery/retry reconciliation and HTTP/Slack
  parity. Scheduled before G2 pilots with R0-15/G1/G1-C prerequisites; added the
  public-API pilot acceptance criterion. No implementation or gate closure claimed.

- **2026-11-14 (R0-15 harness)** — centralized the frozen Stow 0.4.0 artifact
  pins, enforced the explicit custom profile, rejected stale receipts, and
  recorded requested resources with observed allocations unknown. Added the
  repeatable offline preflight and fixture coverage in the regular gate. All
  local checks passed; live qualification and production cutover remain open.

- **2026-11-14 (W0 native CI)** — pushed the specifically approved commit
  `7626726`; native `check` and `container-smoke` passed in `43633250236`.
  Canceled duplicate manual run `43633264827`. Later evidence/documentation
  commits remain local because upload approval covered only `7626726`.

- **2026-11-14 (W0 follow-through)** — committed W0 as `7626726`; found and
  recorded successful base CI runs `43627788591`/`43626528341`; froze the R0-15
  candidate artifact pair and next recovery matrix. W0 CI awaits branch-upload
  approval; no live resources were created and no product gate changed.

- **2026-11-14 (W0)** — implemented and locally verified R0-17/R0-18; retained
  the R0-19 current-image synthetic exposure receipt. Updated the queue and G1
  ledger without closing any product gate. Native CI, storage re-qualification,
  deployment and API/product sign-off remain outstanding.

- **2026-11-14** — consolidated the separate roadmap, delivery, sandbox, storage,
  lifecycle and caller-contract plans into this single authority. Added R0-17,
  R0-18 and R0-19 from a code-first evaluation; updated the gate ledgers; recorded
  the reconciliation and conflict resolutions; re-scoped R1-4d; recorded the
  current container-smoke environment limit and the latest native CI evidence.
