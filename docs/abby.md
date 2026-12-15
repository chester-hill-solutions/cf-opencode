# Abby — Code Review

Abby helps an engineering manager triage new Worker authorization and observability gaps. You can inspect a commit locally without an Aboiteau account, hook, provider or network connection. A separate, explicit command can queue a text review in one dedicated Aboiteau Work conversation.

## Check one commit

Use a trusted checkout with the project's frozen dependencies installed. From its root, run these commands.

```sh
bun --no-env-file --no-install scripts/abby/main.ts check
bun --no-env-file --no-install scripts/abby/main.ts list
```

`check` uses HEAD. Supply a full commit SHA to review another revision. Each result shows a file and line, owner, confidence, reason, suggested fix and test. A **parent** location points to a removed call in the first parent. The list shows up to ten pending commits. Run `check <sha>` to inspect a particular report again, including one already submitted.

The scanner compares committed `src/**/*.ts` blobs against the first parent or an empty tree at the root. It skips declarations and tests. It compares occurrences within each file, so moving existing lines or adding a comment does not normally create new work. There are three sources of evidence.

- The [tenant guard](../scripts/check-tenancy-boundaries.ts) identifies new escapes to legacy scope. The [Worker contract](../scripts/lib/worker-telemetry.mjs) identifies required spans or lifecycle events that disappeared. Protected shared API middleware calls also have removal checks.
- New direct return calls in `apiRoute` outside `withApiAccess` need a review of their independent authentication. Signed webhooks, for example, can be legitimate.
- Exported functions with `Request` and `Env` parameters and literal mutation method comparisons are checked for local guard and tracing calls. These are hints. A caller can already authorize a request or record an event. A present call can be ineffective. Wrappers, indirect dispatch, individual branches, method tables, moved files and renamed symbols may be missed or flagged in error.

Review the diff before assigning work. Check for a denied request with no side effects. Verify failure telemetry without logging prompts, credentials or exception content. Use the [regular gates](quality-evidence.md) for enforcement. Abby neither edits quality baselines nor diagnoses live OTel delivery.

## Opt in to local checks on commit

Run this once from a trusted, reviewed revision on macOS or Linux with Bun and Git installed.

```sh
bun --no-env-file --no-install scripts/abby/main.ts install
```

This installs a **post-commit** hook and a bundled scanner under this repository's common Git hooks directory. Linked worktrees share the hook and queue. The installer refuses a custom hooks path, another post-commit hook or a previous bundle. Keep existing hook policies intact and use the manual check if needed. No global Git configuration, scheduled job or CI submission is involved.

The hook runs the installed code with a cleared environment, reads local Git objects and never runs code from the changed revision. It cannot veto a commit. Missing history, unsupported paths, over 32 changed source files, a blob or metadata exceeding 256 KiB, or over 100 candidates can leave the check incomplete. Run the regular gates and inspect the diff if the check reports failure. Pulling or fetching commits does not run the hook.

Findings live under `$(git rev-parse --git-common-dir)/abby/v1/` as one private JSON file per flagged commit. The record has locations and rule IDs, without source text, commit message or credentials. The queue persists locally until removed. Protect it like the repository. To uninstall or upgrade, inspect the common hooks directory and move aside only Abby's `post-commit` and `abby-local.mjs`. Reinstall from a reviewed revision after changing rules. Keep receipts when upgrading.

## Optional one-shot review in Work

1. In an authorized Aboiteau workspace choose a dedicated, low-cost agent. Before starting, restrict its tools and Internet access, remove repository or external credentials and set a positive daily budget. A text request for no tools is advisory. The agent's actual settings govern operations. A daily reservation limit is separate from a provider billing ceiling.
2. Open a **new** Work conversation for this reviewer. Use the verified agent's tenant and agent IDs with a fresh `work-<UUID v4>` suffix, as in [Work](../web/workspace/app.tsx). Keep this key for Abby alone. The first queued order creates the conversation. Never reuse an unrelated thread or guess an agent. No existing agent is renamed.
3. In a trusted local shell supply the following settings. Do not place an operator credential or tenant key in Git, a hook, a PR workflow or a shell argument. Use a secret manager. The tenant key only needs read/submit for Abby's dedicated conversation; the operator token reads the agent budget route. Only use a reviewed checkout, and do not run this command in a checkout containing untrusted changes.

| Setting | Required value |
| --- | --- |
| `CF_OPENCODE_URL` | Exact HTTPS origin of your verified deployment, without a trailing slash |
| `ABOITEAU_API_KEY` | Tenant API key (`ska_v1_...`) with `conversations:submit` for Abby's conversation |
| `OPERATOR_TOKEN` | Operator credential used only to read the agent budget route |
| `ABBY_CONVERSATION` | Dedicated `tenant:<tenantID>:agent:<agentID>:work-<UUID v4>` key |
| `ABBY_MODEL` | An enabled `openai/gpt-6-luna` or `opencode/deepseek-v4.1-flash` |
| `ABBY_MAX_DAILY_USD` | Positive maximum acceptable agent daily budget in USD |

After reviewing the local report, submit one approved commit by its full SHA.

```sh
bun --no-env-file --no-install scripts/abby/main.ts submit "$sha"
```

This reads the [agent budget](runbook.md#usage-and-budget) and verifies both IDs and the effective daily limit before using the same queued message contract as the [CLI](../tools/cli/client.ts). No settings change. The check cannot prevent a concurrent policy change. Without a verified target, model, budget and authorization, stay local. The command refuses CI environments marked by `CI` or `GITHUB_ACTIONS`.

The order sends only fixed instructions, ordinal IDs, rule names, reasons and confidence for the first six candidates. Use their order in the local report to match the reply. Review additional candidates locally. The Work turn receives no diff, filenames, commit message, SHA or untrusted instructions. A digest of the project, check version and commit identifies the request. The reply remains in Work under the returned link and normal Work retention. The engineering manager checks each proposal before assigning any change. Abby never answers permission prompts or applies fixes.

A `.turn` receipt means Work acknowledged the order. It does not certify completion. An `.intent` without a receipt means delivery may be uncertain. Check the dedicated conversation first. If necessary, rerun the same command with identical settings within one hour. The same idempotency key and order are used. A changed destination, model or order is refused. After an hour reconcile in Work. Keep these local files to avoid accidental duplicate submissions.
