# R1-7 deployed egress/credential probes — disposable staging fixture

Status: **authored, not dispatched**. No real Cloudflare resource, credential,
provider call, GitHub push or Slack workspace was used while authoring.

## Purpose

Make the broader R1-7 checks in `scripts/g1-qualification/r1-7.ts` executable on
the pinned production `base`/`evented` images and `custom-1cpu-2gib` profile
without test-only production routes, real credentials or paid calls.

The deployed path uses two synthetic pieces on a disposable staging target:

1. **Staging app checks** through the existing staging Worker HTTP target:
   - signed GitHub review and ticket webhook ingress (`SYNTHETIC_*` staging
     vars, derived per-route HMAC secrets) with no outbound fetch to a synthetic
     SSRF sink;
   - MCP, `/mcp/branches` synthetic grant and agent-tool token-boundary checks.
2. **Candidate-image fixture Worker** (`scripts/g1-qualification/egress-fixture-worker.ts`),
   deployed as a separate run-scoped staging Worker by
   `scripts/g1-qualification/egress-fixture-deploy.ts`:
   - pins the candidate `base` and `evented` digests plus profile/commit and
     verifies `/app/control-server.ts` and `/app/src/provider-egress.ts` hashes;
   - runs the existing provider-egress qualification probe/result/scan rules in
     uid 1001 on both candidate images with a synthetic upstream, scoped
     provider grant, synthetic Git smart-HTTP upstream/grant, browser attachment
     fixture and loopback control token;
   - observes the self-approval residual (`OPENCODE_PASSWORD` readable from
     same-uid `/proc`, loopback OpenCode API authenticated) and records it with
     `pass: false`, `approvalBoundaryClaimed: false`, `excludedFromClaim: true`;
   - starts a separate trusted-placement container with `enableInternet: true`
     and a readable synthetic credential, recording the trusted residual (not an
     isolated-egress pass) and the required-browser fail-closed check.

No production `src/` code, Worker route or configuration is changed. The fixture
Worker is isolated, run-scoped (`g1q-...`), refuses official production
account/worker names without shared-account approval, has a 30-minute alarm
cleanup, a one-shot prepare/verify tombstone, and a guarded `--teardown`.

## Files

- `scripts/g1-qualification/egress-fixture-contract.ts` — shared receipts,
  synthetic staging vars (`r1_7StagingVars`), branch grants, markers.
- `scripts/g1-qualification/egress-fixture-probes.ts` — self-contained uid 1001
  probe (provider/git/browser/self-approval/control token boundary).
- `scripts/g1-qualification/egress-fixture-worker.ts` — fixture DO/Worker,
  synthetic provider and Git upstreams, SSRF sink counter, cleanup.
- `scripts/g1-qualification/egress-fixture-deploy.ts` — render/deploy/teardown
  CLI and `--print-staging-vars`.
- `scripts/g1-qualification/deployed-egress.ts` — HTTP adapter implementing the
  existing `EgressSeams` contract plus native-evidence extras.
- `scripts/g1-qualification/r1-7-deployed.ts` — deployed check recording with
  path-specific observed claims and residuals.
- `scripts/g1-qualification/r1-7.ts` — uses deployed checks when an injected
  deployed seam is present or `G1_EGRESS_FIXTURE_URL` is set; existing offline
  fake path is unchanged.
- Offline tests: `deployed-egress.test.ts`, `egress-fixture-deploy.test.ts`.

## Offline verification

```sh
bun test scripts/g1-qualification/*.test.ts
bun run typecheck
bun run check:quality
bun scripts/g1-qualification/preflight.ts --repo-only
```

No network, `cf`, Cloudflare account or paid call is used by these tests.

## Exact EM wiring for a disposable staging run (workflow changes flagged)

Shared `run.ts` and `runner.ts` were **not** edited. Current `run.ts` already
works unchanged when the fixture URL is in the job environment because
`runR17` lazily creates `DeployedEgress` from `G1_EGRESS_FIXTURE_URL` and
`G1_EGRESS_FIXTURE_TOKEN` (fallback: `G1_OPERATOR_TOKEN`). The following shared
wiring is needed before a real workflow dispatch:

1. **Staging app fixture vars** — set the protected environment variable
   `G1_WORKER_VARS_JSON` to the default staging vars merged with the output of:

   ```sh
   G1_STAGING_URL=https://<staging-worker>.<subdomain>.workers.dev \
     bun scripts/g1-qualification/egress-fixture-deploy.ts --print-staging-vars
   ```

   This adds `GITHUB_REVIEW_WEBHOOK_KEY`, `TICKET_INTAKE_WEBHOOK_KEY`,
   `TICKET_INTAKE_REPOSITORY`, `WORKSPACE_PINNED_STARTS=true`,
   `BRANCH_MCP_GRANTS` (synthetic valid/expired/foreign tokens) and
   `AGENT_TOOLS_ORIGIN`/`AGENT_TOOLS_CONVERSATIONS`. Without these, branch tests
   return 404 and webhook tests fail closed; keep `MCP_ENABLED=1`,
   `TENANCY_MODE=strict`, `CONTAINER_INSTANCE_PROFILE=custom-1cpu-2gib`,
   `APP_ORIGIN` and `EMAIL_FROM` as today. No new GitHub secret is required.

2. **Deploy the run-scoped fixture after the main staging deploy** (only when
   `r1-7` is selected and not `teardown_only`):

   ```yaml
   - name: Deploy disposable R1-7 egress fixture
     if: ${{ !inputs.teardown_only && (inputs.suite_filter == '' || contains(inputs.suite_filter, 'r1-7')) }}
     run: |
       set -euo pipefail
       OUT=$(bun scripts/g1-qualification/egress-fixture-deploy.ts --deploy)
       echo "$OUT"
       echo "G1_EGRESS_FIXTURE_URL=$(printf '%s' "$OUT" | jq -r .fixtureURL)" >> "$GITHUB_ENV"
   ```

   The fixture deploy reads the same `G1_RUN_ID`, `G1_STAGING_ACCOUNT_ID`,
   `G1_STAGING_URL`, `G1_IMAGE_PROFILE`, `G1_CANDIDATE_COMMIT`,
   `G1_OPERATOR_TOKEN`, shared-account approval and repo pins as staging deploy.
   It generates fresh synthetic provider/git secrets internally, writes them
   only to a temporary `0600` secrets file, and removes generated artifacts.

3. **Run suites unchanged**: `bun scripts/g1-qualification/run.ts`. The R-1-7
   fixture environment is inherited from `G1_EGRESS_FIXTURE_URL`; the R1-7
   receipt contains path-specific claims and residuals.

4. **Teardown on all paths** inside the existing `if: ${{ always() }}` cleanup
   step, before deleting local staging artifacts:

   ```sh
   bun scripts/g1-qualification/egress-fixture-deploy.ts --teardown
   ```

   It deletes the exact run-scoped fixture Worker and container applications,
   verifies both are absent, and removes generated config/secrets only when the
   generated marker is present. The fixture DO also has a 30-minute alarm
   cleanup fallback. Unconfirmed teardown is non-zero and must be quarantined
   and force-deleted manually.

Optional local dry run (no `cf`, no files):

```sh
G1_RUN_ID=g1q-example-123456 \
G1_STAGING_ACCOUNT_ID=<disposable-account> \
G1_STAGING_URL=https://g1q-example-worker.workers.dev \
G1_IMAGE_PROFILE=custom-1cpu-2gib \
G1_CANDIDATE_COMMIT=$(git rev-parse HEAD) \
G1_OPERATOR_TOKEN=<staging-operator-token> \
bun scripts/g1-qualification/egress-fixture-deploy.ts --dry-run
```

Then dispatch `.github/workflows/g1-deployed-qualification.yml` after adding the
two steps above and the staging vars, with `confirm=run-disposable-g1-qualification`
and `suite_filter=r1-7` first. Do not dispatch from this branch/slice.

## Claims and explicit residuals

Path-specific claims (all must be `pass` except self-approval):
- identity: both candidate `base` and `evented` paths observed, profile/commit
  and source hashes match;
- provider isolated: scoped provider token only, no synthetic upstream marker in
  state/env/peers/workspace/checkpoint archive/bun test, fixed-host JSON+SSE+SDK,
  wrong token/model/path/method/host and direct HTTP/HTTPS/TCP denials, expired
  and mismatched grants, outage and restored proxy;
- provider trusted: residual observed only, never an isolated pass;
- Git: real `git ls-remote` through production Git clone env/proxy against the
  synthetic upstream succeeds with scoped grant; upstream marker absent from
  env/config/workspace/peers/checkpoint; push/scope/path/token/direct denials;
- webhooks: signed review and ticket pings accepted; missing/bad/oversize
  rejected; synthetic SSRF sink receives zero outbound requests;
- browser: required browser fails closed in candidate control server, env
  strips inline secret, token file is `0600`, wrong loopback token denied, no
  Chromium in image;
- MCP/branch/agent-tool: absent/operator/revoked/foreign MCP, branch grant
  expiry/foreign/valid boundaries, agent-tool missing-header/tenant/operator/
  unknown-token rejections, fixture control-token absence and scoped tool-token
  derivation.

Explicit residuals:
- trusted provider placement with `enableInternet=true` remains readable in the
  container and is not an isolated pass;
- Chromium/browser execution remains outside the workspace egress interceptor;
- signed ping webhook checks do not exercise a seeded automation receipt/dedup
  rule;
- the staging app's positive agent publish-tool call is not invoked externally
  because the per-conversation control token is never exported; derivation and
  absence are observed in the candidate-image fixture;
- self-approval (`OPENCODE_PASSWORD` readable + loopback OpenCode auth) is
  observed and explicitly excluded; the check always reports `pass: false` and
  G1 stays OPEN until external receipts are verified.