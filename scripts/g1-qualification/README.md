# G1 deployed qualification harness (offline-testable suites)

This directory holds the offline-testable core of the approved G1 deployed
qualification harness. It creates no Cloudflare resources, makes no live or
paid calls in tests, and changes no production code. A deployed receipt still
requires user-approved, disposable staging resources.

## Modules

| Module | Purpose |
|---|---|
| `preflight.ts` | Candidate commit/image pin checks, required migrations through 0006, quota wiring presence, staging-vs-production host/worker/account/D1/R2/DO guards, required approval flags and staging Worker config checks. |
| `receipt.ts` | Versioned `g1-qualification/v1` allowlisted receipt schema, strict key validation, generated-secret/marker redaction self-check, JSON/Markdown serializers. |
| `http.ts` | Bounded HTTP and SSE client. Retries only pre-request edge failures (404 Cloudflare edge `error code: 1042` or connection-refused/DNS before request), never timeouts, 4xx/5xx responses or mid-stream failures. |
| `seed.ts` / `d1.ts` | Operator API seeding for tenants, agents, channel bindings and all three key scopes; D1 policy/lease/seed helpers through an injected D1 abstraction. |
| `r1-9.ts` | Core R1-9 identity, state, interactions, revocation (immediate + SSE close) and quota containment checks. |
| `r1-9-extended.ts` | R1-9 product-surface coverage for preferences, operator vault allowlist, provider route boundary, checkpoint foreign-route/R2 prefix, workspace repository bindings, browser-session boundary and MCP principal isolation. D1/missing-TENANCY/resolver faults run only through the explicitly offline fault seam; provider ciphertext-at-rest and account-seed prefix rows are documented deployed residuals. |
| `r1-8.ts` | R1-8 caps (agent/tenant/account), limits/usage projection, typed 429/503 fail-closed, queued blocked state, and lease renewal stop through an injectable timing seam. |
| `r1-8-extended.ts` | R1-8 storage bytes/objects refusal before R2 commit, container-minute ceiling, USD admission ceiling and unknown-cost blocker, queue retry metadata, unconfirmed lease-stop retention, legacy lease cutover, quota alert evaluation (delivery gap recorded). |
| `r1-3.ts` | Passive R1-3 lifecycle inspection reads (turns, turn status, recovery, debug, runtime isolation, operator leases/limits) with secret/marker leak scan. |
| `r1-3-mutations.ts` | Mutating R1-3 lifecycle via injectable action/timing seams and deployed product APIs: start/active inspection, recycle/restart, snapshot invalidation cold restore, visible missing-checkpoint restore failure, idle close, lease renewal and concurrent tenant states. Deployed turns use the G1-C zero-inference synthetic fixture (G1C_QUESTION holds active turns; G1C_COMPLETE settles lifecycle turns); offline fakes emulate the lifecycle directly. |
| `r1-7.ts` | Broader R1-7 egress/credential coverage with explicit expected/residual fields: production image/profile identity, isolated vs trusted provider placement, git egress, webhook signatures/SSRF, browser attachment, MCP/agent-tool auth and the non-passing self-approval residual. Reuses `scripts/provider-egress-qualification` fixture/result/scan rules. |
| `g1-c.ts` / `neutral-client.ts` | G1-C client parity against fake backends offline or the staging zero-inference synthetic model fixture: neutral HTTP/SSE (no server imports), CLI subprocess and MCP tool calls for submit/idempotency, status/runtime, pending permission questions/answers, cancel/observed-stop/hold, queued cancellation, SSE resume and restart identity. Expired-cursor reset on a fresh log and deployed unreadable-questions 503 are recorded residuals, not false passes. Work/browser and Slack phases remain gated manual follow-ups. |
| `seams.ts` / `fake-egress.ts` / `fake-extensions.ts` | Injectable platform/R2/egress/lifecycle probes and offline loopback fake HTTP/SSE provider, git, browser, webhook, MCP, quota and storage backends (split across `fake-admin.ts`, `fake-browser.ts`, `fake-g1c.ts`, `fake-lifecycle.ts`, `fake-webhooks.ts`). |
| `cleanup.ts` | Cleanup/absence-verification abstraction and `runWithGuaranteedCleanup` so cleanup runs when the qualification operation throws. Existence-check errors are treated as present so absence is never falsely confirmed. |
| `staging-config.ts` | Parse/validate fresh staging deploy env, production guards for account/Worker/container/D1/R2/URL, approval/budget checks, pinned candidate image and migration/quota-wiring guard. |
| `staging-render.ts` | Render disposable `cloudflare.config.ts` (staging names, pinned images, bindings, no secret values) and private `--secrets-file` content. |
| `staging-cleanup.ts` | `cf` cleanup adapter over the existing `cleanup.ts` contract; guarded teardown that refuses production and non-empty R2 buckets and verifies absence. |
| `staging-deploy.ts` | Config-driven provision/deploy/verify CLI and module: absent-resource precheck, create empty R2, create D1, apply/verify migrations through `0006`, seed config/secrets, `cf deploy`, health verification, guarded failure cleanup and `--teardown`. |
| `run.ts` | Suite registry (`CONFIGURED_SUITES`), core and all-suite runners, receipt builder and a staging CLI using `cf d1 query` for deployed D1. |

## Offline verification

```sh
bun test scripts/g1-qualification/*.test.ts
tsc -p scripts/g1-qualification/tsconfig.json --noEmit
bun scripts/g1-qualification/preflight.ts --repo-only
bun run qualification:g1
```

Tests use a fake HTTP/SSE deployment, an in-memory D1 fake, R2/cleanup fakes, a
synthetic loopback egress fixture and a signed webhook fake. They never invoke
the workflow, deploy anything, make live/paid calls, or touch production.

## Disposable staging provisioning/deploy (manual, not dispatched)

`.github/workflows/g1-deployed-qualification.yml` is manual `workflow_dispatch`
only. It requires the `g1-staging-qualification` protected GitHub environment,
the literal `confirm=run-disposable-g1-qualification` input, approval flags, a
fresh run-scoped staging target, and staging-only secrets. It runs:

1. repo production guard and offline tests, plus `staging-deploy.ts --dry-run`
   (validates names/approvals/secrets/pins without invoking `cf`);
2. `staging-deploy.ts --deploy`: prechecks target absence, creates an empty R2
   bucket, creates D1 and applies/verifies `0001`–`0006` plus
   `PRAGMA foreign_key_check`, renders a run-scoped deploy directory under
   `.wrangler/g1-staging/<runID>/deploy/` (generated config with relative
   entrypoint, sanitized `package.json` without `workspaces`, secrets file,
   and a `node_modules` link), runs `cf deploy --secrets-file` there, rebuilds
   no production config, removes generated local artifacts, and verifies
   unauthenticated `/health` and operator `/api/health`;
3. full staging preflight against the deployed D1 and suites via
   `scripts/g1-qualification/run.ts` (60s HTTP timeout, per-suite quota reset,
   read-only deployed R2 probe, exits non-zero and lists failed checks in its
   summary when any deployed check fails);
4. `if: always()` cleanup via `staging-deploy.ts --teardown`, which re-runs the
   production guard, invokes the existing cleanup module (`cleanup.ts`) for the
   exact Worker/container apps/D1/R2 bucket (removing only `workspaces/` and
   `tenants/` objects from the run-scoped bucket), verifies absence, and removes
   generated deploy artifacts only when `cloudflare.config.ts` carries the
   generated marker; unrecognized local files are preserved;
5. `finalize-receipts.ts` patches the teardown cleanup block into every receipt
   (JSON and Markdown), then the allowlisted redacted receipts are uploaded.

`teardown_only: true` skips provisioning/deploy/suites and runs only the guarded
teardown path. Direct CLI teardown is `bun scripts/g1-qualification/staging-deploy.ts
--teardown`; add `--dry-run` to validate and print the target without any
`cf` command. No dispatch was made and no live deploy/teardown was run while
authoring this automation; see
[`docs/runbooks/g1-staging-deployment.md`](../../docs/runbooks/g1-staging-deployment.md)
for prerequisites, approval flags, cost, rollback, user-supplied inputs and
limitations.

Required approval flags: `G1_APPROVAL_CONFIRM`,
`G1_APPROVAL_BILLING=approved`, `G1_APPROVAL_SECURITY=approved`,
`G1_APPROVAL_REF`, bounded `G1_MAX_CONTAINERS` (1–16) /
`G1_MAX_CONTAINER_MINUTES` (1–10000), and
`G1_PROVIDER_SPEND_CAP_USD=0` (synthetic-only core runs). Production
URL/worker/account/D1/R2/DO ids are refused; run-scoped names must include
`G1_RUN_ID`. If the staging account equals the production account, the run is
refused unless `G1_APPROVAL_SHARED_ACCOUNT=approved`.

## Limitations and residuals

- Deployed receipts still require user-approved disposable staging. Offline
  tests only prove the core logic and fake-server behavior.
- R1-8 USD checks are an admission ceiling over reported usage plus holds, not
  a provider hard spend cap; reported spend may lag and an estimate is not a
  spend ceiling. Unknown usage cost is a blocker and never free headroom.
  Container-minute metering is exercised with durable interval rows offline;
  real renewal-job timing and external alert delivery remain staging gaps
  (alert evaluation records `alertDeliveryGap: true`).
- R1-9 extended now uses real product routes for preferences, the narrow
  operator vault allowlist, provider surface boundary, source-checkpoint
  foreign denial with R2 probe, workspace repository bindings, the real
  Better Auth owner session fixture and MCP principal isolation. Provider
  ciphertext-at-rest, per-agent account-seed write/read/injection, live
  source-checkpoint capture and deployed resolver-outage/fault injection remain
  explicit residuals; local R1-9 matrix tests cover the underlying boundaries.
- R1-3 mutating actions and idle-close/lease-renewal triggers are injectable
  seams offline and drive real product APIs on deployed staging through the
  #642 zero-inference synthetic model fixture (no external/paid model calls).
  The mutation fixture leaves tenant storage caps unset so checkpoint archives
  are not refused by the small storage-quota test defaults, and records bounded
  checkpoint failure phase/reason when capture still fails. Production
  `IDLE_CLOSE_SECONDS=300`, real renewal job timing and real container image+R2
  cold restore remain staging measurements.
- R1-7 offline coverage uses synthetic loopback provider/git/browser fixtures
  and reusable `scripts/provider-egress-qualification` scan/result rules. The
  self-approval check intentionally reports `pass: false` with
  `selfApprovalResidualObserved: true`; no receipt may claim a secure approval
  boundary. Trusted provider placement with `enableInternet=true` and Chromium
  outside the workspace interceptor are explicit residuals, not R1-7 passes.
- G1-C parity covers CLI, neutral HTTP/SSE and MCP against fake backends offline
  or the staging synthetic model fixture (`G1_SYNTHETIC_PROVIDER=g1c-v1`,
  `OPENCODE_MODEL=g1c-fixture/fixture`) on its own container image. The fixture
  is off unless that exact Worker/container mode is set; production omits it.
  Work/browser (E20/E26 Playwright) and Slack (E27 private workspace/app) phases
  remain gated manual follow-ups in `CONFIGURED_SUITES`; no paid inference or
  real Slack/GitHub connector is used. Expired-cursor SSE reset is only
  triggerable after event-log pruning (>200 events) and is recorded as a residual
  on a fresh log rather than falsely passing. G1-C paces message submissions and
  retries only the staging `RATE_LIMITED` 429 contract (bounded attempts,
  honoring `Retry-After`) with receipt diagnostics; `quota_exceeded` 429s are
  never retried or masked.
- `run.ts` now invokes all implemented suites. Wiring deployed seams/fixtures
  for the new suites (R2/egress/lifecycle probes, browser session fixture,
  manual browser/Slack phases) in the owner workflow is noted for EM/CoS
  follow-up; the workflow file was not modified by this slice.
- Cleanup now uses the `staging-cleanup.ts` `cf` adapter over the existing
  `cleanup.ts` contract and refuses to delete non-empty R2 buckets. Unconfirmed
  cleanup must still be quarantined and force-deleted manually; receipt
  cleanup-block backfill after deletion remains a follow-up.
- Staging deployment verifies and reuses the exact `base`/`evented` image pins
  from `wrangler.jsonc`; it does not build/push images or repin production
  config. The existing Image workflow builds the candidate, and a separate
  staging account needs those digests available in its registry. The generated
  staging `cloudflare.config.ts` binds the API/container/D1/R2/DO runtime; it
  does not upload static UI assets (browser Work/G1-C remains a later phase).
- Synthetic D1 lease rows are used for deterministic cap refusals without
  starting extra containers; concurrent real-container proof remains a staging
  step. Lease renewal stop polls with the real timing seam (up to the lease
  half-life).
- No merge, no production change, and no dispatch occurred in this slice.