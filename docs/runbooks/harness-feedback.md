# Harness feedback

`report_harness_feedback` lets an opted-in OpenCode agent file a short report about an Aboiteau harness bug, workflow problem, or improvement. The tool takes a category, title, and description and returns a GitHub issue link. Use synthetic examples and include the expected and observed behaviour.

## Check capability before dispatch

Ask the passive preflight route before delegating a job that requires harness
feedback:

```sh
bun scripts/workspace-preflight.ts \
  --url https://your-aboiteau-service.example \
  --conversation channel:thread \
  --json
```

`feedback.reporting` is `available` only when the reporter gate is fully
configured for that conversation key. `repository.head` and
`repository.branch` identify the inspected checkout so the operator can tie a
later report to the same revision. If `feedback.reporting` is `unavailable`:

- Use `feedback.supervisor` as the fallback. POST the sanitized report to
  `/api/harness-feedback/report` with the report token. A confirmed write
  returns the `issue.url` receipt; an unconfirmed write returns the durable
  `reference` for reconciliation.
- Or follow `feedback.optIn`: add the exact conversation key to
  `HARNESS_FEEDBACK_REPORTERS` and supply any listed missing configuration
  variables before the next runtime start.

This is a presence-only check. It proves what the current Worker configuration
would inject for the key. It does not prove that a running session loaded the
tool, that GitHub accepted a report, or that the checkout did not change after
inspection. Verify the actual tool call or receipt before relying on it.

The issue starts with `harness-feedback`. A repository collaborator can apply `feedback-ready` to ask the feedback agent to investigate. Aboiteau verifies the signed event and checks that the issue is still open with both labels and that its title and body match what the collaborator approved.

OpenCode selects the `harness-feedback` agent in a dedicated Work conversation for each issue. It uses built-in read, grep and glob to inspect the checkout and built-in editing tools for justified changes. It records checks that need shell execution for Review. For duplicates, incomplete reports, and product decisions, it explains what it found in the Work reply. The operator owns publication and issue closure.

## Check delegated Work and record feedback

Keep a receipt for every delegated turn with its conversation key, exact turn ID,
last check time, status, any blocking input and its feedback outcome. Check the
receipt after dispatch and use bounded `status` or `wait` calls to follow active
work. Check questions when a turn appears to be running without progress. Report
the pending decision to the operator. After completion, read the retained reply
and record whether it was available.

Record feedback for every checked turn. For observed friction, write a short
reproduction and expected behavior. Use the harness feedback tool when the
runtime has that capability. If the defect already has an issue, attach a
separate sanitized report for the turn and keep its comment link with the
private receipt. For a clean run, record what worked in the receipt. Keep
credentials, private task content and internal execution identifiers in the
private receipt.

For a structured `repository_inspect` question, choose
`allow_repository_inspection` to cover eligible reads, listings and literal
searches for the current bound turn. Use the exact `--turn` and `--question`
values with `bun run cli -- answer`. The grant expires at turn end or after
30 minutes and records the request type, checkout-relative path and decision
acknowledgement. For an older pending shell request, `use_repository_tools`
asks the agent to retry through structured tools and leaves the shell command
unexecuted. Existing one-time decisions are also available.

## Enable on an isolated deployment

Use `cf` to configure the candidate Worker and deploy the matching OpenCode image. Set the following values on that deployment.

| Name | Value |
| --- | --- |
| `HARNESS_FEEDBACK_REPOSITORY` | The destination and feedback agent's checkout in `owner/repo` form. Use a dedicated fixture first. |
| `HARNESS_FEEDBACK_BASE_BRANCH` | The feedback agent's base branch. Defaults to `main`. |
| `HARNESS_FEEDBACK_ORIGIN` | The isolated Worker's HTTPS origin. |
| `HARNESS_FEEDBACK_REPORTERS` | Comma-separated exact Work conversation keys that get the tool on runtime startup. |
| `HARNESS_FEEDBACK_GITHUB_TOKEN` | A secret scoped to the destination repository with Issues read and write. |
| `HARNESS_FEEDBACK_PUBLIC_ISSUE_READ` | Set to `1` to let a webhook verify public issues through GitHub's unauthenticated read API. Filing reports still requires the repository-scoped Issues token. |
| `HARNESS_FEEDBACK_REPORT_TOKEN` | A distinct random URL-safe secret of at least 32 characters. Opted-in runtimes receive this capability for filing reports. |
| `HARNESS_FEEDBACK_WEBHOOK_SECRET` | A separate random secret of at least 32 characters shared with the GitHub webhook. |

Enable Issues on the fixture and create the `harness-feedback` and `feedback-ready` labels. Add an active `application/json` repository webhook for **Issues** events at `<Worker origin>/api/webhooks/harness-feedback`, then check that the signed ping receives a 204. A private fixture also needs its usual repository read credential connected through onboarding so Work can clone it. For a public destination, opt in only workspaces that can share feedback there. [GitHub repository webhook setup](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks#creating-a-repository-webhook).

## Verify the workflow

1. Start an opted-in Work conversation on the candidate runtime and ask the agent to file a single clearly marked synthetic report. The returned issue has `harness-feedback`. Submit the same report again and confirm that the same link returns.
2. Apply `feedback-ready`. The first GitHub delivery returns `202` with `conversationKey` and `turnID`, or with `verificationPending: true` while a durable job retries a temporary GitHub lookup failure. Work starts once the latest issue still matches the approval. Check for the first turn before asking GitHub to redeliver. The redelivery should return the same IDs and `replayed: true`. An issue edited before verification needs a fresh approval event.
3. Verify that the conversation lists exactly one turn and reaches `completed` with a retained reply. The assistant messages in the exact conversation's `/debug/messages` receipt should identify `harness-feedback` as the agent. Open the same conversation in Work for Review. The checkout uses working branch `aboiteau/feedback-<issue number>`.

```sh
bun run cli -- wait --conversation '<conversationKey>' --turn '<turnID>'
bun run cli -- read --conversation '<conversationKey>' --turn '<turnID>'
```

The intake permits ten new GitHub write attempts per UTC day. Retrying the same report returns its saved receipt. If delivery is unconfirmed, the tool gives the report reference so an operator can match it to the marker in the raw issue body. GitHub redelivery after one successful admission returns the existing turn. Use that Work conversation for follow-up on the same issue.
