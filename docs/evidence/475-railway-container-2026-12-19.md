# #475 Railway container/PaaS profile evidence — 2026-12-19

> Status: synthetic offline fixture observed on one isolated Railway project;
> systemd host profile remains **Not run**; no #475 gate transition.
> Sanitized: no workspace/account/project/service/volume/deployment IDs,
> tokens, keys, private local paths or raw state artifacts are recorded here.

## Revision and scope

- Base and packaged source revision (Dockerfile `SOURCE_REVISION`):
  `1c5770439b7ccf3ae9e2c1ddc411942100b8b36a` (`origin/main` at pickup).
- Work branch: `delivery/475-railway-container-p0`.
- Branch changes for this slice: container profile files under
  [deploy/standalone/container](../../deploy/standalone/container/Dockerfile),
  static contract test, [container profile acceptance](../container-profile-acceptance.md)
  and this evidence. No product runtime, dependency, lockfile, Worker,
  Cloudflare or roadmap gate changes.
- Subject: packaged standalone offline fixture `0.1.0` from
  `scripts/standalone-install/build.ts` with Bun 1.4.5 in
  `oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643`.
  Synthetic fixture binding only; no real customer data, production state,
  real credentials, Cloudflare resources or credentials were used.
- The container files were built from the committed container build context;
  image build cloned the public repository at the pinned base revision and
  `build.ts` recorded that revision in `provenance.json`. Image build
  required network (public source, locked Bun dependencies, Debian packages);
  runtime made no outbound calls.

## Method

1. Confirmed logged-in Railway CLI 5.75.0, the authorized workspace,
   existing project count 46 (no matching project), and captured workspace
   usage baseline. Dry-run/list reads used explicit IDs where the CLI accepts
   them; all Railway calls carried
   `RAILWAY_CALLER=skill:use-railway@1.9.0` and stable
   `RAILWAY_AGENT_SESSION=aboiteau-475-railway-20261219`.
2. Created one isolated project named `aboiteau-railway-qual-2026-12-19`
   under that workspace, added one service `aboiteau-fixture` and one
   persistent volume `aboiteau-fixture-volume` mounted at `/data`
   (status Ready). No other project or workspace resource was touched and no
   spending limit was changed.
3. Built the multi-stage container image from the uploaded container context
   (Dockerfile builder): builder stage fetched the pinned public source at
   `1c5770439b7ccf3ae9e2c1ddc411942100b8b36a`, asserted clean tree, installed
   locked dependencies, compiled and verified the standalone fixture bundle;
   final stage exposes no public domain, runs loopback `127.0.0.1:8787` only,
   and requires the persistent volume at `/data`.
4. Startup contract observed in container logs: Railway mounted the volume at
   `/data`, entrypoint made it owner-only uid/gid 10001 and ran the packaged
   installer as uid/gid 10001. First boot logged `{"ok":true,"changed":true,
   "version":"0.1.0"}` and `{"listening":"127.0.0.1:8787","fixture":true}`;
   ephemeral random synthetic fixture tokens were generated inside the volume
   at `/data/aboiteau/state/fixture-binding.json` (0600) and never printed or
   retained locally. No public domain was attached.
5. Probed over `railway ssh` with the container-local
   `/opt/aboiteau-probe/probe.ts` script. All HTTP requests went to
   `127.0.0.1:8787` inside the container; origin/address-claim rules were not
   weakened. Post-run the probe source was refactored into helper functions
   and `process.stdout.write`/`process.stderr.write` to satisfy the repository
   lint ratchet; requests, checks and output fields were unchanged and the
   deployed image carried the immediately preceding semantically equivalent
   probe.
6. Deployment lifecycle observed with explicit scopes and polling to observed
   `SUCCESS`: the first image deploy ended `SUCCESS`; two probe-fix image
   deploys each ended `SUCCESS`. Probe development observations (kept
   truthful): the first probe checked authorized `GET /events` before any
   accepted turn and saw `404`; the second probe had a response-listener race
   in its own SSE helper. Neither changed product code. The committed probe
   attaches its SSE listener inside the response callback and, matching the
   fixture tests and clean-host order, submits an accepted synthetic turn
   before probing authorized SSE.
7. Before the recorded baseline, the synthetic volume contents
   `/data/aboiteau` and `/data/railway-qualification.json` were removed inside
   the container and the service restarted so `install` recreated fresh state
   (first install `changed:true`). Then ran `probe.ts first`; ran
   `railway restart` and `probe.ts verify`; ran `railway redeploy` (new
   deployment observed `SUCCESS`) and `probe.ts verify` again.
8. Captured sanitized container stat/process output, usage before cleanup,
   deleted the project, confirmed deletion, captured usage after deletion,
   and removed the temporary local upload context.

## Sanitized results

### Clean-state baseline — `probe.ts first` (exit 0, `ok:true`)

```json
{"mode":"first","ok":true,"platform":{"os":"linux","arch":"x64","bun":"1.4.5"},"volume":{"mountPath":"/data","mounted":true,"filesystem":"ext4"},"process":{"pid1UidMatches":true,"pid1GidMatches":true,"pid1PrivateUmask":true,"pid1DirectProductExec":true,"lockNamesPid1":true},"statePrivacy":{"stateDirectoryOwnerOnly":true,"profileOwnerOnly":true,"databaseOwnerOnly":true,"dataVersion":"1","stateEntriesRegular":true,"stateEntryCount":4},"listener":{"loopbackOnly":true,"count":1},"http":{"health":{"status":200,"body":"ok"},"exactOriginHealth":200,"refusals":{"forwarded":403,"x-forwarded-for":403,"x-real-ip":403,"cf-connecting-ip":403,"origin":403,"host":403},"unauthorizedEvents":{"status":401,"eventStream":false},"wrongBearer":401,"readerPost":403,"unknownConversation":404,"sse":{"status":200,"contentType":"text/event-stream","connected":true}},"turn":{"submitStatus":200,"state":"running","retainedBeforeRestart":true}}
```

### After Railway restart — `probe.ts verify` (exit 0, `ok:true`)

Health returned 200 after restart; probe reported the same fields all true,
including `persistence:{"sqliteInodeUnchanged":true,
"turnRetainedAfterRestart":true,"turnState":"running"}`, process uid/gid
10001, private umask 0077, state/volume modes, loopback-only listener and
all refusal/auth/SSE statuses identical to baseline.

### After Railway redeploy — new deployment observed `SUCCESS`, `probe.ts verify` (exit 0, `ok:true`)

Startup logs from the redeployed container:

```json
{"ok":true,"version":"0.1.0","changed":false}
{"listening":"127.0.0.1:8787","recovered":true,"maintenance":"current","fixture":true}
```

Probe again reported all checks true and
`persistence:{"sqliteInodeUnchanged":true,"turnRetainedAfterRestart":true,"turnState":"running"}`.
Repeat install on the new container returned `changed:false`, confirming
the persistent release/state remained on `/data` across redeploy.

### Container stat/process capture (sanitized)

```text
700 10001:10001 directory /data
700 10001:10001 directory /data/aboiteau
700 10001:10001 directory /data/aboiteau/state
600 10001:10001 regular file /data/aboiteau/state/fixture-binding.json
600 10001:10001 regular file /data/aboiteau/state/workspace-tools.sqlite
600 10001:10001 regular file /data/aboiteau/state/data-version
600 10001:10001 regular file /data/aboiteau/state/serve.lock
current=releases/0.1.0
state-symlinks=0
pid1-cmdline=/data/aboiteau/current/bin/aboiteau
Umask: 0077
Uid: 10001 10001 10001 10001
Gid: 10001 10001 10001 10001
```

### Platform and resource observations

| Observation | Sanitized result |
| --- | --- |
| Deployment status | Image deploys and final `railway redeploy` observed `SUCCESS`; no healthcheck/public domain configured. |
| Builder | Dockerfile builder detected; image digest recorded internally and not copied to repo. |
| Persistent volume | Single Railway volume `aboiteau-fixture-volume`, mount `/data`, filesystem ext4, status Ready; retained release/state across restart and redeploy. |
| Process/listener | PID 1 `/data/aboiteau/current/bin/aboiteau`, uid/gid 10001, umask 0077; only TCP listener `127.0.0.1:8787`; no UDP/other listener assertion beyond probe's TCP 8787 loopback check. |
| Tokens | Ephemeral random synthetic `fixture-binding.json` 0600 inside volume only; not in image, logs, probe output, repository or evidence. |
| Usage before work | Authorized workspace billing period current at 2026-12-19: `currentUsageDollars=74.43877889051983`, limits hard 150 / soft 100. |
| Usage after run (pre-deletion) | `currentUsageDollars=74.52694237380199`, limits unchanged hard 150 / soft 100. |
| Usage after deletion | `currentUsageDollars=74.52694237380199` (deleted resources can still contribute to period cost); delta for the run approx `+$0.088`; limits unchanged. No spending-limit change was made. |

### Cleanup confirmation

- `railway delete --project ... --yes --json` accepted scheduled deletion
  (project then showed a future `deletedAt` grace timestamp). Because the
  task requires the project gone and the authorized action is immediate
  deletion of this one isolated project, `projectDelete` mutation was called
  and returned `true`.
- Read-back: `railway project list --json` returned count 46 (matching
  baseline before creation) with zero matches for the project name or id;
  API `project` read was not authorized/absent for the deleted project.
  Volume/service belong to the deleted project and no Railway project or
  resource from this run remains active. Temporary local upload context was
  removed. No other project was modified.

## Local verification after the run (not hosted PR CI)

- Focused Bun suite `tests/standalone-container.test.ts`,
  `tests/standalone-install-*.test.ts`, `tests/standalone-fetch.test.ts`,
  `tests/standalone-services.test.ts` and `tests/work-register.test.ts`:
  91 pass, 1 skip (Caddy adaptation absent on PATH/optional), 0 fail across
  14 files (3,312 assertions); post-refactor container/fixture/host/register
  rerun 16 pass.
- `bunx eslint` and strict `tsc` on the changed container probe/test:
  clean; `bun run check:config` passed; `bun run check:quality` passed
  (tenancy 445 files / 14 allowlisted legacy / 0 violations; lint-ratchet
  1,702 files / 864 existing identities / no new debt; graders 16 pass / 17
  mutations rejected; strict-types 189 existing / no new debt; DRY,
  telemetry and file-size passed); `bun run typecheck` passed;
  `git diff --check` passed.
- Hosted PR CI was not run by this subagent; parent owns PR/CI. No code or
  docs checks change the Railway runtime evidence or gate status.

## Limitations and honest non-claims

- **Not a systemd host run**: every row of the
  [clean-host acceptance checklist](../clean-host-acceptance.md#acceptance-checklist)
  remains **Not run** on a designated host. Container-profile evidence does
  not qualify systemd activation, Caddy TLS/HTTP2/trust/rate-limit-through-proxy,
  journald, BPF unit properties, SIGKILL auto-restart, host upgrade/rollback,
  backup/restore, unresolved-hold restoration or host teardown/deletion.
- **#456 physical storage-loss durability is not proven**: restart/redeploy
  shows the opaque Railway volume retained a synthetic running turn and the
  SQLite inode. That is not power/host/volume loss, fsync durability under
  fault, backup freshness or recovery after physical loss. #456 remains held.
- **#455 independent custody is not satisfied**: a Railway project/volume
  under the same workspace/account is not independent custody. #455 remains
  open.
- **Not run on Railway**: independent release signature/trust-anchor
  verification, production signing key, graceful SIGTERM platform proof,
  SIGKILL auto-restart, two-version upgrade/rollback, negative bundle/lock
  controls, backup/restore/fresh-host restore, unresolved hold and production
  identity/tenants/email/provider/executor/OpenCode/browser/telemetry. No
  Cloudflare surface, dependency, lockfile or gate was changed.
