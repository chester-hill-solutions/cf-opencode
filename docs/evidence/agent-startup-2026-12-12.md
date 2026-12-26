# What an agent sees at startup

The [native runtime plugin](../../runtime/opencode/startup/server.ts) adds a short system brief to the current OpenCode model request. It uses the latest user message's host metadata and the tools offered on that step. The user's text, files, work order, queue receipts and operation ID stay intact. This applies to the native conversation runtime in the candidate container. Model-only proxy traffic bypasses the agent. The embedded Workerd experiments have their own plugin configuration.

## What goes into the brief

- **Task** — Work/API, Slack, signed webhook, automation or a retry. Webhook ownership selects additional guidance for untrusted event data. Manual automation runs and scheduled runs share the same guidance for unattended work. A delegated branch carries additional scope guidance.
- **Workspace** — Repository binding status, earlier assistant context, pending or recorded checkpoints and any restore recorded for this turn. A checkpoint receipt alone never implies that files were restored.
- **Limits** — Internet mode at dispatch when verified for an agent, whether daily spending is capped, and the host's stall threshold. These are snapshots. Remaining money and time are unknown.
- **Tools** — Known binaries located on PATH without running them, guidance for direct tools and OpenCode's native Code Mode catalog, and scoped actions selected from the current request. A tool listing grants no authority.
- **Boundaries** — How to handle approval, blocked work, secret entry, destructive operations and external publication. Decisions remain in the existing command, permission, workspace and egress controls.

The [host](../../src/conversation/startup-context.ts) reuses readiness data under the runtime gate. It binds facts to the exact session and dispatch reservation. No extra network call is needed. The metadata deliberately excludes URLs, identifiers, model and credential values, user text, actual hostname expressions and arbitrary shell patterns. The renderer maps fixed enums and booleans to known phrases. It skips unrecognized facts and reports unknown Internet policy if context disappears during steering or compaction. Hostnames, files and grants can change after the snapshot.

## First-request inventory

Run `bun test tests/startup-request.test.ts tests/startup-context.test.ts` after installing both lockfiles. The synthetic streaming provider measures the first model request with the pinned OpenCode 2.4.2 server. It uses private temporary storage, a loopback listener and no external model or account. The test checks the direct names, the native Code Mode catalog, the generated brief and secret markers.

| Local fixture | Direct tools | Observed inventory |
| --- | ---: | --- |
| Ordinary | 11 | edit, execute, glob, grep, question, read, shell, skill, webfetch, websearch, write |
| Scoped agent and feedback | 19 | Ordinary plus aboiteau_capabilities, commit_workspace, post_code_chat, publish_issue_triage, publish_workspace, report_harness_feedback, request_credential and use_credential |
| Experimental full Code Mode | 3 | execute, question, skill |

These counts describe the test profiles. The temporary directory omits the `/workspace`-only repository_inspect tool. Provider choices, MCP connections, workspace status and agent permissions can also change the inventory. The experimental flag stays off in the shipped defaults. Reducing the direct list further needs evidence that scoped approvals, capability checks and task results survive the change.

The pinned loader rejects configured absolute file paths and resolves `server.ts` from each plugin directory. This supersedes the [older loader observation](runtime-plugin-paths-2026-11-24.md). The tests verify both directory resolution and a nonempty live fixture catalog. The candidate image requires the normal image review and rollout before hosted agents receive this behavior.

## One agent per workspace turn

The [workspace runtime](../../runtime/opencode/options.ts) enforces zero native child depth on every start. The [host permission rules](../../src/permissions.ts) deny the native `subagent` action and the plugin removes that tool. It removes pinned delegation guidance from the initial system template, including Muse's instruction to proactively split work. These checks also apply to automated and restored workspace turns. Separate user-authorized Work branches continue through the host's scoped grants. A prompt, repository instruction or ordinary command approval cannot grant a native child.

The native scheduler remains available. A model can create a reminder for the current session. The plugin refuses to create prompts targeting another session. The native schema still describes child targets, but the runtime checks depth at creation and dispatch. A stored child-target timer or a Code Mode action sending to a child pauses with a failed outcome when that check runs. To continue, use a prompt in the originating session or request a separate authorized branch. Existing timers targeting an already-created session are left intact. Aboiteau schedules and webhooks continue through the host queue.

The [loopback fixture](../../tests/startup-request.test.ts) supplies an unsolicited native tool call, restarts over the same database with permissive project settings, checks a retained owner timer and observes a child-target Code Mode send fail when it fires. It also verifies the scheduler accepts an owner prompt and rejects a sibling session under full Code Mode. These controls cover host-managed model tools. Trusted shell access, local plugins and separate SDK clients still require their own trust boundaries.

## Follow-up for settings and preflight

A settings preview can render the same fixed statements from the authenticated workspace policy. Keep machine-specific facts unknown until the running host can confirm them. For preflight, evaluate one requested action against current scope and policy, return an approval path or a safe blocker, and recheck at execution. A preview must never start a container, expose secrets, or mint a grant.
