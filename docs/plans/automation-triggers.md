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
