# Start here

**Can I stand behind this work?** If you’re responsible for the outcome,
start by deciding what would convince you. For example, a client should retry
a timed-out page load once but never retry a payment automatically. A test for
the page alone leaves half the question unanswered.

## From a goal to a decision

1. **Plan first, if you like.** In browser Work, [save a goal](README.md#save-a-goal)
   with constraints, success criteria and a spending ceiling. Keep its ID.
   Saving starts nothing. The verified creator can resume it in the same
   workspace and agent. On eligible deployments, **Request response**
   authorizes one text reply, with no tools or code changes.
2. **Choose what to run.** For the retry example, use a separate
   [Work request](README.md#first-run-in-the-browser). Start without a
   repository and simulate both failures. Check the provider, model,
   daily budget and command rules before sending. Provider use can cost
   money. A budget can block a new request without capping one already running.
3. **Come back to the same work.** Keep the conversation and turn IDs.
   An authorized CLI or MCP client can check status and read a retained reply.
   Handle Slack approvals in their thread. Only browser Work can reopen the
   saved goal. [See what each client can do](docs/objectives.md#caller-continuity).
4. **Check the evidence and cost.** Look for two attempts to load the page
   and one payment attempt. If the cost is unknown, don’t count it as zero
   or resend the request. [Check the original attempt](README.md#failures-and-retries).
5. **Make the decision.** You decide whether the evidence meets the goal.
   For a current, settled saved-goal text reply, the eligible owner can
   [record a verdict and reason](docs/objectives.md#in-work). For code,
   [review the exact commit and tree](README.md#check-the-retry-fix).
   You can download a patch without publishing. Opening a draft pull request
   requires separate permission and confirmation.

**Running this for your team?** You control the deployment and integrations.
Use trusted repositories and collaborators only: workspace
code can access provider credentials in trusted mode.
[Review access](README.md#access-and-trust) · [Current deployment](README.md#current-deployment-and-architecture)

## Receipts

These examples show what each run or test established. They are separate checks.

- **A turn survives a controller restart mid-approval.**
  [docs/evidence/workspace-cli-work-recovery-2026-12-03.md](docs/evidence/workspace-cli-work-recovery-2026-12-03.md)
  — controller restarted with an approval held; the original turn, OpenCode
  session, approval and usage reservation survived. A stale SSE cursor reset
  and Chrome, HTTP and MCP read the same settled reply. $0 held or spent.
- **An uncertain dispatch keeps its hold and settles once.**
  [docs/evidence/workspace-settlement-hosted-148-2026-12-03.json](docs/evidence/workspace-settlement-hosted-148-2026-12-03.json) ·
  [docs/evidence/hybrid-accounting-2026-12-02.json](docs/evidence/hybrid-accounting-2026-12-02.json)
  — a lost usage acknowledgement retains the reservation; one usage source,
  one reservation retirement, no automatic resend, budget restored.
- **Review and publication bind to the exact commit and tree.**
  [docs/evidence/workspace-revision-live-2026-11-23.md](docs/evidence/workspace-revision-live-2026-11-23.md) ·
  [src/conversation/workspace-publish.ts](src/conversation/workspace-publish.ts)
  — a revision pinned to a stale remote head is refused before dispatch with
  unchanged spend; a check matches only when both commit and tree match the
  observed head.
- **The fixed-host broker restricts where it sends credentials.**
  [Broker](src/credential-broker.ts) · [tests](tests/credential-broker.test.ts)
  — these checks cover requests through this broker, not credential isolation
  for code running in the workspace.
- **A regression from report to fix.** Compare the reproduction and acceptance
  criteria in [#673](https://github.com/chester-hill-solutions/cf-opencode/issues/673)
  with the changes in [#682](https://github.com/chester-hill-solutions/cf-opencode/pull/682).

## Not qualified yet

- **Changing hosts or execution engines.** The goal is to preserve permissions,
  history, costs and evidence. The [portable core and standalone Linux host](docs/sovereignty-exit-map.md#governing-rule)
  are the development direction. The existing Cloudflare adapter remains
  supported as the legacy deployment. There is no supported host migration.
  Track [installation](https://github.com/chester-hill-solutions/cf-opencode/issues/475),
  [host parity](https://github.com/chester-hill-solutions/cf-opencode/issues/477)
  and [offline export](https://github.com/chester-hill-solutions/cf-opencode/issues/476).
- **Independent coding acceptance.** Recovering the exact coding revision
  after a lost reply and recording an independent decision against saved
  criteria are [synthetic exercises](docs/roadmap.md#product-work-order),
  not features you can use from a client today.
- **Provider isolation and performance.** The optional brokered provider
  channel is off by default. These checks establish neither general credential
  isolation nor live-provider quality or cost.

## Go deeper

- [README.md](README.md) — what the product is and is not, surfaces, HTTP/SSE API.
- [Accountable delegation](docs/roadmap.md#accountable-delegation) — the current order, evidence gates and what is deliberately not built.
