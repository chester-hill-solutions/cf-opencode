# G1 disposable staging deployment runbook

Status: **authored, not dispatched, not executed against Cloudflare**. This
runbook covers the manual, confirm-gated staging deployment/provisioning path
for the G1 deployed qualification harness. Offline tests use a fake `cf`
command runner; no `cf deploy`, provisioning, mutation or teardown was run.

## Owned files

- `.github/workflows/g1-deployed-qualification.yml` — manual dispatch workflow
  with protected environment, confirm input, provisioning/deploy, suites,
  receipt upload, and `if: always()` teardown.
- `scripts/g1-qualification/staging-config.ts` — config parsing, production
  guards, approval/budget checks, candidate pin/migration/quota-wiring checks.
- `scripts/g1-qualification/staging-render.ts` — generated staging
  `cloudflare.config.ts` and private secrets file rendering.
- `scripts/g1-qualification/staging-runtime.ts` — real `cf` command runner,
  file system, HTTP health client and response parsers.
- `scripts/g1-qualification/staging-cleanup.ts` — `cf` cleanup adapter over
  `cleanup.ts`, guarded teardown `--teardown`.
- `scripts/g1-qualification/staging-deploy.ts` — provision/deploy/verify CLI and
  module; `--dry-run` validates only.
- `scripts/g1-qualification/cleanup.ts` — existence-check fix: errors now count
  as present so absence is never falsely confirmed.
- Tests: `staging-config.test.ts`, `staging-deploy.test.ts`,
  `staging-fakes.ts`, `workflow.test.ts`.

`scripts/g1-qualification/run.ts` and suite files are owned by the harness
team and were not changed. No production code was changed.

## What the user must supply

Nothing in this repository contains staging credentials or grants. Before a
real dispatch you must provide, on the `g1-staging-qualification` GitHub
protected environment (with required reviewers enabled):

| Kind | Name | Requirement |
|---|---|---|
| Variable | `G1_RUN_ID` | Unique run-scoped ID matching `g1q-[a-z0-9][a-z0-9-]{5,40}`; use a new value per attempt. |
| Variable | `G1_STAGING_ACCOUNT_ID` | Cloudflare account ID. Prefer a separate staging account. If it equals production, `G1_APPROVAL_SHARED_ACCOUNT=approved` is also required. |
| Variable | `G1_STAGING_URL` | `https://<run-scoped-worker>.workers.dev`; production host/app origin is refused. |
| Variable | `G1_STAGING_WORKER_NAME`, `G1_STAGING_CONTAINER_NAME`, `G1_STAGING_D1_NAME`, `G1_STAGING_R2_BUCKET` | Must start `g1q-`, include `G1_RUN_ID`, and differ from production resources. Do not set `G1_STAGING_D1_ID`: the deploy creates the D1 and exports its ID. |
| Variable | `G1_APPROVED_COMMIT` | Must equal the checked-out `github.sha` (40 hex) approved for this run. |
| Variable | `G1_APPROVAL_BILLING`, `G1_APPROVAL_SECURITY` | Literal `approved`. |
| Variable | `G1_APPROVAL_REF` | Written approval reference, 8–256 chars naming account/run/budget. |
| Variable | `G1_APPROVAL_SHARED_ACCOUNT` | Literal `approved` only when intentionally using the production account; otherwise unset. |
| Variable | `G1_MAX_CONTAINERS`, `G1_MAX_CONTAINER_MINUTES` | Approved budget bounds: integers `1–16` and `1–10000`. |
| Variable | `G1_WORKER_VARS_JSON` (optional) | Full Worker vars override. Must keep `TENANCY_MODE=strict`, staging `APP_ORIGIN`, non-empty `EMAIL_FROM`, `CONTAINER_INSTANCE_PROFILE`, and no secret values. Because `G1_PROVIDER_SPEND_CAP_USD=0` is synthetic-only, it must also set `OPENCODE_MODEL=g1c-fixture/fixture` and `G1_SYNTHETIC_PROVIDER=g1c-v1`; defaults use those plus `PROVIDER_CHANNEL_MODES=off`, `CONTAINER_INSTANCE_PROFILE=custom-1cpu-2gib`. |
| Secret | `G1_STAGING_API_TOKEN` | Fresh staging-scoped token limited to Workers/Containers/D1/R2 for that account. Never a production token. Mapped only to `CLOUDFLARE_API_TOKEN` inside the protected environment job. |
| Secret | `G1_OPERATOR_TOKEN` | Fresh per-run operator token (≥16 chars). |
| Secret | `G1_VAULT_MASTER_KEY` | Fresh 64 lowercase hex chars. |
| Secret | `G1_BETTER_AUTH_SECRET` | Fresh independent value ≥32 chars. |
| Secret | `NODE_AUTH_TOKEN` | Existing read-only packages token for dependency install if needed. |

Approval flags: `G1_APPROVAL_CONFIRM=run-disposable-g1-qualification` (workflow
input), `G1_APPROVAL_BILLING=approved`, `G1_APPROVAL_SECURITY=approved`,
`G1_APPROVAL_REF`, bounded caps above, and `G1_PROVIDER_SPEND_CAP_USD=0`
(hardcoded for synthetic-only core qualification). No production credentials,
`.dev.vars`, production URLs, or production resource IDs are read or accepted.

The candidate must already have both `base` and `evented` images pinned to
64-hex `@sha256:` digests in `wrangler.jsonc` (not the frozen R1-7a metadata
image), migrations `0001`–`0006`, and the quota route/lease source markers.
Image build/repin remains the existing Image workflow/PR process; this automation
verifies the pins and embeds them in the generated staging config. For a
separate staging account, the pinned digests must be available to that account's
registry or the shared-account approval flag must be set.

## Workflow sequence

1. Manual `workflow_dispatch` with `confirm=run-disposable-g1-qualification`
   (and required reviewers on `g1-staging-qualification`). Optional
   `teardown_only=true` skips provisioning/deploy/suites and only runs guarded
   teardown.
2. Install pinned `cf@1.1.0` globally and locally (`bun add --no-save cf@1.1.0`
   for the generated `cf/config` import), `bun install --frozen-lockfile`.
3. Repo-only preflight, offline tests (including staging fake-runner tests), and
   `staging-deploy.ts --dry-run` (validates config/approvals/pins; no `cf`
   command, no files, no HTTP).
4. `staging-deploy.ts --deploy`:
   - list-check that Worker/D1/R2/container names are absent (fails on stale
     resources; list command failure aborts before creation);
   - create run-scoped R2 bucket and verify it is empty;
   - create run-scoped D1, apply `migrations/*.sql` through `0006`, verify
     `d1_migrations` includes all six, verify `PRAGMA foreign_key_check` is
     empty;
   - run full `runPreflight` against the new D1 target;
   - render a run-scoped `.wrangler/g1-staging/<runID>/deploy/` directory:
     generated staging `cloudflare.config.ts` with a relative entrypoint,
     sanitized `package.json` without `workspaces` (cf refuses to deploy from
     a workspace root), a `0600` `secrets.json`, and a `node_modules` link;
     run `cf deploy --secrets-file` from that directory with a run tag/message,
     then remove generated local files even on failure (preserving any
     pre-existing unrecognized config);
   - re-verify migrations and probe unauthenticated `GET /health` plus operator
     `GET /api/health` (bounded retries only for connection failure or edge
     propagation `404` responses: `error code: 1042` or the workers.dev HTML
     `Page not found` page);
   - default staging vars include `OPENCODE_MODEL=g1c-fixture/fixture`,
     `G1_SYNTHETIC_PROVIDER=g1c-v1`, `POLL_SECONDS`,
     `IDLE_CLOSE_SECONDS=30` (staging divergence from production 300s, recorded
     in receipts), `MCP_ENABLED=1`, `PROVIDER_CHANNEL_MODES=off` and
     `CONTAINER_INSTANCE_PROFILE`; `G1_WORKER_VARS_JSON` is a complete override
     and must include `TENANCY_MODE`, `APP_ORIGIN`, `EMAIL_FROM`, `OPENCODE_MODEL=g1c-fixture/fixture`
     and `G1_SYNTHETIC_PROVIDER=g1c-v1`;
   - export `G1_STAGING_D1_ID`, names/URL and `G1_APPLIED_MIGRATIONS` to
     `GITHUB_ENV` for later steps;
   - on any operational failure after resource creation, invoke existing
     `runCleanup` for exact resources and report the cleanup receipt.
5. Full `preflight.ts` verification, then `run.ts` deployed suites with
   per-suite quota reset, 60s request timeout and a read-only `cf r2` probe
   wired from `G1_STAGING_R2_BUCKET`.
6. `if: always()` cleanup: `preflight.ts --repo-only`, then
   `staging-deploy.ts --teardown` which re-checks production guards, deletes
   Worker, container applications matching the exact name, D1 by name/ID, and
   the run-scoped R2 bucket after deleting only objects under the expected
   `workspaces/` or `tenants/` prefixes (any other object keep the bucket
   quarantined), then verifies absence via list commands. Existence
   list errors are unconfirmed, not absent. Generated deploy artifacts are
   removed only if their config carries the generated marker; unrecognized
   files are preserved. `finalize-receipts.ts` writes this cleanup receipt into
   each suite receipt; unconfirmed cleanup exits non-zero and must be
   quarantined/force-deleted manually.
7. Upload allowlisted redacted receipts (`g1-*.json` and `g1-*.md`, 7-day
   retention) after cleanup finalization.

## Cost and budget

This workflow creates real Cloudflare staging resources and container
applications; billing applies to the staging account. The budget inputs cap
container count/minutes for approval tracking, and `G1_PROVIDER_SPEND_CAP_USD=0`
keeps the core suites synthetic-only (no paid provider key accepted). Image
builds/pushes are separate existing workflow cost, not triggered here. The
deployment duration is bounded by workflow timeout 60 minutes; dispose
immediately after the run. Prefer synthetic credentials and a separate staging
account. Cloudflare container billing is not a hard stop from this script; keep
caps tight and clean up on every path.

## G1-C zero-inference synthetic model fixture

The disposable staging Worker is rendered with `OPENCODE_MODEL=g1c-fixture/fixture`
and `G1_SYNTHETIC_PROVIDER=g1c-v1`. The conversation container forwards that
exact mode to OpenCode, whose `runtime/opencode/g1c-fixture/server.ts` plugin
registers an in-process streaming model provider (`g1c-fixture/fixture`) with
no network or provider credentials. Prompt tokens select deterministic
behaviour: `G1C_HOLD` streams a partial reply and waits for a user
interruption, `G1C_QUESTION` requests an out-of-workspace read permission and
then completes after the first answer, and `G1C_COMPLETE` completes normally.
The fixture is disabled by default: production `wrangler.jsonc` omits
`G1_SYNTHETIC_PROVIDER`, unknown values are dropped, and no production tenant
route was added.

The fixture code ships inside the conversation image. Before a real staging
dispatch, the candidate images must be rebuilt from this commit through the
existing Image workflow and both `base` and `evented` digests repinned in
`wrangler.jsonc`; `staging-deploy.ts` does not build/push images. To verify
G1-C only on disposable staging:

1. Build/repin candidate images from the PR head and commit the pin.
2. Supply the protected-environment variables/secrets above for a fresh
   `g1q-*` run; leave `G1_WORKER_VARS_JSON` unset or include the synthetic
   vars. `G1_PROVIDER_SPEND_CAP_USD=0` is fixed by the workflow.
3. Dispatch `.github/workflows/g1-deployed-qualification.yml` with
   `confirm=run-disposable-g1-qualification` and optionally
   `suite_filter=g1-c`.
4. Verify the uploaded `g1-g1-c-parity-deployed.json`/`.md` show 5/5 checks
   passing and cleanup confirmed; then confirm the disposable resources were
   deleted by teardown. G1/G1-C stay open until the deployed receipt is
   reviewed.

G1-C paces message submissions to avoid exhausting the staging API rate limit
and retries only the Worker `RATE_LIMITED` 429 response with bounded attempts
honoring `Retry-After`; quota/admission 429s are never retried or masked.
Queued-submit diagnostics (`queuedSubmitAttempts`, `queuedSubmitRateLimited`,
`queuedSubmitRetryAfter`, `queuedSubmitWaitMs`, `queuedSubmitCode`) are recorded
per check.

Deployed G1-C residuals are explicit in the receipt: expired-cursor SSE reset
needs a pruned event log (input >200 events) and is recorded as
`resetFrames` residual rather than claimed on a fresh log; unreadable-questions
503 requires the offline fault seam and is recorded `skipped_no_fault_seam` on
staging; Work/browser E20/E26 and Slack E27 remain manual follow-ups.

## Rollback / teardown

There is no production rollback. For a failed or partial run:

- the workflow always attempts `staging-deploy.ts --teardown`;
- for manual teardown, dispatch the same workflow with
  `confirm=run-disposable-g1-qualification` and `teardown_only=true`, or run
  `bun scripts/g1-qualification/staging-deploy.ts --teardown` with the target
  env from the protected environment (add `--dry-run` first to validate target
  without commands);
- if cleanup is unconfirmed, quarantine the exact disposable staging resources,
  do not reuse them, revoke the staging API token/secrets, and force-delete the
  named Worker/container apps/D1/empty R2 bucket manually. Non-empty R2 buckets
  are deliberately not deleted and remain quarantined.

## Limitations and open risks

- No live dispatch/deploy/teardown was performed; command syntax for `cf`
  provisioning/deploy/cleanup is covered only by fake-runner tests. Confirm the
  generated `cloudflare.config.ts` against the pinned `cf@1.1.0` CLI on a
  disposable staging target first.
- The generated staging config binds API/container/D1/R2/DO/rate-limit/mail
  runtime and pins candidate images, but does not upload static UI assets; G1-C
  browser/Work checks are a later phase.
- A separate staging account needs the candidate image digests available to it
  (or an approved shared account). The script does not build/push/repin images.
- `cf deploy` command availability and permissions must be verified against
  the staging-scoped token; if any command fails the deployment returns failure
  and requested cleanup; cleanup absence is authoritative.
- Unconfirmed cleanup requires manual force-delete; receipt cleanup-block
  backfill remains a harness follow-up.
- Secrets are read only from environment variables supplied by the protected
  environment; they are never written to logs, receipts, or production files.
  The generated secrets file is `0600` and removed in a `finally` block.
