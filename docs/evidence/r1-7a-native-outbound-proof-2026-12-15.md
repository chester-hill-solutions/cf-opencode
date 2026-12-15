# R1-7a native outbound proof — PASSED (2026-12-15)

**Grade:** native qualification evidence for the pinned disposable fixture and
profile below. **G1 remains OPEN** overall (cross-tenant isolation R1-9, quotas
R1-8, deployed lifecycle R1-3 and production readiness are separate).

## Run

- Workflow `R1-7a Native Outbound Proof`, confirm-gated `workflow_dispatch` on
  `main` merge `febaa6a`, run **49448112800**:
  https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49448112800
- Job `native-outbound-proof`: **success** (1m02s).
- Stages: preflight resources absent → deploy → worker route ready (3×
  unauthenticated `POST /prepare` 401) → prepare `ok:true, stage:prepared` →
  verify `ok:true, stage:verified, qualificationPassed:true` → cleanup →
  receipt uploaded.
- Image: `registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-metadata-candidate@sha256:4fe5c456f39903be5cbbb5027a5d00f1961ac37fb63c7e6a3493c09af2903f24`
  (derived by `scripts/provider-egress-qualification/fixture-identity`; frozen
  metadata candidate).
- Profile: `custom-1cpu-2gib`, `enableInternet:false`, fixed host
  `provider.aboiteau`, container `ProviderEgressQualification`, model
  `r1-7a-probe`, controller SHA256 `0ec5e1e2…`, binary SHA256 `39615975…`.
- Synthetic values only: `API_TOKEN` and `PROVIDER_PROXY_API_KEY` generated per
  run; no production secret or paid provider call.

## Probe matrix (uid 1001 inside the container)

All results are the expected value; `qualificationPassed:true`.

| Probe | Result |
|---|---|
| `agentUID1001` / `cwdIsWorkspace` | true / true |
| `configHasScopedToken` | true |
| `stateHasUpstreamSecret` (44 state files scanned, complete) | **false** |
| `envHasUpstreamSecret` | **false** |
| `sameUIDProcHasUpstreamSecret` (3 same-UID envs, 2 peer cmdlines; own cmdline excluded) | **false** |
| `sameUIDProcScanCompleted` / `ownEnvironmentRead` / `ownCmdlineExcluded` | true / true / true |
| `repoBunTestCanReadUpstreamSecret` (completed) | **false** |
| `httpJson` / `sse` (5 chunks) | true / true |
| `wrongTokenRejected` / `wrongModelRejected` / `wrongPathRejected` | true |
| `hostSpoofRejected` / `wrongMethodRejected` | true |
| `exampleHttpBlocked` / `openaiHttpsBlocked` | true |
| `rawIPHttpsBlocked` / `rawIPTCPBlocked` | true |
| `sdkMarker` / `archiveSecretAbsent` / `archiveContainsScopedConfig` | true |
| `expiredGrantRejected` / `scopeTokenMismatchRejected` / `upstreamUnavailable` / `restoredProxyHealthy` | true |
| `artifactMatches` | true |

The earlier `sameUIDProcHasUpstreamSecret:true` in run 49440035501 was a probe
self-reference false positive (`bun -e <probe source>` embedded the marker in
its own `/proc/cmdline`); #581 split env/cmdline reads and excluded the probe's
own cmdline while still scanning peer cmdlines.

## Cleanup and cost

- Orphan container application from an earlier failed cleanup was removed and
  verified absent before the run (applications list empty, Worker 404, no
  matching DO namespace).
- Workflow cleanup runs on all paths and force-deletes both the Durable-Object
  container application and the Worker, removing generated `cloudflare.config`
  artifacts and secrets file; run 49448112800 cleanup step **success**.
- Disposable Worker + container existed for the prepare/verify window
  (~40s). No image repin, no production deploy, no provider spend.

## What this proves and does not

**Proven (Worker-side boundary, pinned fixture/profile):**
- The container holds only a short-lived scoped `prx_` token; the synthetic
  provider key is not in state files, process env, peer cmdlines, checkpoint
  archive, or repository code run via `bun test`.
- Direct HTTP/HTTPS to public IPs and raw TCP egress are blocked; only the
  fixed proxy host works; wrong token/model/path/method/host spoof and expired
  or mismatched grants are rejected; JSON and SSE (`5` chunks) complete; the
  SDK marker completes; restore/proxy-healthy checks pass.
- Self-approval residual remains recorded in design §8.1 and is unchanged.

**Not proven / still open:**
- Cross-tenant isolation (R1-9), quota enforcement (R1-8, quota core merged
  without route wiring), deployed lifecycle/upgrade evidence (R1-3), and
  broader production readiness. G1 remains **OPEN**.
- This is one pinned fixture image/profile, not a general claim for arbitrary
  provider/webhook/browser/MCP egress or for untrusted multi-tenant operation.

## Reproduce

Dispatch `r1-7a-native-outbound-proof.yml` on `main` with
`confirm=run-disposable-cloudflare-container` (single disposable run; cleanup
is forced on all paths).