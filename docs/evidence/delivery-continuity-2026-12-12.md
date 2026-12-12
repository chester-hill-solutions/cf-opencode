# Delivery continuity · 12 December 2026

Snapshot taken at 20:01 UTC and updated at 20:46 UTC. Commit IDs below identify specific local or merged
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
| #314 060efe4 | Merged from 16fbcaf with identical trees. Includes names, daily schedules, recovery, pending Slack notice handling and billing disclosure. Image 49019104238 and main CI 49019104415 passed. The management lead owns deployment verification. |
| #316 12c94e7 | Exact tree of reviewed 58c469b. Local CI passed 2,382 tests. PR CI 49019996534, main CI 49021466480, Image 49021466406 and Workers Builds 150784178206 passed. Authenticated ordinary API and MCP requests now have a 1 MiB default cap, deadline and cancellation. Keep tighter route limits and independently bounded webhooks and collector protocols. |
| #318 4ca51d7 | Homepage and README updates preserved in the verified #321 merge tree. |
| #321 5b8d78f | Workspace access and Slack controls. PR CI 49022007158 passed. Image 49023145427 and Workers Builds 150789638736 passed. Main CI 49023145469 passed, including Linux upgrade, rollback and offline restored-commit verification. No direct deployment check, live invitation, real Slack call, owner reassignment or channel mapping change. |
| #320 475165e | Separate Bun and Worker coverage reporting and telemetry guard. Quality EM owns main follow-up. |
| #322 16aee3e | Owner controls for bounded agent naming. Operating model EM owns verification. |

**Runtime release hold.** The #307 source rehearsal in run 49009067116 covered
the upgrade and rollback from 166432d and a native checkpoint handoff. The
registry manifest itself was inaccessible. Subsequent automated repin PRs
superseded it. #327 7aa93456 is the open paired image review at capture.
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
| Security and runtime EM with Experience EM | #321 checked 726e1f1 passed 1,262 Bun, 50 runtime and 1,087 Worker tests. Two stale Slack fixtures were corrected to include a signed user and a separate denial case. Combined #318 and #321 tree 88d74bd passed desktop and mobile browser checks at 1280, 375 and 320 pixels for invitations, switching, revocation, Slack policy and Work recovery. | Keep the legacy Work grant separate from workspace roles. Preserve existing bindings until explicit Slack policy save. Revoking membership does not cancel accepted work or independent grants. No live invitation or policy change has been made. |
| Operating model EM | #317 337c2e5 adds five-field cron and previews of the next three local runs. #326 e182f13 adds signed JSON ingestion as a trigger on the same automation. | Confirm CI and preserve workspace roles, schedule replay protection, request caps and provider-specific webhook routes when integrating. |
| Quality and evidence EM | #320 followed a 1,058-test V8 capture and telemetry probe measuring eight spans and 38 events. | Keep opt-in CI reporting and the explicitly cost-bounded restore and task-success acceptance plan. No paid evaluation authorized. |
| Provider integration EM with Operating model EM, UI specialist and Experience EM | #325 9fe7f81 includes the #321 role boundaries. Provider team reported 1,103 Worker tests on integrated 9c5ec54. Deployment modes default to off. | Verify model-only and explicit agent execution, streaming, cancellation, SDK compatibility, key revocation and budgets. Require verified direct owners for issuance. Enabling a deployment mode is a separate decision. |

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
The provider candidate and merged quality changes include the integrated workspace controls. Keep the
existing private drafts and unrelated untracked files separate. Earlier
offline setup PRs #292–295 remain open on their own stacked bases.
