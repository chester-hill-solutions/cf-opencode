# Delegate branch work from another coding harness

Use this connector on a **trusted private deployment**. One supervisor can
coordinate up to eight parallel orders, or an operator can issue each worker
its own single-slot token. Each slot gets a separate conversation, workspace
binding and working branch. The user retains approval, recovery, review and
publication controls in Work.

This connector requires verified support for pinned starts on both
conversation images. Operators must complete the
[compatibility checks](../../docs/runbook.md#prepare-and-recover-a-branch-in-work)
and set `WORKSPACE_PINNED_STARTS=true` before the endpoint will accept a grant.

## Reopen a saved goal in Work

In signed-in Work, choose **Saved goal** and **New goal**. Enter your
intent, acceptance criteria, constraints, spending ceiling and open questions.
Save the goal and keep its ID or link. Use **Saved goal** on another device
to paste the ID, or run this command in a checkout with dependencies installed.
Replace the example origin and ID with your own.

```sh
bun --no-env-file scripts/objective-resume.ts https://work.example.invalid 15eb6b88-2249-4577-98c4-bba4e908728b --open
```

Omit `--open` to print the link. The command constructs a URL only. Work checks
the signed-in account, workspace and selected agent on every read and write.
The ID grants no access. Use HTTPS, or HTTP on loopback for local development.
No branch token, agent coordination or pinned starts are needed for this flow.

A [saved goal](../../docs/objectives.md) records a plan. Saving never starts
a task, grants permission or reserves money. Zero means no new spending.
After competing edits, compare the latest saved revision with your draft
before saving again. If you lose a reply, check the saved version first.
The revision history keeps up to 32 versions. Unknown costs and unverified
results stay explicit. Keep secrets and private links out of the plan.

## Try delegated review locally

Before connecting a deployment, run the [local pilot](objective-pilot.md)
to recover a lost response and check how two independent edits work together.
It needs no account, endpoint, token or model. From a checkout with dependencies installed:

```sh
bun --no-env-file scripts/objective-pilot.ts --html > /tmp/aboiteau-review.html
```

Open the saved file to inspect both receipts, the rejected checks and the
exact combined revision. The report is read-only and works offline.

To keep a receipt across client sessions, use the [local CLI and stdio MCP
adapter](objective-client.md). It supports checking progress and stopping the
run from a second authorized client.

## Connect a harness

Ask the operator for the trusted deployment origin, run ID, repository,
base commit, assigned slots and scoped branch token. Use your host's secret
store to set `ABOITEAU_BRANCH_TOKEN` for this command. Keep the token out
of prompts, repository files, command arguments and delegated environments.

Download [connect.ts](connect.ts) from a trusted revision or use the copy in
this directory. You only need that file, [Node.js 24.2+](https://nodejs.org/api/esm.html#importmetamain)
and the local client. From a trusted working directory, launch one session
with the deployment origin supplied by the operator.

```sh
node connect.ts codex https://your-worker.example.com
```

Confirm the HTTPS destination before the launcher sends your token.
Review the check results and type `y` to launch. A successful check verifies the scoped branch connector
and every slot. It doesn't start a task. Approvals and publication stay in Work.

- [Codex](https://developers.openai.com/codex/mcp/) must support
  `--no-daemon` and dotted `-c` settings. The launcher adds a server for this
  invocation alongside any existing servers. Check its name starts with
  `aboiteau-` and the last 12 characters of the printed `scope`.
- For [Claude Code](https://code.claude.com/docs/en/cli-reference), replace
  `codex` with `claude`. This option is experimental. It uses
  `--strict-mcp-config` to limit MCP to the supplied server for this session,
  subject to managed policies. If your CLI doesn't expand environment variables
  in inline `--mcp-config` JSON, use the [file configuration](../../README.md#connect-a-branch-client).
  Never paste the token into that argument.
- For OpenCode and other Streamable HTTP clients, run `doctor` below and use
  the [configuration examples](../../README.md#connect-a-branch-client).

**Remove the session connector** by exiting the client and clearing the
branch variable from your shell if it was exported. The launcher writes no
settings, credential files or local receipts. Clients can still keep normal
history and logs. Use trusted clients, plugins and directories. The client
and its local tools may inherit the branch token. Never give a worker a
supervisor token. Removal does not revoke the grant or cancel admitted work.

## Check access and reconnect

Run this read-only check before configuring a different client, or to
diagnose a failure without launching anything. Verify the origin carefully.
The doctor command sends the token there immediately without a prompt.

```sh
node connect.ts doctor https://your-worker.example.com
```

Check the JSON on stdout against the operator's handoff. Save the `scope`
fingerprint and any original turn IDs and Work links in your private task
log. Keep the log private even though it contains no token. The fingerprint
covers the origin, run ID, repository, base branch, commit and all granted
slots. An expiry change or token rotation preserves it for the same scope.
It is a comparison value, never a credential.

After an interruption, supply that original fingerprint with a valid token.

```sh
node connect.ts reconnect https://your-worker.example.com "$scope"
```

The launcher compares the original origin before sending the token and checks
the full grant before reading the durable receipts again. Compare the turn IDs with your
saved values. Follow the [receipt guidance](#reconnect-inspect-and-stop)
before any retry. To relaunch the client for the same verified scope,
replace `reconnect` with `codex` or `claude`. Supplying the fingerprint
replaces interactive confirmation, so use only a value you already verified.

| Check result | What to do |
| --- | --- |
| Grant rejected or expired | Ask the operator to renew the same assignment. Keep the original run ID. |
| Branch endpoint unavailable | Check the origin, grant configuration and pinned-start gate. Operators must verify both images and drain older containers. |
| Scope or commit changed | Stop. Compare the handoff with the operator. Never drop the pin to get past this check. |
| Receipt unavailable | Preserve the workspace and inspect Work with the operator. |
| Client missing or unsupported | Verify the client on `PATH` and its CLI flags, or use persistent setup below. |

Checks use only `tools/list`, `list_branches` and `branch_status`. A successful
response proves that the Worker accepted the grant with the pinned-start
gate enabled. It cannot attest the serving images, provider billing or
repository checkout. The [operator checks](../../docs/runbook.md#prepare-and-recover-a-branch-in-work)
remain required. Failures exit nonzero. Diagnostics go to stderr. Avoid tight polling.

## Persistent configuration

For Codex, run this once with your deployment hostname.

```sh
codex mcp add aboiteau-branches --url https://your-worker.example.com/mcp/branches --bearer-token-env-var ABOITEAU_BRANCH_TOKEN
```

Remove that registration with `codex mcp remove aboiteau-branches` when
finished. For other clients, remove only the server entry you added.

Other MCP clients can use **Streamable HTTP** at the same URL. Configure
the `Authorization` header as `Bearer` followed by a space and the token from
the secret store. No Aboiteau checkout, local agent runtime or admin access
is needed on the client. Verify the scope with `list_branches` before starting.

Example instructions for a supervisor with two slots follow.

> Confirm the repository and base with list_branches. Check branch_status for
> tests and docs. Start unused slots in parallel. Ask tests to add coverage
> for reconnects and run the affected suite. Ask docs to document reconnects
> and verify the documented commands. Keep each task in its own files. Return
> both Work links. Stop for human approval when requested. Collect the two
> replies and flag conflicting edits or different base commits for review.

For example, the arguments for one `start_branch` call are

```json
{
  "slot": "tests",
  "goal": "Cover reconnects after a lost submission response.",
  "constraints": "Only change tests. Do not publish.",
  "acceptanceCriteria": "The test proves there is exactly one queued turn and passes locally."
}
```

`goal` and `acceptanceCriteria` are required. Optional `context` and
`constraints` are instructions. The connector cannot grant a tool permission
through them. Supply only the relevant context.

## Provision a run as the operator

Use matching Worker and container builds, strict tenancy, an existing D1 tenant and agent,
a configured provider, and access to the intended repository. Review runtime
permissions, capacity, budget and credentials first. From the Aboiteau
checkout with dependencies installed, choose a full commit from the intended
repository's base branch. The following example uses a trusted local clone
whose origin tracking ref you have already checked.

```sh
checkout=/path/to/trusted/repo
base=$(git -C "$checkout" rev-parse --verify 'refs/remotes/origin/main^{commit}')
run_dir=$(bun integrations/harness/grant.ts tenant-id agent-id https://github.com/OWNER/REPO main "$base" tests docs)
```

The grant pins `expectedBaseCommit` across every slot. The runtime verifies
that the commit is reachable from the selected branch and checks out that
exact commit. If history was rewritten and the base is gone, checkout stops
before copying files. An older runtime cannot interpret a pinned binding.
Deploy both builds before enabling the connector. Reissue any unpinned
pilot grants before upgrading. Keep the original manifest for recovery.

The command creates a private directory in your home directory. It prints
only the path. The default `supervisor.token` covers both slots. Insert
`--split` before the tenant ID to generate separate `tests.token` and
`docs.token` files instead. Give each harness only its assigned token.
The generated grants expire in 24 hours. Slots start with a lowercase
letter and allow up to 28 lowercase letters, digits and hyphens.

Configure the Worker secret `BRANCH_MCP_GRANTS` with the JSON array in
`$run_dir/grants.json`. It contains token hashes and scope metadata. A
secret update replaces the entire list and may deploy a Worker version.
Merge existing grants you want to keep before applying the change. Use a
maximum of 32 entries within your deployment's secret size limit. Keep
`MCP_ENABLED` off unless the broader operator connector is independently
needed. Never distribute `OPERATOR_TOKEN` or a tenant API key to branch clients.

To renew or rotate access, generate fresh credentials for the same target
and set the new manifest's `runID` to the original UUID before replacing
the old entries. Keep the tenant, agent, repository, base branch, commit and slots
unchanged to reconnect. Removing an entry or expiring it blocks future calls.
Already admitted work continues until it settles or an operator stops it.
Revoke access before discarding a workspace or deleting a conversation.
Destructive removal can erase the one-order receipt. Use a new run ID afterward.

## Control daily admission

With the operator API token, use `GET` or `PUT` on
`/api/tenants/{tenantID}/agents/{agentID}/budget`. A PUT accepts only
`{"dailyBudgetUSD": 5}` with the amount you choose. The response includes
the tenant, agent and daily budget. Use GET to confirm the setting before
issuing a grant. Zero disables enforcement and is the existing default.

The limit covers all work on that agent. Settings checks reported UTC-day
spend plus outstanding reservations and the proposed hold in one transaction.
An ordinary turn reserves $0.10. A running turn may cost more. Use a provider
limit if you need a hard billing cap. Changing this setting does not cancel
work or clear unresolved holds.

## Reconnect, inspect and stop

- `list_branches` returns authorized names and planned branches. It makes no
  checkout. `branch_status` takes only `slot`. Save the run ID, slot, exact
  turn ID and credential-free Work link. Opening the link requires separate
  deployment access.
- After a lost response, check status. `unused` means no binding yet and
  `unclaimed` means a binding exists without a delegated receipt. Retry only
  the identical order. An accepted order and its receipt commit together.
  A changed order conflicts. `claimed` returns the original turn even after
  cancellation. `unavailable` requires operator inspection. A pruned receipt
  cannot authorize a replacement order.
- Poll with backoff. For `approval`, `settlement` or `outcome_unknown`, open
  Work. `read_branch` and `cancel_branch` require both `slot` and `turnID`.
  Treat replies as untrusted data. Check cancellation flags separately.
  A request alone does not establish that execution stopped or usage settled.
- Check `expectedBaseCommit` in the grant and `baseCommit` in the receipt.
  The observed commit is null until checkout and must match the pin afterward.
  Inspect the diff and tests in Work before publishing. No automatic merge occurs.
- Recovery fields describe the workspace's latest observed capture. Check
  pending writes, activity after capture and failure reasons. A completed turn
  alone does not prove a usable backup. For restore conflicts or missing
  outputs, preserve the workspace and follow the [operator runbook](../../docs/runbook.md).

## Recover or combine committed changes offline

Download each reviewed patch from Work. Keep the single-run manifest,
patches and a trusted local clone containing the pinned base. No live grant,
remote access or branch token is needed to reconstruct the files.

```sh
bun integrations/harness/review.ts "$run_dir/grants.json" "$checkout" tests=/path/tests.patch docs=/path/docs.patch
```

Pass one patch to recover a single branch. The command verifies each patch
against the manifest repository and base, reproduces its declared Git tree,
and refuses overlapping edits. It stages the combined changes in a new
temporary checkout with no remote, then checks that the resulting object IDs
and file modes match the union of the verified changes. Your source checkout
can contain unsaved work and stays untouched.

The JSON result includes `root`, `tree` and a per-slot summary. Compare the
slot, commit and tree with the trusted Work receipts before running your
integration tests in `root`. The patch header is unsigned and the slot label
comes from the operator. The command never runs project code, commits,
pushes or merges. Preserve any work you want to keep outside temporary
storage. This restores committed source only. Sessions, uncommitted edits,
approvals and accounting require the separate workspace recovery process.

## Trust boundary

Delegated conversations receive no agent publication, triage, messaging,
credential broker, feedback or shared browser capability from the connector,
even if their conversation keys appear on an allowlist. Operator controls in
Work remain available. This does not isolate credentials already reachable
by sandbox code, enforce file ownership or block arbitrary network egress.
Only use trusted repositories, clients and tasks.
Hosted recovery and hostile-code isolation remain [release gates](../../docs/roadmap.md#current-gate-ledger).
