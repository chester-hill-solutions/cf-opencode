# Delivery continuity · 12 December 2026

Snapshot taken at 20:01 UTC and updated at 20:20 UTC. Commit IDs below identify specific local or merged
checkpoints. A local branch still needs review and CI before it is a release.
See [production readiness](production-readiness-2026-12-12.md) for earlier
acceptance evidence and [the roadmap](../roadmap.md) for release gates.

## Main and release boundaries

| Main milestone | Evidence and remaining limits |
| --- | --- |
| #304 e38f2ee, #306 89c5375 | Work, durable receipts and branch preparation, unified Settings, native provider keys and OpenCode device flow. Preserve scoped session checks, CSRF, independent credential updates and uncertain-save recovery. Provider secrets in a runtime require trusted repositories. |
| #308 cac94d6 | Live model discovery, bounded cache, effort variants and effective owner limits within operator policy. The live catalogue remains authoritative for selection. |
| #309 466b4a8 | Revocable shared-agent browser access and per-request shared reply reads. A previously authorized grant was verified with the existing two mappings. Preserve its narrower scope and the personal login default. |
| #311 052fce4 | Hosted Worker rollout verified at 100%, strict tenancy, matching Settings assets and paired 86d9b9d79f image pins. Main CI 49014050216 and Image 49014050128 passed. See the isolated rehearsal below. |
| #314 060efe4 | Merged from 16fbcaf with identical trees. Includes names, daily schedules, recovery, pending Slack notice handling and billing disclosure. Image 49019104238 passed. Main CI 49019104415 passed. The management lead owns deployment verification. |

#316 merged as 12c94e7 with the same tree as 58c469b after both jobs in
49019996534 passed, including native upgrade and rollback. Main CI 49021466480
and Image 49021466406 started. This is a source checkpoint, with no deployment
verification implied.

**Runtime release hold.** The #307 source rehearsal in run 49009067116 covered
the upgrade and rollback from 166432d and a native checkpoint handoff. The
registry manifest itself was inaccessible. Subsequent automated repin PRs
superseded it. #315 b20cebe85 is the open paired image review at capture.
Check the current candidate, both exact digests, forward and reverse
transitions, handoff and a fresh hosted canary before separately authorizing
a rollout. Keep exact starting commits disabled until a compatible pair is
serving and old warm runtimes have drained. Never drop the pin and silently
use a newer head. No workflow approval or image rollout is implied.

**Rollback guard.** Once an operator or owner has saved Off or Filtered, keep
all traffic on Internet-aware Worker revisions. Older code can discard policy
during an operator save or restart a workspace with unrestricted Internet.
Use a tested compatible rollback or a forward fix.

## Isolated Cloudflare rehearsal

On 12 December the runtime team used a disposable Worker, one isolated
namespace, a synthetic bearer token and one sandbox at a time. It exercised
the production startup options, warm policy check and HTTP/HTTPS entrypoint
from 052fce4 on the deployed image digest. No existing agents, channels,
provider credentials or paid model calls were involved. A marker written
before the snapshot was present in both restored sandboxes.

| Stage | HTTPS fixture A | HTTPS fixture B | Public model catalogue | Anonymous Git |
| --- | --- | --- | --- | --- |
| Fresh On | Yes | Yes | Yes | Yes |
| Restored Off | No | No | No | No |
| Filtered for catalogue | Yes | No | Yes | No |
| Stale interceptor after rule edit | No | No | No | No |
| Restored Filtered for Git | Yes | No | No | Yes |
| Fresh On again | Yes | Yes | Yes | Yes |

The warm container was rejected for reuse after the policy changed. The
test used example.com, example.org, models.dev/api.json and Git ls-remote
against octocat/Hello-World. Provider-specific TLS behavior and real model
inference remain outside this evidence. Cleanup confirmed the sandbox stopped.
Deleting the Worker left its container application allocated, so the team
removed that exact app separately. Independent inventory checks found Worker
404, zero namespaces, zero applications and zero matching snapshots. The
temporary secret was deleted. The reusable fixture is retained locally.

## Active handoffs

| Owner | Checkpoint and boundaries | Next required step |
| --- | --- | --- |
| Security and runtime EM | Merged codex/ordinary-json-bound 58c469b on #314. Ordinary API and MCP requests get a 1 MiB byte cap, deadline and cancellation before parsing or forwarding. Dedicated webhook and collector limits remain separate. | Local CI passed 2,382 tests. Verify main checks for #316. Keep provider /v1 inputs independently bounded. |
| Security and runtime EM with Experience EM | Local codex/slack-access ce450e1 on #314. Workspace means tenant. Includes membership and invitation work, optional Slack UI and two browser fixtures. Follow-up afd13be contains the additional browser tests. 70d4bee adds the optional Slack runtime filters, operator-only bootstrap on ownerless workspaces, revocation and invitation recovery. The 48 targeted Worker tests and synthetic desktop and mobile browser checks passed. | Run full qualification after #316 integration at 797ce18. Verify merged membership constraints with inbound provider and webhook controls. |
| Operating model EM | Local codex/agent-recurrence 4be9e79 on candidate 16fbcaf, followed by 8a3e84f and 1f4d6c2 for standard cron and three-run previews. Twelve planner tests passed for selected days, DST, save checks and preview. | Confirm remote qualification of Work and Settings. Preserve three future occurrences, Worker and browser tests. Reconcile current main and workspace roles first. |
| Operating model EM | #314 name suggestion uses the owner's OpenAI key with GPT-4o mini and ten attempts per UTC day outside the workspace budget. | Deliver bounded auxiliary model choice, explicit payer and quota checks. Deliver standard cron and webhook ingestion as triggers on the same automation, retaining provider-specific URL and signature verification. |
| Quality and evidence EM | Local codex/quality-evidence 3367820 on #311. Worker V8 capture ran 1,058 tests. The contract probe measured eight spans and 38 events. | Resume after provider backend integration. Add regression fixtures, opt-in CI reporting and an explicitly cost-bounded restore and task-success acceptance plan. No paid evaluation authorized. |
| Provider integration EM with Operating model EM, UI specialist and Experience EM | Local codex/provider-channel 91777f3 and 9d3a9ee. The protocol, agent, model and key modules, client smoke and UI have checkpoints. Twelve synthetic backend cases passed. Deployment modes default to off. | Reconcile main and integrate latest Settings and membership boundaries. Verify model-only and explicit agent execution, streaming, cancellation, key scopes, revocation, SDK compatibility and budgets. Require an independently verified workspace owner for key issuance. |

## Decisions and proposals

The workspace model follows Callcaster's verified identity, per-request role
checks, hash-only expiring invitations and protected ownership. Aboiteau has
CHS auth primitives but a different storage model. Preserve current D1 owners
and existing Work grants. No Slack-specific manager grant, implicit conversion,
real invitation or manual production schema change is authorized. Slack is an
optional channel. Removing a channel must not delete a member. Browser, MCP,
API and Slack each retain their own authorization checks.

The shared UI secret input and effort dial are first-party improvements.
Two local research drafts remain outside the release. The OpenCode 2.4.2
cold catalogue reproduction distinguishes incomplete startup from confirmed
availability. The Code Mode proposal evaluates a fixed read-only changed-head
check before daily admission and leaves manual Run now explicit. No external
upstream submission, programmable scheduler, custom provider protocol, new
repository host or unrestricted execution engine is implied by these findings.

## Reconciliation

The audit inspected 49 registered worktrees including inactive registrations.
The #309 implementation overlay matches its reviewed files. Every #311
overlay path exists in its integrated candidate, which also includes the newer
#309 session changes. The #314 worktree was clean and its merged tree matched
the reviewed commit. Avoid reapplying those earlier overlays. The workspace
and request branches were fast-forwarded to #314 with their edits preserved.
The provider and quality branches are integrating those changes separately. Keep the
existing private drafts and unrelated untracked files separate. Earlier
offline setup PRs #292–295 remain open on their own stacked bases.
