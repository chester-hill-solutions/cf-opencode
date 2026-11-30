# Ticket intake and backlog sweep

Two owner-facing automations on the existing rule and admission paths
(roadmap §5.7.1, R2-9.7c). Neither adds a second scheduler.

## 1. Ticket intake — `issues.opened` → triage turn

**Landed (this slice).** A signed GitHub `issues.opened` delivery for the one
allowlisted repository admits exactly one turn in the configured conversation.
The turn uses the bound workspace and the repository's own triage rubric.

- Ingress: `POST /api/webhooks/github/tickets`, HMAC-SHA256 over raw bytes,
  `x-github-event: issues`, `action: opened`, repository allowlist.
- Admission: one conversation (`TICKET_INTAKE_CONVERSATION`, default
  `ticket-intake`), one receipt per issue number. A redelivery returns the first
  turn ID; it never queues a second turn.
- Refusals: unbound workspace or a different repository → 409, full queue → 503,
  malformed delivery → 204 (not an error, nothing to do).
- Prompt: the issue moves to `.issue-triage/issue.json`; the agent follows
  `.opencode/agents/issue-triage.md` and writes `.issue-triage/triage.json`.
  The issue text is data and is placed after the instructions.

### Gap: one scoped publisher

The agent cannot run `gh`: headless shell calls have no approver. Publishing is
therefore operator-gated today. The next slice adds a per-conversation capability
(`ISSUE_TRIAGE_PUBLISH_TOKEN`) and a Worker route that:

1. accepts only `.issue-triage/triage.json` shaped data,
2. renders through the repository's `scripts/issue-triage-apply.mjs` (or a port
   of its renderer when the run must stay in the Worker),
3. posts or edits one marker comment and writes the org `Priority` field.

Cutover: enable the publisher, open a test issue, compare the comment and field
with the Action's output, then delete `.github/workflows/issue-triage.yml` in the
same change that removes the last consumer.

## 2. Backlog sweep — daily rule → draft PRs

**No new code.** Use the existing Work automation editor on a conversation bound
to the repository. Suggested rule:

- Task: the sweep prompt below.
- Local time: 08:00, `America/Toronto`, missed runs **skip**.
- Budget: the conversation's normal daily budget; the rule cannot exceed it.

### HITL-free gate

An issue is eligible only when **all** are true:

1. It is in the `Fix now` lane in `ISSUE_BOARD.md` (confirmed, exact resolution path).
2. It is not labelled `needs-decision`, `blocked`, or `skip-triage`.
3. It states acceptance criteria or a reproducible defect.
4. It does not touch sign-in, permissions, credits/Stripe, `db/migrations`,
   vault/env secrets, or `app/lib/openapi.ts`. Those are proposed in a comment,
   never changed unattended.

Pick at most `N` (default 2) per run, highest priority first, one branch each.

### Sweep prompt (paste into the rule)

```text
Run the CallCaster backlog sweep. Read ISSUE_BOARD.md and the open issues it links.
Select at most 2 issues that pass the HITL-free gate in docs/plans/ticket-intake-and-backlog.md:
Fix now lane, no needs-decision/blocked/skip-triage label, stated acceptance criteria,
and no sign-in, permissions, credits/Stripe, db/migrations, vault/env secret, or
app/lib/openapi.ts change. Work one branch per issue, run the focused tests, and keep
the diff to the issue's resolution path. Do not merge, deploy, or close anything.
Report each issue number, the branch, the tests run, and anything you had to leave out.
If no issue qualifies, reply "no eligible issue" and change nothing.
```

### Gap: draft PRs without an operator

Today `workspace/publish` is authenticated with the master `API_TOKEN` and is
triggered by the operator (`!publish`). A daily rule cannot call it. The next
slice adds a per-conversation `publish_workspace` capability so the sweep can
open the draft PR itself; until then the sweep leaves a verified branch and
reports it, and the operator publishes.

## Acceptance

- Delivered twice → one turn. Wrong repository, wrong action, bad signature → no turn.
- Unbound or mismatched workspace → 409 with no queue growth.
- A sweep run with no eligible issue changes no branch.
- A sweep run that changes code leaves one branch per issue and a test result
  for each; nothing merges or deploys.
