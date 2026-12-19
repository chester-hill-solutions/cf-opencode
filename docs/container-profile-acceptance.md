# Container/PaaS profile acceptance (#475)

> Status: 2026-12-19 · profile defined and exercised once on Railway for the
> synthetic offline fixture. The systemd clean-host checklist in
> [clean-host-acceptance.md](clean-host-acceptance.md) remains **Not run on a
> designated host**; this container profile is a distinct, narrower surface.
> No #475 gate transition is claimed.

## Purpose and scope

The packaged standalone fixture is run-anywhere, not tied to a dedicated
systemd machine. This profile defines the container/PaaS surface for the same
synthetic offline fixture built by
[`scripts/standalone-install/build.ts`](../scripts/standalone-install/build.ts):
no tenants or accounts, no real customer data, no production state or
credentials, and no Cloudflare resources or credentials. The synthetic
fixture binding is rehearsal-only and never a production identity.

The container profile deliberately differs from the systemd host profile:

- **Process model**: a Linux container with the packaged binary as PID 1
  (no shell or arguments) running as unprivileged uid/gid 10001, not a
  systemd unit with root-managed activation, cgroup BPF rules or journald.
- **State**: an owner-only 0700 state tree and 0600 files on a Railway
  persistent volume mounted at `/data`, not `/var/lib/aboiteau` on host disk.
- **Binding**: an ephemeral random synthetic `fixture-binding.json` (0600)
  generated inside the volume on first boot and never baked into the image,
  logged or committed, instead of a systemd drop-in overlay.
- **Ingress**: loopback `127.0.0.1:8787` only, checked through
  `railway ssh`/container-local probe. No public domain, TLS proxy, Caddy or
  ingress policy is in this profile. Origin, Host and address-claim refusal
  rules are unchanged and still enforced by the product listener.
- **Lifecycle**: platform restart and redeploy retain the volume state; this
  is not systemd `Restart=on-failure`, `systemctl` semantics, SIGKILL
  supervision, host reboot or physical storage-loss proof.

## Implementation and reproducible build

- [deploy/standalone/container/Dockerfile](../deploy/standalone/container/Dockerfile):
  multi-stage build using the same pinned
  `oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643`
  base as the repository harness Dockerfile. The builder stage fetches the
  pinned public source revision (`SOURCE_REVISION`, default
  `1c5770439b7ccf3ae9e2c1ddc411942100b8b36a`), asserts a clean tree, runs
  `bun install --frozen-lockfile --ignore-scripts` and builds the standalone
  fixture bundle with `scripts/standalone-install/build.ts` (Bun 1.4.5
  pinned, release version `0.1.0`). The final stage contains the verified
  bundle owned by uid/gid 10001 and only small local tools
  (`curl`, `sqlite3`, `util-linux`, `procps`, `ca-certificates`).
  **Image build requires outbound network** to fetch source and locked
  dependencies and Debian packages; runtime makes no outbound calls.
- [deploy/standalone/container/entrypoint.sh](../deploy/standalone/container/entrypoint.sh):
  starts as root only to make `/data` a 0700 volume owned by uid/gid 10001,
  runs the packaged `install` as that uid (first boot changed `true`,
  later boots/redeploys changed `false`), creates an ephemeral random
  synthetic fixture profile 0600 inside the state directory if absent, then
  `exec`s `setpriv ... /data/aboiteau/current/bin/aboiteau` so the product
  is PID 1 with `STATE_DIRECTORY=/data/aboiteau/state` and
  `ABOITEAU_FIXTURE_BINDING=1`. Tokens are never written to image layers,
  argv, environment or logs.
- [deploy/standalone/container/probe.ts](../deploy/standalone/container/probe.ts):
  container-local loopback probe run as
  `railway ssh ... bun /opt/aboiteau-probe/probe.ts first|verify`. It reads
  the profile without printing it and reports sanitized booleans/statuses for
  PID 1 identity/exec, state/volume modes, loopback-only listener, health,
  authority/origin/address-claim refusals, 401/403/404 responses, accepted
  synthetic turn, authorized `: connected` SSE, retained turn and SQLite
  inode across restart/redeploy.
- [tests/standalone-container.test.ts](../tests/standalone-container.test.ts):
  static contract checks for the pinned base, pinned source, non-root builder,
  unprivileged PID 1 exec, private mode/umask, ephemeral profile generation
  and loopback-only probe.

Reproduce locally with a Docker/BuildKit daemon from this directory as build
context:

```sh
docker build --build-arg SOURCE_REVISION=1c5770439b7ccf3ae9e2c1ddc411942100b8b36a \
  -t aboiteau-fixture-container:0.1.0 deploy/standalone/container
# Mount a fresh owner-only volume at /data; do not publish 8787 publicly.
docker run --rm -v aboiteau-fixture-data:/data aboiteau-fixture-container:0.1.0
```

For a Railway-style deployment use the same directory as the uploaded build
context (Dockerfile builder), create a persistent volume mounted at `/data`,
and attach no public domain. On Railway this qualified run used an isolated
project with one service and one volume; see the
[Railway container evidence](evidence/475-railway-container-2026-12-19.md).

## Applicability against the systemd clean-host checklist

The rows in [clean-host-acceptance.md](clean-host-acceptance.md) are **not**
claimed by this profile and remain Not run unless separately recorded. This
matrix records how the container evidence maps to them honestly.

| Checklist area | Container/PaaS status and scope |
| --- | --- |
| CH-01 host/systemd preflight | **Not run / not applicable**: Railway container has no systemd PID 1, cgroup BPF unit properties, journald, host firewall or outbound-isolation attestation. Linux x64 container platform observed; runtime outbound calls absent by design and code, not egress-firewall measured. |
| CH-02 accounts/ownership | **Passed in container form**: non-root uid/gid 10001; `/data`, install root and state 0700; files 0600; no root service. Not a host `aboiteau:aboiteau` account. |
| CH-03 bundle/attestation/install | **Partial**: image builder fetched pinned public source, asserted clean tree, `build.ts` generated and self-verified manifest/provenance/SBOM/notes and a 0700 bundle; runtime installer verified/repeat-installed changed `true` then `false`. Independent out-of-band signature/trust anchor and production signing key remain **Not run**. |
| CH-04/CH-05 systemd unit/layout | **Not run / not applicable**: no systemd unit, `StateDirectory`, `ProtectSystem` or rendered/staged unit layout in this profile. |
| CH-06 controller process/health/refusals/listener | **Passed in adapted container form**: PID 1 is the packaged executable only, uid/gid 10001, umask 0077, `serve.lock` names PID 1, listener only `127.0.0.1:8787` TCP, health 200 `ok`, exact Origin 200, foreign Host/Origin/address claims 403, logs sanitized. Not `systemctl enable/active`, BPF IPAddress/SocketBind or journald. |
| CH-07 fixture overlay | **Passed in adapted container form**: `ABOITEAU_FIXTURE_BINDING=1` in container environment; ephemeral synthetic `fixture-binding.json` 0600 single-link regular file owned 10001 in 0700 state; no real credentials. No systemd drop-in. |
| CH-08 fixture auth/refusal probes | **Passed via container-local loopback probe**: missing/wrong bearer SSE 401 JSON without `event-stream`; reader POST 403; unknown conversation 404. |
| CH-09–CH-12 Caddy/TLS/TLS SSE | **Not run / not applicable**: profile exposes no TLS proxy or public domain and uses loopback only. Direct `http://127.0.0.1:8787` was probed; no Caddy, certificate, HTTP/2, proxy, rate-limit-through-proxy or heartbeat-through-proxy claim. |
| CH-13 restart/retention | **Passed in adapted container form**: Railway restart and redeploy both recreated the container; retained synthetic running turn and unchanged SQLite inode; redeploy startup logged `changed:false`, `recovered:true`, `maintenance:current`. Not `systemctl restart`/MainPID. |
| CH-14 SIGKILL supervision | **Not run**: no root-signalled SIGKILL / `Restart=on-failure` / `NRestarts` proof on Railway. Product local tests cover supervised lifecycle only. |
| CH-15 graceful stop | **Not observed at platform level**: product tests cover SIGTERM exit 0 and lock release; Railway teardown/deletion is opaque. |
| CH-16/CH-17 upgrade/rollback | **Not run on Railway**: one bundle version deployed; repeat install changed `false` observed. Upgrade/rollback with two versions remains local/loopback evidence. |
| CH-18–CH-21 negative bundle/lock controls | **Not run on Railway**: local release/manifest tests cover incompatible/corrupt/same-version/lock refusals. |
| CH-22/CH-23 backup/restore | **Not run**: no quiescent backup/restore proof on Railway. |
| CH-24 unresolved hold | **Not run (blocked)**: fixture has no production accounting-hold surface; never pass from synthetic turn. |
| CH-25 fresh-host restore | **Not run / not applicable**. |
| CH-26 overlay removal baseline | **Not run**: overlay-removal baseline is a systemd-host step; Railway project was deleted instead. |
| CH-27 teardown/deletion | **Passed for this Railway project only**: immediate `projectDelete` confirmed `true`; project list count returned to baseline 46 with no matching name/id; volume cascaded with the project; usage before/after recorded; spending limits unchanged. Does not qualify persistent host deletion bounds. |
| CH-28 evidence completeness/redaction | **Passed for published evidence only**: sanitized probe/stat/startup/usage summaries contain no tokens, private keys, database bytes, workspace/account/project/volume/deployment IDs or private local paths. Raw container state was not copied to the repo. |

## What this evidence does not establish

- **#456 physical storage-loss durability is not proven** by an opaque Railway
  volume, container restart, redeploy or SQLite inode retention. It does not
  show host loss, volume loss, power loss, fsync durability under fault,
  backup freshness or recovery of the checked ledger after physical loss.
- **#455 independent custody is not satisfied** by a same-account,
  same-workspace Railway project, service and volume. Railway is an external
  platform but not independent custody.
- Systemd host checklist rows remain **Not run** on a designated clean Linux
  host; this container profile must not be cited as systemd activation, Caddy
  TLS, rate-limit-through-proxy, SIGKILL auto-restart, upgrade/rollback,
  backup/restore or host teardown evidence.
- No production identity, tenants, email, provider, executor, OpenCode,
  browser, telemetry or Cloudflare capability is added; no gate transition
  was made.
