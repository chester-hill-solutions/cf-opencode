# Inspect a workspace before coding

Preflight is read-only. It reports repository identity, available
tools, detected project files and suggested setup/check commands. It never
installs dependencies, runs project scripts/checks, clones a repo or calls a
model provider. Suggestions require separate authorization and execution.

## Inspect a local repository

From the Aboiteau source checkout, with Bun installed:

```sh
bun scripts/workspace-preflight.ts --workspace /path/to/repository
bun scripts/workspace-preflight.ts --workspace /path/to/repository --json
```

Local inspection does not require a Cloudflare account, running Aboiteau service,
provider credentials or an API token.

## Inspect an existing running workspace

Supply a tenant API key through `ABOITEAU_API_KEY`, using your usual
secret-loading mechanism. The CLI accepts no token command-line argument. Use a
tenant-namespaced conversation key; the operator token is refused on this route.

```sh
bun scripts/workspace-preflight.ts \
  --url https://your-aboiteau-service.example \
  --conversation tenant:default:agent:default:channel:thread \
  --json
```

The authenticated API is:

```text
GET /api/conversations/:key/workspace/preflight
```

The origin must use HTTPS, except HTTP loopback for local development. Redirects
are refused. The response is not cacheable. Unsupported methods return 405.

Remote inspection borrows an already verified, running runtime. It does not
prepare/start a container, create a session or budget reservation, register the
conversation, or renew its idle window. A cold workspace returns HTTP 409 with
`code: WORKSPACE_NOT_RUNNING`; preparation remains an explicit existing workflow.
Local mode can inspect a directory without first starting a service runtime.

## Interpret the report

The versioned JSON report uses `schemaVersion: 1` and `mode: read_only`.

- `blocked` means inspection found a blocker, such as unsafe repository metadata.
- `needs_verification` means inspection succeeded; setup and checks have not run.
- `verification.setup` and `verification.checks` are both `not_run`.
- `repository.head` and `repository.branch` are the resolved revision of this
  checkout. They let an operator tie a report to the exact commit that was
  inspected, not to a later branch state.
- `feedback` answers whether this bound workspace can call
  `report_harness_feedback`; see [Feedback capability](#feedback-capability).
  Local inspection and direct container inspection return `feedback: null`
  because neither can read the Worker's conversation-specific configuration.
- Tool availability, lockfiles and dependency-directory presence are observations,
  not proof that the project builds or its dependencies are correct.
- Working-tree changes are reported as unknown (`repository.dirty: null`). The
  inspector avoids Git status/diff operations because mutable repository filters
  can execute commands. Inspecting a repository is not permission to run them.
- Setup suggestions initially cover validated plain-JSON Bun/npm lock profiles.
  JSONC-style Bun locks, binary Bun locks, pnpm and Yarn profiles require manual
  validation before setup is proposed. This does not prevent metadata inspection.
- Script names can inform suggestions; raw script definitions, remote URLs and
  Git stderr are not included. Inspector processes and output are bounded.
- Git metadata must remain inside the inspected workspace. Linked worktrees
  whose `.git` pointer leaves that directory are currently reported as blocked.

## Feedback capability

The public preflight route resolves the reporting gate for the exact
conversation key. `feedback.reporting` is `available` only when the same
configuration that provisions the reporter tool passes: an allowed reporter
key, a valid feedback repository and Issues credential, a distinct report
token, and a valid HTTPS origin. The preflight never returns those values.

When reporting is unavailable, `feedback` names the supported fallback:

- `feedback.supervisor` gives the Worker filing path
  (`/api/harness-feedback/report`) and its receipt fields. A confirmed write
  returns `issue.url`; an unconfirmed write returns the durable `reference` that
  the operator can match to the raw issue marker.
- `feedback.optIn` gives the exact opt-in variable
  (`HARNESS_FEEDBACK_REPORTERS`) and this conversation key, plus any missing
  enabling configuration by variable name. Add the key to the comma-separated
  allow-list for this workspace.

A presence-only configuration check is deliberately narrow. It can prove that
the current Worker configuration would inject the tool for this key and that a
fallback or opt-in location exists. It cannot prove that a running session
actually loaded the tool, that a report was accepted by GitHub, that the issue
label was applied, or that the checkout stayed at the reported revision after
inspection. Revalidate before relying on a receipt.


CLI exit codes are 0 for an inspected report, 2 for blocked/cold workspaces and 1
for invalid arguments, authentication, transport or malformed report errors.
Exit 0 never means tests passed or the workspace is fully ready to code.

The report is an observation, not an atomic filesystem snapshot. Files and
branches may change afterward; revalidate repository/commit identity before any
mutating operation. Inspection does not enforce the outstanding service-wide
credential/egress or strict tenancy boundaries.

## Implementation scope

This is the first R2-9 readiness increment. Per-task repo/branch binding,
authorized setup, trusted check execution, review packages, requested revisions
and draft-PR publication retain their separate implementation/qualification work.
No deployment or live model task is implied by a passing local preflight test.
