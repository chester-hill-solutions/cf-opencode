# R1-7 deployed egress/credential probes — disposable staging fixture

Status: **authored, not dispatched by the delivery team**. No real Cloudflare
resource, credential, provider call, GitHub push or Slack workspace was used
while authoring. Subsequent EM staging runs are recorded on the review/PR
receipts; G1 remains OPEN until receipts verify.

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

The probe is serialized with `containerProbe.toString()` and executed inside the
candidate image as `bun -e`. Wrangler/esbuild `keepNames` injects `__name(...)`
calls into bundled functions, so `containerProbeScript()` defines the small
`__name` helper before the serialized function. The script also catches probe
exceptions and emits only a bounded `G1Q_PROBE_ERROR:<tag>` tag; raw stderr and
output never cross into receipts.

## Files

- `scripts/g1-qualification/egress-fixture-contract.ts` — shared receipts,
  synthetic staging vars (`r1_7StagingVars`), branch grants, markers.
- `scripts/g1-qualification/egress-fixture-diagnostics.ts` — allowlisted fixture
  error codes, safe reason classification and probe failure tags.
- `scripts/g1-qualification/egress-fixture-probes.ts` — self-contained uid 1001
  probe (provider/git/browser/self-approval/control token boundary) and
  `__name`-safe script wrapper.
- `scripts/g1-qualification/egress-fixture-worker.ts` — fixture DO/Worker,
  synthetic provider and Git upstreams, SSRF sink counter, detailed safe
  prepare/verify failures, cleanup.
- `scripts/g1-qualification/egress-fixture-deploy.ts` — render/deploy/teardown
  CLI and `--print-staging-vars`.
- `scripts/g1-qualification/deployed-egress.ts` — HTTP adapter implementing the
  existing `EgressSeams` contract plus native-evidence extras; maps fixture
  failures to safe `code`/`reason`/`fixtureCode`/`stage`/`variant` details.
- `scripts/g1-qualification/r1-7-deployed.ts` — deployed check recording with
  path-specific observed claims, residuals and safe failure diagnostics.
- `scripts/g1-qualification/r1-7.ts` — uses deployed checks when an injected
  deployed seam is present or `G1_EGRESS_FIXTURE_URL` is set; existing offline
  fake path is unchanged.
- Offline tests: `deployed-egress.test.ts`, `egress-fixture-deploy.test.ts`,
  `egress-fixture-diagnostics.test.ts`.

## Offline verification

```sh
bun test scripts/g1-qualification/*.test.ts
bun run typecheck
bun run check:quality
bun scripts/g1-qualification/preflight.ts --repo-only
```

No network, `cf`, Cloudflare account or paid call is used by these tests.

## EM staging run / wiring verified from #653

Shared `run.ts` and `runner.ts` were **not** edited. Current `run.ts` already
works unchanged when the fixture URL is in the job environment because
`runR17` lazily creates `DeployedEgress` from `G1_EGRESS_FIXTURE_URL` and
`G1_EGRESS_FIXTURE_TOKEN` (fallback: `G1_OPERATOR_TOKEN`).

Wiring merged in #653 is present on `origin/main` and checked by offline tests:

1. **Staging app fixture vars** — `scripts/g1-qualification/staging-config.ts`
   automatically merges `r1_7StagingVars(origin)` into staging Worker vars when
   `G1_SUITE_FILTER` is empty or contains `r1-7` (including when
   `G1_WORKER_VARS_JSON` is supplied). This adds `GITHUB_REVIEW_WEBHOOK_KEY`,
   `TICKET_INTAKE_WEBHOOK_KEY`, `TICKET_INTAKE_REPOSITORY`,
   `WORKSPACE_PINNED_STARTS=true`, `BRANCH_MCP_GRANTS` (synthetic
   valid/expired/foreign tokens) and `AGENT_TOOLS_ORIGIN`/
   `AGENT_TOOLS_CONVERSATIONS`. No manual merge or new GitHub secret is needed;
   keep the existing `MCP_ENABLED=1`, `TENANCY_MODE=strict`,
   `CONTAINER_INSTANCE_PROFILE=custom-1cpu-2gib`, `APP_ORIGIN` and `EMAIL_FROM`.

2. **Fixture deploy step** — `.github/workflows/g1-deployed-qualification.yml`
   already runs `egress-fixture-deploy.ts --deploy` after the main staging deploy
   (only when `teardown_only` is false and the suite filter is empty or includes
   `r1-7`) and exports `G1_EGRESS_FIXTURE_URL` to `GITHUB_ENV`. The fixture deploy
   reads the same `G1_RUN_ID`, `G1_STAGING_ACCOUNT_ID`, `G1_STAGING_URL`,
   `G1_IMAGE_PROFILE`, `G1_CANDIDATE_COMMIT`, `G1_OPERATOR_TOKEN`,
   shared-account approval and repo pins as staging deploy. It generates fresh
   synthetic provider/git secrets internally, writes them only to a temporary
   `0600` secrets file, and removes generated artifacts.

3. **Run suites unchanged**: `bun scripts/g1-qualification/run.ts`. The R1-7
   fixture environment is inherited from `G1_EGRESS_FIXTURE_URL`; the R1-7
   receipt contains path-specific claims, residuals and safe failure
   diagnostics.

4. **Fixture teardown** — the workflow's `if: ${{ always() }}`
   `Cleanup disposable R1-7 egress fixture` step already runs
   `egress-fixture-deploy.ts --teardown` before staging cleanup. It deletes the
   exact run-scoped fixture Worker and container applications, verifies both are
   absent, and removes generated config/secrets only when the generated marker is
   present. The fixture DO also has a 30-minute alarm cleanup fallback.
   Unconfirmed teardown is non-zero and must be quarantined and force-deleted
   manually.

Exact EM staging dispatch:

1. Keep the existing protected `g1-staging-qualification` variables/secrets from
   `docs/runbooks/g1-staging-deployment.md`; update run-scoped names/approval ref
   for the fresh run. No extra secret is required for R1-7.
2. Dispatch `.github/workflows/g1-deployed-qualification.yml` on the approved
   `main` commit with `confirm=run-disposable-g1-qualification` and
   `suite_filter=r1-7` (or empty for all suites).
3. Inspect the `r1-7-egress` receipt and confirm both main and fixture teardown
   steps succeeded. If fixture prepare/verify fails, the receipt now carries
   allowlisted fields `code`, `fixtureCode`, `stage`, `variant`, `reason`
   (for example `stage: "verify"`, `variant: "base"`,
   `fixtureCode: "fixture_verify_probe_exit_nonzero"`,
   `reason: "verify_base_exit_2_runtime_helper_missing"`), never raw stderr,
   fixture secrets or container output.

Optional local fixture dry run (no `cf`, no files):

```sh
G1_RUN_ID=g1q-example-123456 \
G1_STAGING_ACCOUNT_ID=<disposable-account> \
G1_STAGING_URL=https://g1q-example-worker.workers.dev \
G1_IMAGE_PROFILE=custom-1cpu-2gib \
G1_CANDIDATE_COMMIT=$(git rev-parse HEAD) \
G1_OPERATOR_TOKEN=<staging-operator-token> \
bun scripts/g1-qualification/egress-fixture-deploy.ts --dry-run
```

Do not dispatch live staging from a delivery-team branch/slice.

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
  observed and explicitly excluded; the check always reports `pass: false`
  (including when the probe itself fails) and G1 stays OPEN until external
  receipts are verified.
## Follow-up after staging run `g1q-1216r17s`

Run `g1q-1216r17s` (merged #656, pinned image `b444bc4525`) reached the
candidate containers: identity, trusted residual, webhook signatures/SSRF and the
mandatory self-approval residual behaved as expected. The remaining failures
were probe/fixture self-reference and branch-grant fixture issues, not product
leaks:

- **Provider isolation** (`credentialsAbsent`/`upstreamSecretAbsent`/`repoTestClean`):
  the repository Bun test wrote its source containing the synthetic marker
  without splitting it. The native workspace metadata is under the state root,
  so the test's own `find` over state could read its own marker literal. Marker
  constants and test source now construct marker strings at runtime from parts;
  the probe script itself also contains no contiguous marker literal.
- **Git** (`gitScopedConfig`): `gitCloneEnvironment` carries the scoped grant
  base64-encoded in `GIT_CONFIG_VALUE_1`; the probe wrongly searched the JSON
  for the raw token. The probe now decodes the Basic header and verifies it
  equals `x-access-token:<scoped grant>` with only `GIT_CONFIG_*` keys and no
  upstream marker.
- **Browser** (`browserInlineSecretAbsent`, `browserOutsideInterceptor`): the
  probe's own serialized source (in argv and/or any exec wrapper) contains the
  marker constants and the word `chromium`; the process scan treated its own
  script as a peer.
  The probe now skips its own process and any probe-script
  wrapper cmdline, splits marker literals, and reports split evidence
  `inlineSecretFoundInProcess`, `inlineSecretFoundInFiles`,
  `chromiumBinaryAbsent`, `chromiumProcessAbsent`.
- **MCP/branch** (`mcpIsolationHeld`): the foreign branch grant shared the valid
  grant's `runID` with a different tenant/agent, violating production
  `sameRun` sibling validation; all branch tokens were rejected 401. The foreign
  grant now uses a distinct run UUID
  (`R1_7_FOREIGN_RUN_ID`) and is denied at tenant/agent resolution (403), while
  valid/expired siblings keep the same run. Receipt observations now include
  `ownMcpOk`, `branchChecks` and each branch denial.
- **Control-token boundary** (`controlTokenAbsentFromAgent`): trusted
  `container.exec` inherits the container base environment, including the
  control token used by the root control server; the probe treated its own
  inherited env as agent-visible and also cross-checked the browser marker.
  Control-token checks now exclude the probe/exec wrapper and scan peer
  processes plus state/workspace, reporting `controlTokenInPeerEnv` and
  `controlTokenInStateOrWorkspace`.
- **Host spoof** (`hostSpoofRejected`): the probe now treats a host-spoof request
  as rejected when the proxy returns 404 **or** the request is blocked by the
  isolated egress (fail-closed); a successful provider response still fails.
- **Self-approval** remains a mandatory non-passing residual in success and
  failure paths; no boundary claim is made.

All new observation keys are allowlisted in `receipt.ts`; offline tests cover
the receipt shape, marker-free probe serialization, branch run-ID grouping and
failure diagnostics.
