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
| `r1-9-extended.ts` | R1-9 storage/preferences/vault/provider-ciphertext/seed prefixes, checkpoint/workspace isolation, browser-session boundary, MCP principal isolation and D1-fault/missing-TENANCY variants through injectable seams. |
| `r1-8.ts` | R1-8 caps (agent/tenant/account), limits/usage projection, typed 429/503 fail-closed, queued blocked state, and lease renewal stop through an injectable timing seam. |
| `r1-8-extended.ts` | R1-8 storage bytes/objects refusal before R2 commit, container-minute ceiling, USD admission ceiling and unknown-cost blocker, queue retry metadata, unconfirmed lease-stop retention, legacy lease cutover, quota alert evaluation (delivery gap recorded). |
| `r1-3.ts` | Passive R1-3 lifecycle inspection reads (turns, turn status, recovery, debug, runtime isolation, operator leases/limits) with secret/marker leak scan. |
| `r1-3-mutations.ts` | Mutating R1-3 lifecycle via injectable action/timing seams: start/active inspection, recycle/restart, snapshot invalidation cold restore, visible missing-checkpoint failure, idle close, lease renewal and concurrent tenant states. |
| `r1-7.ts` | Broader R1-7 egress/credential coverage with explicit expected/residual fields: production image/profile identity, isolated vs trusted provider placement, git egress, webhook signatures/SSRF, browser attachment, MCP/agent-tool auth and the non-passing self-approval residual. Reuses `scripts/provider-egress-qualification` fixture/result/scan rules. |
| `g1-c.ts` / `neutral-client.ts` | G1-C client parity against fake backends: neutral HTTP/SSE (no server imports), CLI subprocess and MCP tool calls for submit/idempotency, status/runtime, questions/answers, cancel/hold/settlement, SSE resume/reset and restart identity. Work/browser and Slack phases remain gated manual follow-ups. |
| `seams.ts` / `fake-egress.ts` / `fake-extensions.ts` | Injectable platform/R2/egress/lifecycle probes and offline loopback fake HTTP/SSE provider, git, browser, webhook, MCP, quota and storage backends. |
| `cleanup.ts` | Cleanup/absence-verification abstraction and `runWithGuaranteedCleanup` so cleanup runs when the qualification operation throws. |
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

## Manual deployed run (not performed by this slice)

`.github/workflows/g1-deployed-qualification.yml` is manual `workflow_dispatch`
only. It requires the `g1-staging-qualification` protected GitHub environment,
the literal `confirm=run-disposable-g1-qualification` input, repository
variables/approval flags for a unique run-scoped staging target, and fresh
staging secrets. It runs the production guard first, runs the deployed suites
through `scripts/g1-qualification/run.ts`, uploads redacted receipts, and has a
cleanup step with `if: always()` that re-checks the guard before deleting exact
staging resources. No deployment is automated in this slice and no dispatch was
made; the staging Worker/D1/R2/container must be provisioned separately under
written billing/security approval.

Required approval flags: `G1_APPROVAL_CONFIRM`,
`G1_APPROVAL_BILLING=approved`, `G1_APPROVAL_SECURITY=approved`,
`G1_APPROVAL_REF`, bounded `G1_MAX_CONTAINERS` /
`G1_MAX_CONTAINER_MINUTES`, and `G1_PROVIDER_SPEND_CAP_USD=0` for synthetic
provider runs. Production URL/worker/account/D1/R2/DO ids are refused;
run-scoped names must include `G1_RUN_ID`.

## Limitations and residuals

- Deployed receipts still require user-approved disposable staging. Offline
  tests only prove the core logic and fake-server behavior.
- R1-8 USD checks are an admission ceiling over reported usage plus holds, not
  a provider hard spend cap; reported spend may lag and an estimate is not a
  spend ceiling. Unknown usage cost is a blocker and never free headroom.
  Container-minute metering is exercised with durable interval rows offline;
  real renewal-job timing and external alert delivery remain staging gaps
  (alert evaluation records `alertDeliveryGap: true`).
- R1-9 extended offline cases use injectable R2/browser/fault seams; deployed
  staging wiring for R2 object listing, synthetic browser-owner accounts, raw
  D1 promise timeout observation and the separate missing-`TENANCY` deployment
  variant remain operator/EM follow-ups.
- R1-3 mutating actions and idle-close/lease-renewal triggers are injectable
  seams offline; production `IDLE_CLOSE_SECONDS=300`, real renewal job timing
  and real container image+R2 cold restore remain staging measurements.
- R1-7 offline coverage uses synthetic loopback provider/git/browser fixtures
  and reusable `scripts/provider-egress-qualification` scan/result rules. The
  self-approval check intentionally reports `pass: false` with
  `selfApprovalResidualObserved: true`; no receipt may claim a secure approval
  boundary. Trusted provider placement with `enableInternet=true` and Chromium
  outside the workspace interceptor are explicit residuals, not R1-7 passes.
- G1-C parity covers CLI, neutral HTTP/SSE and MCP against fake backends.
  Work/browser (E20/E26 Playwright) and Slack (E27 private workspace/app) phases
  remain gated manual follow-ups in `CONFIGURED_SUITES`; no paid inference or
  real Slack/GitHub connector is used.
- `run.ts` now invokes all implemented suites. The owner workflow file
  (`.github/workflows/g1-deployed-qualification.yml`) was not modified in this
  slice; wiring deployed seams/fixtures for the new suites (R2/egress/lifecycle
  probes, browser session fixture, manual browser/Slack phases) is noted for
  EM/CoS follow-up. The workflow cleanup shell mirrors the R1-7a cleanup
  pattern; a dedicated `cf` cleanup-adapter CLI and receipt cleanup-block
  backfill after deletion remain follow-ups. Unconfirmed cleanup must
  quarantine and force-delete.
- Synthetic D1 lease rows are used for deterministic cap refusals without
  starting extra containers; concurrent real-container proof remains a staging
  step. Lease renewal stop polls with the real timing seam (up to the lease
  half-life).
- No merge, no production change, and no dispatch occurred in this slice.
