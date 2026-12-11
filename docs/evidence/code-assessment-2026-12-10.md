# December 10 code assessment

Aboiteau’s strongest verified workflow takes a Slack request through checks on
two exact Git revisions and updates one draft pull request. The best fit is
inferred to be a small engineering team that operates its own coding agent
and needs control over checks and publication. Live task success, code quality,
completion time and cost per accepted task remain unmeasured.

## Scope

The assessment used a disposable copy of local `main` at
`169af5c3bce4e7040801a532db6136bde5c19b2e` on macOS arm64, with Bun 1.4.4, Node
26.3.1, Vitest 4.1.12 and synthetic service bindings. The local `origin/main`
tracking ref was 16 commits ahead at `e3c5cab`. Product documentation and
marketing were excluded from the assessment. Live Slack, GitHub and model
providers and deployed Cloudflare Containers were outside the run.

On the assessed revision, Slack, Work and CLI/API callers submit or inspect a
turn. The Conversation Durable Object owns admission, approvals, usage holds,
settlement and retained replies. OpenCode handles model-assisted work in the
container. Cloudflare storage retains conversation state, and R2 holds workspace
and session checkpoints with encryption required by default. Slack prompts
can carry thread or recent channel context and saved memory. Repository
publication uses a stored GitHub credential and opens a new PR as a draft.
The operator-configured runner checks an immutable committed source export.
[Slack context](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/conversation/slack-adapter.ts#L578-L609) ·
[Check runner](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/scripts/workspace-check-runner.ts#L97) ·
[Publication](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/workspace-publication.ts#L184-L209) ·
[Checkpoint policy](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/conversation/checkpoints.ts#L167-L175).

## Measured results

| Check | Result |
|---|---|
| `bun run test` | 1,091 root and qualification tests passed across 143 files. All 47 OpenCode runtime tests passed across 10 files. A private Git import fixture timed out and reported a follow-on unhandled error in the initial concurrent run. It passed in isolation at the default timeout and in the full rerun. |
| `bun run test:workers` | The initial parallel run passed 824 of 827 tests. Both affected files passed in a serial targeted rerun. The full rerun with `--maxWorkers=4` passed 826 of 827 across 122 files. The single recurring failure is E27 below. |
| Config, type, build and packaging | `check:config`, `typecheck`, `build:ui`, `check:client-bundle`, `check:quality` and the offline provider-egress preflight passed. The quality gates used the revision’s existing baselines. |
| Miniflare request latency | 50 sequential calls per endpoint under four-worker test load. `/health` measured 1 ms p50 and 4 ms p95. Authenticated conversation-state reads measured 4 ms p50 and 16 ms p95. Each measurement includes response consumption and covers local routing and state reads. [Latency fixture](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/test/latency.test.ts#L12-L36). |

The signed Slack-to-draft fixture verified two turns and check identities, one
draft, two expected pushes and historical evidence after the head changed.
Separate fixtures passed for Work reply replay after Durable Object abort,
turn-scoped cancellation and Slack final-reply delivery. These exercise
control and recovery with synthetic services. Real child-process termination
and provider behavior were outside the cancellation fixture.
[Slack-to-draft episode](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/test/slack-reviewed-draft-episode.test.ts#L341) ·
[Work reply restart](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/test/work-reply-restart.test.ts#L30) ·
[Turn cancellation](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/test/turn-cancel.test.ts#L70) ·
[Slack replies](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/test/turn-reply-delivery.test.ts#L369).

## Findings

### E25 — Review after idle close

The checked-in idle interval is 300 seconds for an eligible runtime. Review
can still show retained check receipts when cold, but the live head is
unavailable. A fresh check export for a cold, already-bound workspace returns
HTTP 409 with `WORKSPACE_CHECK_RUNTIME_NOT_WARM`. The fixture observes zero
preparation calls, container starts, intent rows or stored source objects.
New publication selection from Review also requires a verified live head.
A previously selected revision has a separate publication recovery path.
[Idle configuration](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/wrangler.jsonc#L22) ·
[Cold export fixture](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/test/workspace-checks.test.ts#L326-L341) ·
[Review head](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/conversation/workspace-checks.ts#L580-L590) ·
[Publication selection](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/conversation/workspace-publish.ts#L172-L177).

### E26 — Request key eviction inside the retry window

The disposable probe used the production `admitTurn`, `existingTurnKey` and
`submissionCanReplay` functions. It admitted one completed turn, then
synthetic completed turns with distinct keys in the same conversation and
increasing timestamps. With 199 newer keys, the original replay returned
`replayed`. The 200th newer key evicted the original mapping while the original
turn remained in history. Work still considered the pending attempt eligible
under its 24-hour timer. Submitting the original key and digest created a new
turn in the admission helper. In the public path that can lead to a second
dispatch and charge. The probe performed no model dispatch.
[Key retention](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/turns.ts#L141-L157) ·
[Turn admission](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/turns.ts#L338-L355) ·
[Public queue path](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/conversation/message-pipeline.ts#L169-L195) ·
[Work replay eligibility](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/web/workspace/work-submissions.ts#L40-L42).

### E27 — Slack workspace-access continuation after restart

The fixture restarts the Conversation Durable Object, submits a valid key
through the private form, and expects the connector to send a continuation
with the original session and turn. Both full suites reached the accepted
submission and missed the synthetic continuation at the subsequent assertion.
The file passed in a serial targeted rerun. This establishes an intermittent
fixture failure. Whether a subsequent production wake reliably continues the
turn remains open.
[Test sequence and assertion](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/test/workspace-access.test.ts#L252-L297) ·
[Verification and wake](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/conversation/workspace-access.ts#L202-L237).

### Identity and publication authority

On `169af5c`, Work and CLI used a deployment bearer, Work stored it in browser
local storage, Slack used the bot identity, and reviewed publication used an
operator-supplied GitHub credential. This limited per-person accountability
outside the requester-scoped Slack connection flow. The newer local tracking
ref includes strict tenant and agent provisioning in `27b7efc` and browser
sign-in in `e3c5cab`. Those changes were outside the test run. Use current
R1-5/6/8/9 and G1 evidence when assessing caller and repository permissions.
[Assessed API authorization](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/index.ts#L181-L193) ·
[Browser token storage](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/web/shared/api.ts#L1-L15) ·
[Publication wiring](https://github.com/chester-hill-solutions/cf-opencode/blob/169af5c3bce4e7040801a532db6136bde5c19b2e/src/conversation.ts#L867) ·
[Canonical gate ledger](../roadmap.md#current-gate-ledger).

## Product and market judgment

Subjective scores for the assessed revision were 7/10 for feature set,
7/10 for reliability and recovery, 6/10 for access and collaboration, and
6/10 for market competitiveness. Model effectiveness was unrated. The
operator-owned runtime and commit-linked check evidence make Aboiteau a candidate
for teams that need those controls. Managed alternatives already support
Slack-to-PR and account-linked access. Relative cost and effectiveness need
matched task outcomes.

- **GitHub Copilot cloud agent.** Research, planning, edits and PRs from Slack,
  using the linked account in a DM and the app identity in a shared context.
  Copilot Business lists US$19 per user per month with credits.
  [Slack permissions](https://docs.github.com/en/copilot/how-tos/copilot-integrations/integrate-cloud-agent-with-slack) ·
  [GitHub pricing](https://docs.github.com/en/copilot/concepts/billing-and-usage/organizations-and-enterprises/seats-and-billing-cycles).
- **OpenAI Codex Cloud.** Shared cloud environments and requester identity where
  the `@ChatGPT` Slack integration is enabled. ChatGPT Business lists US$20 per
  user per month annually or US$25 monthly.
  [Slack setup](https://help.openai.com/en/articles/20001538-setting-up-and-managing-chatgpt-in-slack-and-microsoft-teams) ·
  [Codex pricing](https://learn.chatgpt.com/docs/pricing).
- **Claude Tag.** Generally available on Team and Enterprise as of December 8,
  2026, with in-thread work, channel monitoring and draft PRs. Shared-channel
  work bills by usage with no additional Slack seat charge.
  [Anthropic release and billing](https://claude.com/resources/articles/claude-tag-generally-available-in-slack).

[Roadmap dispositions and acceptance](../roadmap.md#42-assessment-findings-and-dispositions) ·
[Comparative decision checkpoint](../roadmap.md#45-comparative-decision-checkpoint).
