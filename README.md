# Aboiteau

**Delegate the work. Keep control of the outcome.**

You ask an AI agent to [fix a retry bug](#check-the-retry-fix), close your
laptop and come back to “Done.” What changed? What did you authorize?
What did it cost? Is it safe to ship, or could a timeout charge a customer
twice?

With Aboiteau, set a budget and choose which commands need approval before
you step away. Reopen the same conversation from another authorized tool.
If the agent only tested page loads, ask for a simulated payment test.
In Work, review the diff and reported cost, then check the test results:
two page requests, just one payment attempt. You decide whether to publish.

[Start here: can I stand behind this work?](START-HERE.md) ·
[MIT license](LICENSE) · [Inspect and reproduce vendored packages](tools/vendor/PROVENANCE.md)

| I want to… | Start here |
| --- | --- |
| Understand what I control | [What it is](#what-it-is) · [What it is not](#what-it-is-not) · [Access and trust](#access-and-trust) |
| Save a plan without starting work | [Save a goal](#save-a-goal) |
| Try a task without a repository | [First run in the browser](#first-run-in-the-browser) |
| Review a code change | [Check the retry fix](#check-the-retry-fix) · [Download a patch](#browser-workspace) |
| Connect an existing client | [Surfaces](#surfaces) · [HTTP and SSE](#httpsse-api) · [CLI](#reference-cli) · [Slack](#slack-adapter) |
| Use a coding harness over MCP | [Connect a branch client](#connect-a-branch-client) · [Branch status app](docs/mcp-apps.md) |
| Run my own deployment | [Current architecture](#current-deployment-and-architecture) · [Deploy](#deploy-workers-builds-no-local-docker) · [Limits](#limits-and-open-work) |

## What it is

Aboiteau is an open-source, API-first platform for individuals and small teams.
You or someone on your team runs the service and controls its integrations.
Start with one agent, choose a provider and limit what the agent can do and
spend. When you close the client, the conversation keeps your request,
pending questions, approvals, results and recorded costs.

- **Plan without spending.** [Save a goal](#save-a-goal) with criteria and a
  ceiling. Only its creator can reopen it by ID in browser Work. On eligible
  deployments, requesting one text response is a separate authorization.
- **Start work when ready.** Send a request in [Work](#first-run-in-the-browser)
  with or without a repository. Coding uses a separate request from the saved
  goal. A daily budget can block new work; a running request can exceed it.
- **Pick up the thread.** With the right access, use the CLI or MCP to check a
  turn or read its reply. Keep Slack approvals in the original thread.
  [Client permissions differ](docs/objectives.md#caller-continuity).
- **Decide what to keep.** Compare the result and reported cost with your
  criteria. A passing test is evidence, not your acceptance. For code, review
  the exact commit and tree in Work. Downloading a patch does not publish it.
  Opening a draft pull request needs separate access and confirmation.

## What it is not

- **Not a hosted subscription.** One operator manages the deployment.
  Workspaces control membership and roles, not separate runtimes or bills.
- **Not a sandbox for untrusted code.** In trusted mode, workspace code can
  reach provider credentials. Use [trusted repositories and collaborators](#access-and-trust).
- **Not a guarantee against lost edits.** A crash can lose changes since the
  [last checkpoint](#how-work-survives-a-restart). There is no automatic regional failover.
- **Not an editor or general-purpose scheduler.** Review in the browser or
  over the API. A Work conversation supports [one automation](#manage-an-agent)
  with a daily or cron schedule and an optional signed webhook.

## First run in the browser

Start with a simulation. You need access to a configured deployment and a
model. You don’t need a repository or Slack. Provider usage can incur charges.
**Use trusted repositories and collaborators.** Code in a workspace
can access provider credentials.

1. **Set up.** Open `/onboarding/` to enter Settings. Sign in, or create an
   account if registration is enabled. Verify your email and choose
   **Continue to Aboiteau**. Check the selected workspace and agent.
2. **Set limits.** Use an existing provider or, if authorized, choose
   **Providers & API keys → Add API key**. Choose a model under **Model &
   progress** and leave the repository blank. Check the daily budget and
   command rules in **Limits & rules**. The budget gates new work. A running
   turn can exceed it.
3. **Review before sending.** Choose **Save and open conversation**, or
   **Open new conversation** if nothing changed. Neither starts a request.
   In Work, enter the request below. Expand **Add work order details (optional)**
   for the other fields.

   | Field | Example |
   | --- | --- |
   | Request | Write and run a small script that retries a failed GET once and never retries a payment POST. |
   | Constraints | Simulate failures locally. Use no network, real payments or new packages. |
   | Acceptance criteria | With every attempt failing, report exactly two GET attempts and one POST attempt. |

4. **Authorize.** Choose **Send request** when ready to use the provider.
   Written constraints guide the agent. Settings enforce the available
   restrictions. If a command needs approval, inspect the action and resources
   before allowing or refusing it.
5. **Resume and check.** Reopen the same conversation in Work. After a
   disconnect, inspect the turn before retrying. Compare the script and its
   output with both counts. If only GET was tested, ask for the POST case.
   A [checkpoint](#how-work-survives-a-restart) can restore settled work.
   A crash can lose newer changes.

### Check the retry fix

For a real code change, start a new conversation. Before the first request,
choose **Set up a branch**, enter a trusted GitHub HTTPS URL, base and working
branch, then **Save branch**. Saving records the choice. The first request
starts checkout. Never put credentials in the URL.

Ask the agent to apply the same retry rule, test both cases and commit locally.
In **Review workspace**, select the turn and compare its order with the diff.
Check whether the recorded tests match the commit and tree you are reviewing.
If the revision changed, recheck it. A passing GET test leaves the payment
risk open until you inspect the POST behavior.

Choose **Download patch** to inspect the committed changes locally. Opening a
[draft pull request](docs/runbook.md#publishing-a-bound-branch) requires
separate publication access and explicit confirmation. The agent’s
[GitHub connection](docs/runbook.md#check-a-github-repository-for-one-agent)
checks repository metadata only. It grants neither private checkout nor publication.

### Save a goal

If the decision can wait, open **Saved goal** in Work. Record the criteria,
constraints, spending ceiling and open questions. Save the goal ID and
resume it as the same person under the same workspace and agent. Saving a
revision starts no work.

On eligible deployments, the verified creator who still owns the workspace
can authorize **one text response** for that goal. Choose **Review request**,
check the revision and reservation, then **Request response**. No tools run
and no code changes. Work keeps the request and reply. Once usage settles,
review the current reply, accept or refuse it and record your reason. See [eligibility and recovery](docs/objectives.md).
Use a separate Work request for coding.

**For recurring work**, open **Name & automations** to give a persistent
conversation a [daily schedule](#manage-an-agent). In **Limits & rules** you
can adjust the daily budget, container limit, command policies and Internet
access within operator limits. A budget can block new requests. Running work
can still exceed it.

**For a web task**, an operator can attach a dedicated [CrabScape browser](docs/runbooks/agent-browser.md)
to a trusted conversation. The agent can inspect a rendered page, interact
with its controls and capture a screenshot. Crab is off by default and uses
its own Chromium profile. Opening Work does not share your tabs or logins.

## Access and trust

The project and deployment identifier is `cf-opencode`.

**Use trusted repositories and collaborators only.** Separate workspaces keep
changes apart, but code running in a workspace can access provider credentials
injected for its turn. Permission rules and sandbox isolation are UX guardrails,
not an OS or credential boundary yet. The
[release gates](docs/roadmap.md#current-gate-ledger) record **G1 (safe execution
boundary) as OPEN**, alongside credential isolation, tenant limits, upgrade
recovery and the related G0/G1/G1-C/C0 gates. Do not treat the current
deployment as safe for untrusted repositories, collaborators or tenants.

One operator runs the deployment. A team workspace controls membership and
roles. Each conversation gets separate files and state within that deployment.
Tenant and agent IDs scope access, settings and secrets. They do not create
separate Cloudflare accounts or bills.

| Entry | Required authority |
| --- | --- |
| [Work and Chat](#browser-workspace) | Verified sign-in and access to the selected workspace and agent |
| [Settings](#settings-ui) | Workspace permissions for each action. The owner manages GitHub connections. |
| [Slack](#slack-adapter) | Signed events, the configured mapping and Slack access policy |
| [CLI](#reference-cli) | Tenant API key with the required permissions |
| [Operator API](#httpsse-api) | Private deployment token for administration only |
| [MCP](#mcp-connectors-optional) | Explicitly enabled operator connector or a separate scoped branch grant |
| [Automation webhook](#trigger-an-automation-from-a-webhook) | Signed delivery for one configured trigger |

## Surfaces

| Surface | Entry | Authority | What it does |
| --- | --- | --- | --- |
| Slack | `/slack/events`, `/slack/interactivity` | signing secret; configured mapping and channel membership | threads and DMs, `!` commands, approvals, questions, images |
| Work and Chat | `/workspace/`, `/chat/` | session cookie, Origin and CSRF | submit, queue, stop, answer, review, patch, publish, automations |
| Settings | `/settings/`, `/onboarding/` | session cookie and workspace permissions; deployment settings need `OPERATOR_TOKEN` | providers and BYOK, model, budget, command rules, Internet policy, GitHub connections |
| CLI | `bun run cli` | tenant API key (`ABOITEAU_API_KEY`) | submit, status, wait, read, cancel, questions, answer, review, revise |
| MCP operator | `POST /mcp` | tenant API key with tool capabilities | `submit`, `status`, `wait`, `read`, `cancel`, `questions`, `answer`; off unless `MCP_ENABLED=1` |
| MCP branches | `/mcp/branches` | scoped grant; `WORKSPACE_PINNED_STARTS=true` and qualified images | list, start, check, read and cancel granted slots; off unless `BRANCH_MCP_GRANTS` is set |
| Webhooks | `/api/webhooks/github/*` (tickets, review delivery), harness feedback, automation webhook | per-feature secret, HMAC | ticket intake, conditional PR review, signed automation triggers |
| Operator API | `/api/tenants`, `/api/agents`, `/api/metrics`, `/api/alerts`, `/api/leases`, `/api/tenants/:tenantID/keys` | `OPERATOR_TOKEN` | tenancy records, key management, metrics, alerts, runtime leases |

## Connect a branch client

This operator-gated path requires qualified container images and
`WORKSPACE_PINNED_STARTS=true`. For parallel work, a supervisor can delegate
tasks across granted slots, each with its own conversation and working branch —
for example, one worker fixing the retry while another documents recovery. The optional `/mcp/branches` endpoint gives a supervisor up to eight slots,
each with its own conversation and working branch. A worker can instead
receive a token for one slot. The operator must first
[verify pinned starts](docs/runbook.md#prepare-and-recover-a-branch-in-work)
and [issue a scoped grant](integrations/harness/README.md#provision-a-run-as-the-operator).
The grant fixes the repository, base branch and starting commit.

**Connect for one session.** Save [connect.ts](integrations/harness/connect.ts)
from a trusted release. It needs Node.js 24.2+ and your installed client.
Use your host secret store to supply `ABOITEAU_BRANCH_TOKEN`. Run from a
trusted directory and replace the example origin with your deployment.

```sh
node connect.ts codex https://your-worker.example.com
```

Check the destination before allowing access, then confirm the repository,
commit and assigned slots. For Claude Code, see the
[client options](integrations/harness/README.md#connect-a-harness). Save the printed `scope` to
[reconnect or check access without launching](integrations/harness/README.md#check-access-and-reconnect).
Closing the session removes the temporary MCP configuration. The client,
its plugins and local commands may inherit the token. Keep it out of prompts.

**Persistent Codex setup.** To save a connector instead, use the following
command once. See the [removal instructions](integrations/harness/README.md#persistent-configuration).

```sh
codex mcp add aboiteau-branches \
  --url https://your-worker.example.com/mcp/branches \
  --bearer-token-env-var ABOITEAU_BRANCH_TOKEN
```

<details>
<summary>Claude Code and OpenCode configuration</summary>

Use the same scoped token and substitute the hostname of your trusted
deployment. Review the destination before enabling a project configuration.
These examples reference a variable. Keep its value out of files and prompts.

For [Claude Code](https://code.claude.com/docs/en/mcp),
merge this server into `.mcp.json`.

```json
{
  "mcpServers": {
    "aboiteau-branches": {
      "type": "http",
      "url": "https://your-worker.example.com/mcp/branches",
      "headers": { "Authorization": "Bearer ${ABOITEAU_BRANCH_TOKEN}" }
    }
  }
}
```

For [OpenCode v2](https://opencode.ai/docs/mcp-servers/), merge the server
into `mcp.servers` in `opencode.jsonc`.

```json
{
  "mcp": {
    "servers": {
      "aboiteau-branches": {
        "type": "remote",
        "url": "https://your-worker.example.com/mcp/branches",
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:ABOITEAU_BRANCH_TOKEN}" }
      }
    }
  }
}
```

</details>

Ask your harness to call `list_branches` and confirm the repository and commit.
Use `branch_status` before starting each slot and after a disconnect. For a
grant with an unused `tests` slot, send these arguments to `start_branch`.

```json
{
  "slot": "tests",
  "goal": "Test the retry policy after a dropped request.",
  "constraints": "Simulate failures locally. Only change tests. Do not publish.",
  "acceptanceCriteria": "A failing GET is attempted twice. A payment POST is attempted once."
}
```

The scope limits the connector's tools. Written constraints are instructions
to the agent. Handle approvals, review and publication in Work. See the
[branch guide](integrations/harness/README.md) for other MCP clients, parallel
orders, reconnects and offline recovery.

## Current deployment and architecture

New development targets a [portable core and standalone Linux host](docs/sovereignty-exit-map.md#governing-rule).
The existing Cloudflare adapter remains supported as the legacy deployment.
It runs [OpenCode](https://opencode.ai) for coding tasks and uses Stow for the
workspace. You don’t need an OpenCode account. The standalone host is in
development; there is no supported migration between hosts.

- **A conversation is a Durable Object.** Queue, session, approvals, turn
  records, idempotency keys and budget holds live in its SQLite storage. The DO
  starts and stops a container, pumps events to SSE, and runs the alarm
  schedule that admits, settles and observes overdue work.
- **A workspace is a container.** OpenCode serves on `:4000`, a control server on
  `:4001`, and a native Stow workspace serves the same `/workspace` bytes over a
  loopback S3 endpoint. One container per conversation, `maxContainers`
  (default 2) per agent.
- **Cold state is R2.** After a settled turn the DO archives workspace and
  OpenCode state separately and keeps the newest five. Archives are sealed with
  a key derived from `VAULT_MASTER_KEY`; without a master the deployment
  refuses to write checkpoints unless `ALLOW_PLAINTEXT_ARCHIVES=1` makes that
  choice explicit. Rotation keeps the older secret readable through
  `VAULT_MASTER_KEY_PREVIOUS`. A cold container restores both parts before
  starting.
- **Tenants and agents are namespacing, not a second runtime.** The
  `tenant:…:agent:…` key prefix separates DO storage, Settings records, vault
  secrets and conversations inside one deployment. The Cloudflare account,
  provider accounts and bill are shared.
- **GitHub is the only repository host.** Binding, review, patch export and
  draft-PR publication call GitHub. There is no GitLab or Bitbucket adapter.

## How work survives a restart

On Cloudflare, each conversation has a Durable Object for the queue, session and
approval state. A container runs OpenCode against a native Stow workspace.
After a turn settles, Aboiteau checkpoints files and OpenCode state to R2.
A cold container can restore the last successful checkpoint. Changes since
then may be lost in a crash. See [held-turn recovery](docs/runbook.md#held-turn-recovery)
before retrying a request with an uncertain outcome.

```
Client (HTTP/SSE, Slack, anything)
        │  POST /api/conversations/:key/messages
        ▼
Worker ──► Conversation DO (one per conversation)
             ├─ SQLite state: session, targets, dedupe, pending permissions
             ├─ container :4001 control server (status / restore / start / checkpoint)
             ├─ native Stow Workspace — private loopback S3 endpoint
             ├─ container :4000 opencode serve (cwd /workspace)
             ├─ R2 CHECKPOINTS — cold tar.gz checkpoints
             └─ alarm pump → SSE subscribers (+ Slack delivery when configured)
```

- **Hot**: a registered native Stow Workspace serves the same `/workspace` bytes through its filesystem and S3 APIs. Startup validates its saved identity and private readiness response before starting OpenCode.
- **Cold**: after each settled prompt the DO stores separate workspace and OpenCode-state archives in R2. Native `.stow` metadata and its registry are preserved, `node_modules` is excluded, and SQLite uses a consistent backup. A cold container restores both parts before starting the saved Workspace and OpenCode.
- **Transport-neutral**: every event is emitted to SSE subscribers; Slack receives the same events when a Slack target is set.

OpenCode receives `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and
`S3_SECRET_ACCESS_KEY` from validated native readiness. The endpoint and credentials
are generated for the running storage process and kept outside the portable R2
archives.

The pre-customer native-storage cutover supports one format. Fresh empty
workspaces are initialized once; restored workspaces must resume their saved
identity. Unsupported old state fails clearly rather than being silently reset
or converted. See the [integration plan](docs/plans/stow-workspace-integration.md)
for verification and rollout status.

## HTTP/SSE API

For an external coding client, see [OpenAI-compatible client access](docs/provider-channel.md). It uses a dedicated per-agent key and is disabled by default.

These examples use a tenant API key with the required capabilities. Mint a
key under `/api/tenants/:tenantID/keys` as described in the [API key runbook](docs/runbooks/api-keys.md);
`OPERATOR_TOKEN` is operator-only and is refused on every tenant conversation route, including unprefixed legacy conversation keys. Keep the key
private. Set `CF_OPENCODE_URL` to your deployment origin without a trailing
slash. Use a tenant-namespaced conversation key for each independent task. The
first request below can incur provider charges.

```sh
# Feed the header on stdin to keep the token out of curl arguments.
aboiteau_request() {
  curl -fsS -H @- "$@" <<EOF
Authorization: Bearer ${ABOITEAU_API_KEY:?Set a tenant API key}
EOF
}
conversation="${CF_OPENCODE_URL:?Set the deployment origin}/api/conversations/tenant%3Adefault%3Aagent%3Adefault%3Ademo"
aboiteau_request "$conversation/messages" \
  -H "content-type: application/json" \
  -d '{"text":"Describe the current workspace.","idempotencyKey":"demo-inspect-1"}'

# Stream events. Stop the stream with Ctrl+C.
aboiteau_request -N "$conversation/events"

# Inspect state before retrying a submission.
aboiteau_request "$conversation"
```

If a permission event arrives, inspect the command and resources. To approve
that request once, set `REQUEST_ID` from the event and run the following in
the same shell. Use `reject` to decline.

```sh
aboiteau_request "$conversation/permissions/${REQUEST_ID:?Set the permission request ID}" \
  -H "content-type: application/json" \
  -d '{"decision":"once"}'
```

Message bodies accept `delivery: "queue" | "steer" | "interrupt"` (default
`queue`). Busy conversations return HTTP 202 with `queue.id`, `position` and
`depth`; a full queue returns 429 without dropping entries. `QUEUE_LIMIT` sets
capacity from 1–100 (default 10). Entries survive restart and wait for settlement
before acquiring their own budget hold.

Queued messages can include `workOrder` with `context`, `constraints` and
`acceptanceCriteria`. The message `text` supplies the goal. The optional details
are retained with the exact turn and included in the idempotency comparison.
Each detail accepts up to 1,200 characters. A structured goal accepts up to
2,000 characters. The MCP `submit` tool accepts the same fields. For a
goal without extra instructions, HTTP clients can use `"workOrder": {"retainGoal": true}`
alone, as Chat does. Omitting `workOrder` keeps plain-message behavior.

`steer` requires a running, dispatched turn and accepts guidance without a new
hold. Acknowledgement is admission, with `consumed: null`: if the run finishes
before reading it, guidance stays pending until a later turn. Steering sets
`resume: false` so it cannot wake a fresh execution.
`interrupt` requires an active turn and queues the supplied text after it;
`replaceQueue: true` explicitly replaces pending follow-ups. Interrupt results
separate `stopRequested`, `observedStop` (currently unknown/null), and `settled`.
A transport error can mean an unknown outcome: inspect status and reuse the same
idempotency key; never resend automatically with a new key. One stop intent per
active turn prevents repeated interrupt calls after restart.

`POST /api/conversations/:key/turns/:id/cancel` targets a single turn. For a
waiting turn it removes that entry and keeps the rest of the queue. For an
active turn, a 202 response acknowledges the stop request. Turn status
reports the runtime's confirmed interruption and usage settlement
independently. If the acknowledgement is lost, inspect the turn before
acting again. A cold ordinary Work runtime returns 409 and keeps the queue
and usage hold. The [private broker rehearsal](docs/provider-channel.md#stop-and-account-for-one-repository-slot)
can seal its exact slot while offline. This does not prove that execution stopped.

State includes `turnObservation`: the 30-minute threshold observes and alerts;
it does not enforce an execution deadline and does not prove a provider stopped.
An overdue turn with a dispatched reservation pauses settlement and stays stuck
until an operator recovers it, so the threshold is deliberately late rather
than a kill switch. Check outstanding holds before recovery. The daily budget
gates admission and can be exceeded by an already admitted turn.

Frames:

```
event: assistant
data: {"type":"assistant","text":"..."}

event: permission
data: {"type":"permission","requestID":"req_1","action":"shell","resources":["ls"]}

event: settled
data: {"type":"settled"}
```

`OPERATOR_TOKEN` is the Worker operator secret for admin/health/global routes.
Tenant API and MCP callers use hashed keys from the `api_keys` D1 table; missing
or unavailable D1 fails closed with 503, and revocation takes effect on the
next request.

Replayable event frames carry an SSE `id`; reconnect with `Last-Event-ID` to
receive retained events after that ID, up to the last 200 events per conversation.
If the cursor predates retained history, the stream sends an id-less `reset`
control frame before replaying retained events. Inspect `/api/conversations/:key`
for current persisted state after a reset; that inspection is separate from replay
and is not an atomic snapshot with a cursor. Heartbeat comments also have no ID.
Idle connections get a `: heartbeat` comment every 15s.

`GET /api/conversations/:key/turns` lists the latest 20 turn records plus any
active or queued turns outside that window. It includes live queue positions,
the count of recorded approvals for the current session, and the workspace
checkpoint time. `GET /api/conversations/:key/turns/:id/reply` returns the
latest available assistant snapshot for that turn from the retained event log.
Both reads work from durable state while the runtime is cold.

`GET /api/conversations/:key/workspace/review` returns the repository binding
and retained check evidence. It samples the committed head when the checkout
is warm. A check is matched only when both its commit and tree match the
observed head. Retained receipts remain visible when the checkout is cold.

`GET /api/conversations/:key/workspace/review/patch` downloads a `.patch` file.
Pass `bindingID`, `base`, `commit` and `tree` from the review as query
parameters. The export requires the warm checkout to match that revision and
verifies the committed changes against the expected tree. Patch data is limited
to 4 MiB. Refresh the review if the revision has moved.

Work Review can request a fresh committed-only check with
`POST /api/conversations/:key/workspace/checks`. A signed-in browser sends
`idempotencyKey`, the observed `bindingID`, `commit`, `tree` and a bounded
JSON argv array. The server verifies the binding and warm head, chooses the
collector image and timeout and pins the revision; browser input cannot supply
collector settings or a base-check target. Reusing the same key returns the
same queued execution without duplicating it. Cold, busy, stale and
collector-unavailable requests are refused with distinct codes and next steps.
The response carries the exported `workspaceCheck` and queued `execution`; the
check appears in Review as it progresses from queued to claimed and then shows
a result only after a verified receipt.

To request a revision, send feedback to the existing conversation with
`POST /api/conversations/:key/messages`. Include `text`, a stable
`idempotencyKey`, and `revision` containing `bindingID`, `base`, `commit`,
`tree`, and `remoteHead`. Read the first four fields from the workspace review.
Set `remoteHead` to the expected GitHub branch tip, or `null` for a branch that
has yet to be published. The reference CLI uses `absent` for `null`.

```sh
bun run cli review --conversation "$conversation"
bun run cli revise --conversation "$conversation" --key "$request_key" --text 'Address the review feedback' \
  --binding "$binding_id" --base "$base" --commit "$commit" --tree "$tree" --remote-head "$remote_head"
```

The request queues one turn. Before dispatch, it resumes the original session,
checks the bound checkout's exact commit and tree, and compares the current
GitHub branch tip to the expected value. It rechecks after budget and lease
admission, before sending the prompt. An existing remote tip must be in the
reviewed commit's history. Inspect the turn status for `revision.blocked` if
these checks cannot verify the requested revision. After resolving a conflict,
refresh the review and use a new request key. Run a fresh [workspace check](docs/runbooks/workspace-check.md)
once the agent commits the revised change. The review classifies prior checks
by their original commit and tree. Publication remains a separate action.

`GET /api/conversations/:key/questions` lists pending permission requests and
questions on a running session. Form questions include visible `fields` for
typed answers. The read returns 503 when the running session cannot be
inspected. Answer with `POST /api/conversations/:key/questions/:id` and either
`{ "turnID": "turn_…", "answer": { "field": "value" } }` or
`{ "turnID": "turn_…", "decision": "once" }`. Supply the turn ID from the list
when available. An accepted answer returns 204. Resolved or stale requests
return 409.

### Conditional GitHub reviews

Enable the backend with `GITHUB_REVIEW_WEBHOOK_KEY` (a dedicated random secret
of at least 32 bytes), the existing `PROVIDER_PROXY_API_KEY`, and
`GITHUB_REVIEW_PROVIDER`. The provider value is JSON with a bare OpenAI `model`
ID, `inputUSDPerMillion`, `outputUSDPerMillion`, and an optional
`cachedInputUSDPerMillion`.

Select a GitHub repository in a persistent Work conversation. With the owner
token, `PUT /api/conversations/:key/workspace/automation/github/review` accepts
`expectedBindingID`, `expectedRevision` (`null` for the first rule), `enabled`,
`task`, `reviewer` (`kind` of `user` or `team` and a numeric `id`), `baseBranch`,
and `requiredLabels`. Read the same endpoint for the current rule, pending
runs, and receipts. Its `/connection` endpoint supplies the relative webhook
path and a per-rule secret. Configure that path on the selected GitHub
repository as a JSON webhook for Pull request events.

One matching rule and PR head create one turn. A completed receipt includes
the verified source and the turn ID for `GET /api/conversations/:key/turns/:id/reply`.
The configured rates form a versioned catalog entry. Each review reserves the
worst-case bound for 140,000 input tokens and 4,096 output tokens, checks the input
bound before dispatch, and rejects usage above those caps as unknown. When provider
usage is uncertain, the receipt preserves the hold and pauses dispatch for that
conversation. [Review run plan](docs/roadmap.md#agent-automations).

### Harness feedback (optional)

Opted-in OpenCode agents can call `report_harness_feedback` to file a GitHub
issue. Applying `feedback-ready` queues the feedback agent in a dedicated Work
conversation and branch. Read the outcome or inspect the proposed change in
Review. The passive workspace preflight reports whether this exact bound
workspace can file feedback, plus the supervisor filing path and receipt fields
or the exact `HARNESS_FEEDBACK_REPORTERS` opt-in location when it cannot.
[Enable harness feedback](docs/runbooks/harness-feedback.md) ·
[Workspace preflight](docs/runbooks/workspace-preflight.md#feedback-capability).

### MCP connectors (optional)

For parallel work, use [scoped branch delegation](integrations/harness/README.md)
at `/mcp/branches`. The operator grants a repository, base branch, pinned
commit, tenant, agent and slots. Only listing, starting, checking, reading and cancelling granted
work are available. This endpoint requires both `BRANCH_MCP_GRANTS` and
[compatible pinned-start images](docs/runbook.md#prepare-and-recover-a-branch-in-work).
Operators can [set the agent’s daily admission limit](integrations/harness/README.md#control-daily-admission)
and [reconstruct reviewed changes offline](integrations/harness/README.md#recover-or-combine-committed-changes-offline).

**Operator connector.** The broader connector below can access arbitrary
conversations and answer approval requests. Keep its credentials private.

Set `MCP_ENABLED=1` to expose the caller contract as a stateless MCP server at
`POST /mcp`. It is off by default and requires a per-tenant hashed API key;
`MCP_TOKEN` and the `API_TOKEN` fallback are retired. The key must carry the
capability for each tool (`conversations:read`, `conversations:submit`, or
`conversations:control`) and address a tenant-namespaced conversation key.
Revoke the key under `/api/tenants/:tenantID/keys` to cut off the connector
without affecting other callers.

Tools: `submit`, `status`, `wait`, `read`, `cancel`, `questions`, `answer`.
`submit` returns a turn immediately and includes its browser link in `workURL`
when available. Opening the link requires access to the deployment. `wait`
polls for at most 45 seconds. Every tool takes the conversation key explicitly.

In Claude Code or OpenCode, configure a remote HTTP server at
`https://your-worker.example.com/mcp`. Supply its bearer token through your
client’s secret configuration. Use the [branch connector](#connect-a-branch-client)
when a worker only needs access to assigned tasks.

### Reference CLI

The reference CLI uses a tenant API key against the HTTP API. Set
`CF_OPENCODE_URL` and `ABOITEAU_API_KEY` (never the operator token). The
commands below are independent examples; use tenant-namespaced conversation
keys. Substitute the turn ID from a submit response where shown.

```sh
CONVERSATION="tenant:default:agent:default:demo"
bun run cli -- submit --conversation "$CONVERSATION" --text "fix the failing test"
bun run cli -- submit --conversation "$CONVERSATION" --text "fix the failing test" --context "Use the bound checkout" --acceptance-criteria "The test passes" --key fix-test-1
bun run cli -- submit --conversation "$CONVERSATION" --file ./work-order.md --model opencode/deepseek-v4.1-flash --key review-1
bun run cli -- submit --conversation "$CONVERSATION" --issue https://github.com/OWNER/REPO/issues/123 --key issue-123
bun run cli -- turns  --conversation "$CONVERSATION"
bun run cli -- wait   --conversation "$CONVERSATION" --turn turn_…
bun run cli -- link   --conversation "$CONVERSATION" --turn turn_…
bun run cli -- read   --conversation "$CONVERSATION" --turn turn_…
bun run cli -- cancel --conversation "$CONVERSATION" --turn turn_…
bun run cli -- questions --conversation "$CONVERSATION"
bun run cli -- answer --conversation "$CONVERSATION" --question "${QUESTION_ID:?Set the question ID}" --decision once
```

Output is JSON on stdout; a contract error exits non-zero with its status and code.
Submit exactly one of `--text`, `--file`, and `--issue`. Issue input requires
the [GitHub CLI](https://cli.github.com/) authenticated for `github.com` with
access to the issue. Aboiteau receives the issue title, body and canonical URL
as the work order. Repository routing follows the conversation's explicit
binding.

For ordinary queued work, add `--context`, `--constraints` or
`--acceptance-criteria` to record those details with the request.

`--model` applies to a new queued turn. That turn's receipt records the
requested model and the model applied before dispatch. An unavailable model
fails the queued turn before inference. An existing key replays the same work
order and model. If the issue changes between attempts, reusing its key can
return `idempotency_conflict`. Use a new key to submit the edited issue as new
work or to choose a different model after a failure.

`link` verifies the exact turn and prints its Work URL. Another authorized
browser can open the link, connect to the deployment, and read the selected
turn after it leaves the recent list.

### Browser workspace

Open `/chat/` after signing in to start a conversation or revisit recent
browser work with the selected agent. Each message (up to 2,000 characters)
is saved as a Work order goal, visible to people with access to the
conversation. Keep secrets out of messages. Chat shows recent turns and
retained replies. Older Work requests without a saved goal show a placeholder.
Answer eligible questions and permission requests inline. Use **Open in
Work** to inspect changes or recover a workspace. Chat uses the same agent permissions, usage budget and
queue as Work. It needs no client API key or OpenAI-compatible channel.

Open `/workspace/` and sign in. Choose **New
conversation** to start general work, or open an existing conversation to view
its queue, turn history, and replies. Send follow-ups for API conversations
from the browser. When an API conversation needs input, its **Questions and
approvals** section lets you answer a form or send a permission decision.
Continue Slack threads and their approvals in Slack. The browser refreshes
the selected conversation while work is active or queued.

Use **Stop turn** on the active API turn or **Remove from queue** on one
waiting turn. Once a stop has been confirmed and its usage is settled,
**Resume work** opens the follow-up composer. Send a new request to continue
in the same conversation through the normal queue.

Expand **Add work order details** before sending to record context, constraints
or acceptance criteria. In **Review workspace**, choose a Work turn to read its
recorded order. The same panel shows the base, observed head and retained check
outcomes.
Choose **Download patch** to take the reviewed committed changes to a clean
local checkout. The patch records the repository, base commit, reviewed commit
and tree. Run the apply command from the Aboiteau checkout, passing the path
to your target checkout.

```sh
bun scripts/workspace-patch.ts /path/to/reviewed.patch /path/to/checkout
```

The command requires a clean checkout at the recorded base and verifies that
the staged tree matches the review. The changes are ready for you to inspect and commit.

### Manage an agent

In Work or Settings, choose **Name & automations** next to the active agent.
A personal agent's owner can rename it without changing the agent ID, credentials,
or conversations. A shared Slack grant lets you manage schedules but does not
transfer ownership. Check the tenant and agent IDs when names match.

With an OpenAI API key connected to that agent, you can request a name suggestion.
Open the suggestion controls to see available models and today’s usage. Choose
GPT-4o mini or GPT-6 Luna when the agent’s model catalog enables them. A missing
selection blocks generation until you choose an available model. Each explicit
request may incur provider charges. It uses a fixed instruction and at most 16
output tokens. No conversation, current name or repository is sent.
OpenAI bills these requests separately from workspace turns. The workspace budget
and usage totals exclude them. Owners can limit each agent to zero through ten
attempts per UTC day. Zero disables generation. A slot is reserved before
dispatch, including for failed or interrupted calls. Changing models or limits
preserves usage until midnight UTC. Review or edit a suggestion before saving,
or enter a name manually for free without connecting a provider.

Each persistent Work conversation supports one automation. Choose a conversation
to create one, or edit, pause, resume or remove an existing automation. **Run now**
uses the saved task even when paused, without any webhook data. Removing an
automation also revokes its webhook and removes the recorded run list.
Work conversations and turns remain. Wait for queued or
active runs and pending Slack deliveries to finish before removing it.

Choose a daily time, selected weekdays or a five-field cron expression. For example,
`0 9 * * MON-FRI` runs at 09:00 on weekdays in the selected IANA time zone.
Preview the next three runs before saving. Lists, steps, ranges and three-letter
month and day names work. If both day fields are restricted, either one matches.
Schedules skip nonexistent local times and use the first occurrence of repeated
clock times. After a delay of more than five minutes, skip the latest missed run
or catch up once. Runs queue serially in their conversation. A full queue blocks
admission and records a reason. Pause the schedule independently or pause the
whole automation. The same workspace and budget policies apply to every run.

Schedules stay discoverable after Work's 30-day recent conversation window.
If an older installation already dropped a listing before this feature arrived,
enter the exact conversation key to recover it. Active legacy schedules also
rejoin the index when their scheduler wakes. The index keeps only source keys.
The existing conversation remains responsible for scheduling and admission.

**Automations** shows the admission decision, the linked turn's status and, when
configured, Slack delivery. In `GET /api/conversations/:key/workspace/automation`,
each run's `status` records admission. Linked runs also return `executionState`
and, while their turn is retained, a `turnHistoryPath`. A missing turn returns
`unknown` without a history path. A retained turn can itself have an unknown
execution outcome.

### Trigger an automation from a webhook

A verified workspace owner can add a webhook to the saved automation. The webhook
uses the same saved task, conversation queue, approval policy and budget checks.
Turn off the schedule for webhook-only runs. **Test sample** previews the exact
event filter and mapped top-level fields without running the task.

Copy the URL and one-time secret into the sending service. Send an HTTPS POST
with an `application/json` object up to 64 KiB and an `event` string. Configure
up to eight scalar fields. Each selected field must be present. Strings are
limited to 1,024 characters. Avoid secrets and personal data. Selected values
enter the agent prompt and Work history as untrusted data. Use a trusted sender
and review the automation’s tool permissions.

| Request header | Value |
| --- | --- |
| `X-Aboiteau-Timestamp` | Unix seconds within five minutes of the receiver |
| `X-Aboiteau-Delivery` | Unique event ID using 1–128 letters, numbers, dots, colons, hyphens or underscores |
| `X-Aboiteau-Signature` | `sha256=` plus the lowercase hex HMAC-SHA256 digest of `timestamp.deliveryID.rawBody`, including the two periods, using the literal secret as a UTF-8 key |

Retries use the same delivery ID and exact request bytes. Refresh the timestamp
and signature if needed. A response with `accepted` records a queued turn.
Inspect Work for the execution result. A paused or unmatched delivery is
`skipped`. An invalid mapping or blocked admission is `failed`. During the
seven-day replay window, repeat IDs return the first receipt and a different
body with the same ID returns HTTP 409. After HTTP 429 or a transport error,
back off and retry the same delivery. Each automation accepts up to 30 signed
requests per minute including retries. Rotation replaces both URL and secret.
Revocation stops future deliveries. Previously queued work remains in Work.

## Slack adapter

Optional. Set `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN` and `SLACK_BOT_USER_ID`, then point the Slack app at:

- **Event Subscriptions** → `https://<worker>/slack/events`
- **Interactivity & Shortcuts** → `https://<worker>/slack/interactivity`
- **Socket Mode → off**

Without the Slack secrets the Slack routes return 503. Slack authorization is
channel membership plus any configured `SLACK_ALLOWED_USERS`,
`SLACK_ALLOWED_CHANNELS` or `SLACK_TEAM_ID` allowlists: unless those lists
narrow access, anyone in a channel where the bot is present may be able to
start or steer work, spend the agent’s budget or approve actions. Approvals
use the same membership check, and the bot’s own Slack permissions bound what
it can read. Workspace membership and browser access are independent of Slack.
Review channel bindings, DM policy and allowed users before inviting
collaborators. Operator restrictions still apply. `!leave` stops following a
thread without revoking access.

Slack controls are handled directly, before any model prompt or budget admission:

| Command | Action |
|---|---|
| `!help` | Show the available controls |
| `!status` | Show this conversation's session, model/startup state and pending work |
| `!model` | List live enabled models and the current choice |
| `!model provider/model` | Change this conversation's model, preserving history; `#variant` is supported |
| `!sessions` / `!session` | List recent sessions in this conversation's workspace |
| `!sessions 2` / `!sessions ses_…` | Continue a listed or verified older session |
| `!new` | Start a fresh session on the next message; keep workspace and history |
| `!steer <text>` | Add guidance to the running turn without a new hold |
| `!stop` / `!stop <text>` | Request interruption and clear pending follow-ups, or replace them with the supplied text; wait for usage settlement |
| `!leave` | Stop following the current channel thread until mentioned again |
| `!answer` / `!answer <value>` | Show or answer the waiting question; multiple fields accept `key=value` pairs |
| `!cancel` | Skip the waiting question |
| `!setup` / `!connect` | Open provider/account setup; never paste credentials into Slack |
| `!usage` | Show reported workspace spend, reserved amounts and the daily budget |
| `!memory` | List team notes and, in a one-to-one DM, your personal notes |
| `!remember [team] <text>` | Save a personal note in a one-to-one DM or use `team` to share it |
| `!forget [team] <n>` | Preview the numbered note without deleting it. Personal notes require a one-to-one DM. |
| `!forget [team] <n> confirm <id>` | Copy the full command from the preview to delete that note. If the position or ID no longer matches, run `!memory` and preview again. |

Unknown `!` commands return help instead of being sent to a model. Model changes
and session switches wait for unfinished work and usage settlement. Selecting a
model does not connect its provider or increase that provider's quota.

DMs are continuous conversations. In channels, mention the bot to engage a thread.
With `message.channels`/`message.groups` subscriptions enabled, replies in that
thread continue its session; unrelated channel traffic is ignored. Question cards
offer buttons for simple choices and text commands for more complex answers.
See the [Slack usability plan](docs/plans/slack-usability.md) for implementation
and rollout evidence, and the [runbook](docs/runbook.md) for the live connection.

## Permissions

[OpenCode configuration](control-server.ts) applies [command rules](src/permissions.ts).
Defaults include the following permissions.

- allow reads/edits inside `/workspace`, web access
- allow commands on the default list (`ls`, `cat`, `rg`, `git status\|diff\|log`, `bun test`, …)
- ask for everything else (Slack buttons or the SSE permission event)
- deny `sudo`, `rm -rf`, `git push --force`, `git reset --hard`, `.ssh`, `.env`, cloud metadata

**Allow once** covers one request. Where offered, **Always allow** saves
the displayed rules for the OpenCode project. Other matching requests in
this or later sessions may run without asking. A rejected action does not by
itself end the turn; the agent receives a failed tool result and may continue
with another approach. **Reject** can deny other requests from the same step.
Keep secrets out of any feedback message (up to 500 characters).
Use `!stop` or the cancel endpoint to request a stop. Verify interruption
and usage settlement separately. These rules are UX guardrails, not an OS or
credential isolation boundary; see [Access and trust](#access-and-trust).

## Failures and retries

If you lose a reply, check the original turn before sending another request.
An unknown charge is not zero. See [held-turn recovery](docs/runbook.md#held-turn-recovery).

A turn that ends with a transient runtime or provider failure resumes in the same
session and keeps its usage reservation. Transport errors, timeouts, `429`/`5xx`,
plugin activation, interrupted streams and container restarts are retryable:
three attempts, backed off at 5, 15 and 45 seconds, with a continuation prompt
that tells the agent to resume without repeating completed work.

Credential, balance, model-selection, content-policy and malformed-request
failures stay terminal, and an unrecognised message is terminal as well. The
failed step is fenced so only the resumed step can settle the turn. The exact
turn status and `/turns` expose `retry: { attempts, limit, nextAttemptAt,
reason, prompted }`, and `!status` reports the same.

## Settings UI

`/` is the marketing overview, server-rendered from `web/home.tsx` at build time with a small browser script that updates navigation after sign-in. `/workspace/` shows reported usage and known conversations for a connected deployment. `/settings/` includes first-run setup. Old `/onboarding/` links open that same page. `/ui-kit/` is the live component and brand gallery. The interactive pages are built from the dedicated [`@aboiteau/ui`](packages/ui/README.md) package and share one header and footer.

The kit carries the complete CHS UI set — actions, forms, navigation, overlays, data display and conversation surfaces — plus an accent system that codes settings, onboarding and gallery sections with the same brand palette. Colour is always paired with a number or written label; see [`packages/ui/README.md`](packages/ui/README.md#brand-accents).

After verifying your email, choose **Continue to Aboiteau**. Your Aboiteau
login is separate from model billing. **You can use your own API key without
an OpenCode account.** Under **Providers & API keys**, pick a provider, choose
**Add API key** and select an available model under **Model & progress**. For OpenCode services, choose
**Sign in to OpenCode** instead. The model picker reads the live OpenCode
catalogue and supports model variants. A saved key can still be refused by
the provider at first use.

Provider changes apply across the agent, independently of **Save settings**.
Runtime code can access provider credentials, so use only trusted repositories
and collaborators. Disconnect in Settings and revoke at the provider to stop
other copies. See the [provider boundaries](docs/runbook.md#agent-provider-connections).

Keep the current model to skip changing provider settings. Leave the
repository blank to start without code, or choose a GitHub HTTPS URL and a base
branch for new workspaces. Never put a token in the URL. A repository selected
in Work overrides that default for the conversation.

Choose **Open new conversation** to focus an empty request in Work. If you
edited the defaults, **Save and open conversation** waits for confirmation.
Neither action starts a checkout or submits work. Pending requests remain
available for recovery. Private repository access depends on the
[operator's configuration](docs/runbook.md#onboarding).

To work on a separate branch, choose **Set up a branch** before your first
request. Review the GitHub URL and base, keep or edit the suggested working
branch, and pin a full starting commit if the deployment supports it. **Save branch** records
the selection without fetching code, running a task or publishing. With no
pin, checkout uses the latest base commit when the first request starts.

Find the working branch or conversation key in Work and choose **Resume branch**
to reopen it, including in another signed-in browser before sending a prompt.
Work prunes inactive list entries after 30 days. If a save is uncertain, keep
the tab open and choose **Check saved branch**. Only this tab remembers
unconfirmed attempts. [Recovery steps](docs/runbook.md#prepare-and-recover-a-branch-in-work)
explain retries and conflicts. Unsent prompt drafts stay in memory.

Use `/settings/` to change those defaults, set the progress polling interval
(2–60 seconds) and toggle streaming. Under **Limits & rules**, adjust admission limits, command rules and
[Internet access](docs/runbook.md#set-workspace-internet-access) within the
operator’s bounds.

Settings uses `GET` and `PUT /api/agent/preferences` for the selected agent
within your workspace permissions. Failed saves keep the draft. If a second tab saves first, copy any edits
you need before choosing **Discard edits and reload**.

`bun run build:ui` builds React and Tailwind assets into `public/`; Wrangler runs it automatically before development and deployment. `bun run dev:ui` starts a frontend preview at `http://127.0.0.1:4173`. Set `ABOITEAU_API_ORIGIN` to proxy a running API. `bun test tests` also checks the UI kit registry, exports and theme contract.

Sane defaults:

| List | Default |
|---|---|
| allow | read-only and build commands (`ls`, `cat`, `rg`, `git status\|diff\|log`, `bun test`, …) |
| ask | `git push\|commit\|merge\|rebase`, package installs, `curl`/`wget`/`ssh`, `docker`/`kubectl`/`terraform`, `ffmpeg`, `python`/`node` |
| deny | `sudo`, `rm -rf`, `git push --force`, `git reset --hard`, `dd`, `mkfs`, `shutdown`, `reboot`, `chmod 777` |
| poll seconds | 2 |
| streaming | on |

Settings reads the selected agent’s catalogue from `GET /api/agent/models`.
The legacy operator endpoint `GET /api/models` returns its own catalogue and recommendation.

The deployment settings endpoint uses the global `Settings` Durable Object.
Namespaced conversations use their agent's Settings object. Saving bumps the
version for that scope.

```
GET  /api/settings   → current settings
PUT  /api/settings   → validate, bump version, return settings
```

Work authenticates with a session cookie. The [browser access policy](src/browser-work-scope.ts)
denies deployment settings and onboarding calls from those sessions. Use the
operator API for deployment administration and keep its bearer token out of the browser.

## Deploy (Workers Builds, no local Docker)

These instructions cover the Cloudflare deployment. Start
with a separate staging deployment. The frontend preview alone cannot run
agents. Install the [local dependencies](#local-development) before the checks.

1. Provision your own Cloudflare Workers, Containers, R2, D1 and email resources.
   Replace the account ID, origins, storage bindings, sender and both container
   image references in [wrangler.jsonc](wrangler.jsonc). The site build uses
   `APP_ORIGIN` for canonical and sharing URLs. Review optional integration settings. Point Workers Builds and the [image workflow](.github/workflows/image.yml)
   at your own resources.
2. Review [tenancy cutover](docs/runbooks/tenancy-cutover.md) for legacy data.
   Apply pending [migrations](migrations/) in order after recording a recovery point.
   Strict Slack routing needs a valid team and channel binding.
3. Set `OPERATOR_TOKEN`, `VAULT_MASTER_KEY` and `BETTER_AUTH_SECRET` in the Worker
   secret store, then mint tenant API keys ([runbook](docs/runbooks/api-keys.md)). Configure [email verification](docs/runbook.md#verify-browser-sign-up)
   and any enabled integrations.
4. Run `bun run ci:local` and `bunx --no-install wrangler deploy --dry-run`.
   Check the [release procedure](docs/runbook.md#deploy) before merging. The
   production branch triggers Workers Builds. Container images ship through
   a separate digest update.
5. Verify [readiness](docs/runbook.md#health-checks) and the intended workflow
   on the deployed revision. Retain the previous Worker version and image pair for rollback.

## Local development

[Public source, tests and build verification](tools/vendor/PROVENANCE.md) are
available for every vendored CHS package, including [Vault](https://github.com/chester-hill-solutions/vault/tree/aboiteau-75d2f81/packages/vault/src).
You can build and test locally without a CHS account or GitHub Packages token.

```sh
bun install --frozen-lockfile
bun install --cwd runtime/opencode --frozen-lockfile
bun --no-env-file --no-install scripts/portability/check.ts --install
scripts/container-dev.sh build   # Apple `container` (no Docker)
scripts/container-dev.sh run     # :4000 opencode, :4001 control, :9000 local S3
bun run test
bun run typecheck
bun run check:config   # prod/test Wrangler config drift guard
```

Apple `container` needs macOS 26+ on Apple silicon. `wrangler dev` with containers still requires a Docker-compatible engine; the script is the Docker-free path.

## Testing and measurements

- `bun run test:slack-embedded` — signed synthetic Slack events through the
  [opt-in Worker](src/slack-embedded.ts), OpenCode 2.6.4, real alarms and
  persisted restart. Miniflare intercepts all outbound requests locally.
  The default entrypoint stays native. The alternative requires an exact
  server-only `SLACK_EMBEDDED_KEY` (`tenant:<tenant>:agent:<agent>:<channel>:<thread_ts>`)
  for a fresh SQLite Conversation, agent model `aboiteau-proxy/gpt-6-luna`
  and the agent's existing managed OpenAI connection. Existing native state
  stays native. Removing the key stops selection; keep the alternative
  entrypoint to recover pinned threads. No automatic fallback or migration.
  This profile accepts thread text and plain `!stop` only. Each model turn
  starts at its own prompt, with only the read-only `slack_history` tool.
- `bun test tests` — unit/helper tests (signature, conversation keys, permissions,
  state, SSE formatting, retry/backoff, helpers, UI kit registry, settings state
  machine). `bun run test` runs these plus the qualification probes and
  `runtime/opencode` tests.
- `bun run test:workers` — integration tests in workerd (Worker surface, DO state,
  Slack signature/routing, SSE, concurrency and admission-queue regressions, a
  latency guard). See the [work register](TODO.md) for dated checkpoints.
- `bun run check:config` — fails CI when the prod and test Wrangler configs drift on bindings, exports or vars.
- `bun run coverage` — runs the Bun suite with lcov, then the Worker suite through
  Vitest V8, then reports per-module line coverage in
  `.wrangler/coverage/modules.md`. `@vitest/coverage-v8` is declared in
  devDependencies for the Worker stage. Bun and Worker engines use different
  denominators, so compare the same module and engine across revisions. Coverage
  is not part of `ci:local`; the manual CI workflow can run it on request and
  uploads the report for 14 days. See [coverage limits, telemetry checks and
  restore evidence](docs/quality-evidence.md) for current measurements and
  interpretation limits.
- `bun run check:quality` — the RatchetStrap gate
  (`@chester-hill-solutions/ratchet-strap` 0.7.3, with the profile catalogue
  vendored in `house-rules/golden.mjs`). It runs tenancy-boundary, lint,
  grader-check, stricter-type, duplication, telemetry and file-size checks. The
  package's twelve open-source defaults plus the profiles this repository
  enables (`typescript`, `react`, `web`, `ui`, `quality`, `telemetry`,
  `vault`; `ui` and `vault` are partial, and `react-router` and `release`
  are not applicable) are mapped by `tests/golden-profiles.test.ts`. Existing
  debt lives in `scripts/baselines/` and may only tighten;
  `bun run tools:*:baseline` scripts seed adoption or remove repaired debt.
  `check:telemetry` enforces the Worker telemetry contract and rejects Sentry
  references, baseline growth or an empty scan; its vendor OTel census is
  advisory. The zero-tolerance client-bundle scan is
  `bun run check:client-bundle`.
- `bun run ci:local` — the same aggregate gate CI runs: config drift, typecheck, provider-egress preflight, UI build, quality ratchets, client-bundle budget, unit tests and Worker tests.
- `bench/measure.ts` — deployed Worker/SSE/turn latency.
- `bench/container.sh` — cold start, checkpoint size/time, restore time.

Recorded local workerd measurements live in [bench/RESULTS.md](bench/RESULTS.md);
see [benchmark instructions](bench/README.md). Re-measure on your target before
relying on latency figures. The in-suite latency guard is a ceiling rather than
a target, and local p95 moves with machine load. Current test counts and dated
evidence live in the [work register](TODO.md) and
[docs/quality-evidence.md](docs/quality-evidence.md), not in this README.

### What CI covers, and what it does not

`ci:local` is the same aggregate gate CI runs: config drift, typecheck,
provider-egress preflight, UI build, quality ratchets, the client-bundle scan,
unit tests and Worker tests. GitHub CI also runs portable-boundary and offline
checks, a local [OpenCode patch and restart
rehearsal](scripts/repository-runtime/README.md) with a scripted provider, and
browser smokes covering first-run setup, agent settings, Chat, Work branches and
review, publication, objectives and related journeys. The Linux
`container-smoke` job builds the image, runs `scripts/smoke-container.sh`
(readiness, configure, local S3, OpenCode proxy, checkpoint round-trip,
credential denials), verifies scoped provider access, checks upgrade/rollback,
kills a sandbox during a synthetic model request, restores a commit through the
offline checker and checks an approved project cache with networking disabled.
A separate `container-handoff` job restores a synthetic checkpoint on a fresh
Linux runner only when the optional `native_handoff` workflow input is enabled;
it is not part of ordinary pull-request checks.

Not covered: a real model turn, live provider quality, billed cost, live Slack
or access policy, live Cloudflare egress interception, Durable Object placement
and cross-region behaviour. Those need a deployed environment and credentials;
`bench/measure.ts` measures them, and it is not part of `ci:local`. See the
[test layers](docs/testing.md) and
[release gates](docs/roadmap.md#current-gate-ledger).

The provider-egress prototype has an offline gate:
`bun run qualification:provider-egress`. Its [fixed native fixture](scripts/provider-egress-qualification/README.md)
uses a fresh namespace and synthetic upstream to test scoped HTTP/SSE forwarding
with public internet disabled. Production provisioning, credential migration and
Git/package egress remain gated in R1-7a/R1-7.

## Roadmap

[Contributor rules](AGENTS.md) · [Live work register](TODO.md)

[Accountable delegation](docs/roadmap.md#accountable-delegation) means you
can explain what you authorized, what happened, what it cost and why you
accepted or refused the result. Changing hosts or execution engines should
preserve those permissions, history, costs and evidence. That portability
isn’t available today.
See the [delivery order](docs/roadmap.md#product-work-order) and
[standalone Linux direction](docs/sovereignty-exit-map.md#governing-rule).

The [document index](docs/roadmap.md#document-index) links supporting designs
and evidence. Operating notes (deploy, health, first turn, failures, rollback) are in
[docs/runbook.md](docs/runbook.md); [secret requests](docs/secret-requests.md)
describe one-time credential entry outside the conversation;
the test layers are in [docs/testing.md](docs/testing.md).

## Limits and open work

- **Trusted repositories and collaborators only.** The agent runs as a trusted
  collaborator, not in a sandbox for untrusted code: repository-controlled code
  can reach provider credentials available to its turn. **G1 (safe execution
  boundary) and the related release gates remain OPEN**; permission rules are
  UX guardrails, not OS or credential isolation. The
  [release gates](docs/roadmap.md#current-gate-ledger) track credential
  isolation, tenant limits and upgrade recovery.
- **Coding acceptance is still being tested.** [Synthetic exercises](docs/roadmap.md#product-work-order)
  cover recovering the original coding revision after a lost reply and an
  independent reviewer accepting or refusing a result against saved criteria.
  These are not shipped workflows. [Saved-goal review](docs/objectives.md)
  applies to an eligible text response.
- **CI uses synthetic provider traffic.**
  CI cannot establish live provider quality, billed cost, live Slack access,
  Durable Object placement or production egress. `bench/measure.ts` measures a
  deployed environment and is not part of `ci:local`.
- **Checkpoint loss window.** Checkpoints follow settled turns. A crash can
  lose changes made since the last successful checkpoint; recovery is operator
  driven. See [held-turn recovery](docs/runbook.md#held-turn-recovery).
- **One container per conversation.** Each agent’s `maxContainers` limit
  defaults to two. Additional conversations wait for capacity. The reply pump
  uses a warm event stream while the container is up, with a 2s alarm poll as
  fallback.
- **Single region.** A conversation is one Durable Object at one location.
  Aboiteau has no application-level read replica or cross-region failover. Test
  restores before relying on the deployment for critical work.
- **GitHub only.** Binding, review, patch export and publication are GitHub;
  there is no GitLab or Bitbucket adapter. Private checkout requires
  [separate access](docs/runbook.md#workspace-default-and-github-access), and
  the workspace owner manages per-agent GitHub connections with metadata-only
  access.
- **Slack authority is channel membership, and open until you close it.**
  Unless `SLACK_ALLOWED_USERS`, `SLACK_ALLOWED_CHANNELS` or `SLACK_TEAM_ID` are
  set, any member of any channel the bot joins can start or steer work and
  spend that agent’s budget. Approvals use the same membership check; the bot’s
  own Slack permissions bound what it can read. Set the allowlists on any
  deployment wider than one channel (see `src/slack-auth.ts`).
- **Quality gates ratchet; they do not clean.** `check:quality` fails new debt
  but tolerates debt already recorded in `scripts/baselines/`; baselines may
  only tighten. `check:telemetry` enforces the Worker telemetry contract and
  rejects Sentry references, baseline growth or an empty scan; its vendor OTel
  census is advisory. Current baseline counts live in `scripts/baselines/`
  rather than in this README.
- **Coverage is measured, not gated.** `bun run coverage` runs both the Bun and
  Worker suites using the declared `@vitest/coverage-v8` devDependency and
  reports per-module line coverage. `ci:local` does not include coverage; the
  manual CI workflow can run it on request. Bun and Worker coverage engines use
  different denominators, so compare the same module and engine across
  revisions.
- **Native qualification is separate.** Native workspace storage, provider
  egress and restore are qualified by Linux CI jobs and `qualification:*`
  scripts, not by `bun run test`.
- **Independent verification** across harnesses and self-hosted Linux
  deployment remain [roadmap work](docs/roadmap.md#accountable-delegation).
- Channel-level engagement (`!leave`) lives in the Slack adapter and is not
  ported.
- Uploads and clip rendering are deferred; `slack_upload_file` lives in the
  container-side plugin.

## License

[MIT](LICENSE) © Chester Hill Solutions
