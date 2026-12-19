# User-controlled automation triggers

Agent management shipped in #314. Each saved Work automation owns a task, workspace profile, repository binding, revision, execution policy, result destination and run history. Changes must preserve these boundaries and the existing queue. The automation engineering team owns delivery and release. The experience team owns Work, Settings and browser verification.

## Schedule

1. Preserve v1 records and the selected weekday planner checkpoint in commit 4be9e79. Extend that planner with five-field cron, daily and weekday presets, an IANA time zone and three future occurrences. Use the existing Durable Object alarm. No deployment scheduling changes are required.
2. Track the last processed local minute for cron and retain the local date cursor for daily rules. Skip nonexistent clock times and use the first repeated minute only. Catch up once or skip the latest missed time after the existing grace period. Serialize overlapping work through the same bounded conversation queue. Record rejected and skipped admissions. Verify activation boundaries, retries, stale revisions, cold alarms, repeated hours, gaps, and no-op updates.
3. Keep a master pause for the action and separate enablement for each trigger. Make the next runs and any active trigger visible before saving. Ship when Worker, planner, browser and CI checks pass.

## Webhook

1. Provision a scoped endpoint only on an explicit owner action. Bind to the verified owner, active workspace, agent, conversation, automation and current profile and repository. Support rotation, revocation, pause, and offline sample validation. Recheck authority on delivery.
2. Require a signed, timestamped and bounded JSON request with a stable delivery identifier, rate limit and replay protection. Accept an exact event filter and user-selected scalar fields as untrusted data. The sender cannot select workspaces, tasks, tools or credentials. Preserve existing authenticated GitHub and ticket integrations.
3. Record accepted, skipped and failed attempts through the same queue and history with durable duplicate suppression. Exercise malformed bodies, retries, concurrent deliveries and stale credentials with synthetic sources only. No production webhook or real automation is enabled by this work.

## Follow-through

Retain explicit free manual naming and user-initiated suggestions. Restrict model choice to available low-cost options with payer, quota and budget visibility. Preserve existing paid limits. Assess opt-in sandboxed checks before model execution separately, with no code from webhook bodies. Keep deployment and live provider actions outside the verification plan.

## Preflight design after trigger delivery

Both triggers can save work before inference. Today the webhook event filter and field checks make a deterministic decision before any turn exists. For scheduled work, a useful next option is **Only run when the base branch changes**. The design below is a proposal. The scheduler currently submits the saved task for each eligible time.

- Require a verified repository binding. Use the already authorized remote-head reader against the exact saved repository and branch. Keep network reads outside the storage transaction and pass no provider key, repository credential, or raw event to a script.
- Save a pending decision keyed by the rule ID, revision, profile, repository binding and occurrence. A cron occurrence uses its local minute. A webhook uses its delivery ID. A manual run uses its request UUID. On restart, retry unfinished reads and reuse committed outcomes.
- Compare the observed commit to the last successfully completed run for that binding. Under the admission lock, revalidate the rule, trigger, grant and scope. Commit the skip reason or one queue admission alongside the cursor and replay receipt. Fail closed on uncertain authority or unavailable data. Preserve the existing approval and budget checks at dispatch.
- Introduce programmable checks only after a fixed check proves useful. Evaluate the pinned [OpenCode executor](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/codemode/src/codemode/codemode.ts) in isolation with approved programs, read-only facts, no network, no secrets and explicit CPU, memory and output limits. Accept a decision and bounded explanation only. Test termination, replay, scope changes and crash recovery before enabling the option.
