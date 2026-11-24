# Harness feedback

`report_harness_feedback` lets an opted-in OpenCode agent file a short report about an Aboiteau harness bug, workflow problem, or improvement. The tool takes a category, title, and description and returns a GitHub issue link. Use synthetic examples and include the expected and observed behaviour.

The issue starts with `harness-feedback`. A repository collaborator can apply `feedback-ready` to ask the feedback agent to investigate. Aboiteau verifies the signed event and checks that the issue is still open with both labels and that its title and body match what the collaborator approved.

OpenCode selects the `harness-feedback` agent in a dedicated Work conversation for each issue. It reproduces the problem, makes a focused fix with tests if warranted, and leaves the result for Review. For duplicates, incomplete reports, and product decisions, it explains what it found in the Work reply. The operator owns publication and issue closure.

## Enable on an isolated deployment

Use `cf` to configure the candidate Worker and deploy the matching OpenCode image. Set the following values on that deployment.

| Name | Value |
| --- | --- |
| `HARNESS_FEEDBACK_REPOSITORY` | The destination and feedback agent's checkout in `owner/repo` form. Use a dedicated fixture first. |
| `HARNESS_FEEDBACK_BASE_BRANCH` | The feedback agent's base branch. Defaults to `main`. |
| `HARNESS_FEEDBACK_ORIGIN` | The isolated Worker's HTTPS origin. |
| `HARNESS_FEEDBACK_REPORTERS` | Comma-separated exact Work conversation keys that get the tool on runtime startup. |
| `HARNESS_FEEDBACK_GITHUB_TOKEN` | A secret scoped to the destination repository with Issues read and write. |
| `HARNESS_FEEDBACK_REPORT_TOKEN` | A distinct random URL-safe secret of at least 32 characters. Opted-in runtimes receive this capability for filing reports. |
| `HARNESS_FEEDBACK_WEBHOOK_SECRET` | A separate random secret of at least 32 characters shared with the GitHub webhook. |

Enable Issues on the fixture and create the `harness-feedback` and `feedback-ready` labels. Add an active `application/json` repository webhook for **Issues** events at `<Worker origin>/api/webhooks/harness-feedback`, then check that the signed ping receives a 204. A private fixture also needs its usual repository read credential connected through onboarding so Work can clone it. For a public destination, opt in only workspaces that can share feedback there. [GitHub repository webhook setup](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks#creating-a-repository-webhook).

## Verify the workflow

1. Start an opted-in Work conversation on the candidate runtime and ask the agent to file a single clearly marked synthetic report. The returned issue has `harness-feedback`. Submit the same report again and confirm that the same link returns.
2. Apply `feedback-ready`. The successful GitHub delivery response contains `conversationKey` and `turnID`. Redeliver the signed event and check that it returns the same IDs. An issue edited before delivery needs a fresh approval event.
3. Read the reply and open the same conversation in Work for Review. The checkout uses working branch `aboiteau/feedback-<issue number>`.

```sh
bun run cli -- wait --conversation '<conversationKey>' --turn '<turnID>'
bun run cli -- read --conversation '<conversationKey>' --turn '<turnID>'
```

The intake permits ten new GitHub write attempts per UTC day. Retrying the same report returns its saved receipt. If delivery is unconfirmed, the tool gives the report reference so an operator can match it to the marker in the raw issue body. GitHub redelivery after one successful admission returns the existing turn. Use that Work conversation for follow-up on the same issue.
