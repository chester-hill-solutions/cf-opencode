# Container/PaaS profile acceptance (#475)

> Status: 2026-12-19 · profile defined and exercised once on Railway for the
> synthetic offline fixture. The live Railway evidence was observed on the
> pre-hardening implementation; correctness-review hardening (app-owned profile
> helper, root-owned read-only image bundle, full TCP/UDP listener enumeration
> and redaction-before-truncation) was applied after that observation and is
> locally tested but **not re-deployed** to Railway. The systemd clean-host
> checklist in [clean-host-acceptance.md](clean-host-acceptance.md) is recorded
> separately on a designated Ubuntu systemd host
> ([evidence](evidence/475-ubuntu-systemd-host-2026-12-19.md): 25 Pass including
> CH-01 under operator-authorized scope variance; CH-05/CH-25 Not run; CH-24
> blocked); this container profile does not itself qualify those rows and is a
> distinct, narrower surface. No #475 gate transition is claimed.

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
  generated inside the volume on first boot by the service uid and never baked
  into the image, logged or committed, instead of a systemd drop-in overlay.
- **Ingress**: loopback `127.0.0.1:8787` only, checked through
  `railway ssh`/container-local probe. No public domain, TLS proxy, Caddy or
  ingress policy is in this profile. Origin, Host and address-claim refusal
  rules are unchanged and still enforced by the product listener.
- **Lifecycle**: platform restart and redeploy retain the volume state; this
  is not systemd `Restart=on-failure`, `systemctl` semantics, SIGKILL
  supervision, host reboot or physical storage-loss proof.

## Implementation and pinned-source build recipe

This is a **pinned-source build recipe, not a reproducibility claim**:
`scripts/standalone-install/build.ts` records
`reproducibility.status=not_run` in `provenance.json`. Debian apt packages in
both image stages are unversioned/unpinned and the Dockerfile frontend tag
`# syntax=docker/dockerfile:1.7.1` is mutable. Reproducibility may be claimed
only after two independent builds produce matching digests and receipts are
recorded.

- [deploy/standalone/container/Dockerfile](../deploy/standalone/container/Dockerfile):
  multi-stage build using the same pinned
  `oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643`
  base as the repository harness Dockerfile. The builder stage fetches the
  pinned public source revision (`SOURCE_REVISION`, default
  `1c5770439b7ccf3ae9e2c1ddc411942100b8b36a`), asserts a clean tree, runs
  `bun install --frozen-lockfile --ignore-scripts` and builds the standalone
  fixture bundle with `scripts/standalone-install/build.ts` (Bun 1.4.5
  pinned, release version `0.1.0`). The final stage copies the verified
  bundle **root-owned and read-only to the service uid** (`--chown=0:0`, dirs
  0755, payload files 0644, `bin/aboiteau` 0755), validates ownership, types
  and modes there, and contains only small local tools (`curl`, `findutils`,
  `sqlite3`, `util-linux`, `procps`, `ca-certificates`).
  **Image build requires outbound network** to fetch source and locked
  dependencies and Debian packages; runtime makes no outbound calls.
- [deploy/standalone/container/entrypoint.sh](../deploy/standalone/container/entrypoint.sh):
  starts as root only to validate the root-owned read-only image bundle
  (ownership, single-link regular files, exact modes via `find`/`stat`) and
  prepare the top-level `/data` volume root (reject symlink; create 0700 if
  absent; chown/chmod only that real directory to uid/gid 10001). It runs the
  packaged `install` as uid 10001 (first boot changed `true`, later
  boots/redeploys changed `false`), then verifies the state directory is a
  real 0700 directory owned by 10001:10001 without following links. Root never
  writes, chowns or chmods any path inside the app-writable state directory.
  It then runs the profile helper as uid 10001 and `exec`s
  `setpriv ... /data/aboiteau/current/bin/aboiteau` so the product is PID 1
  with `STATE_DIRECTORY=/data/aboiteau/state` and
  `ABOITEAU_FIXTURE_BINDING=1`. Tokens are never written to image layers,
  argv, environment or logs.
- [deploy/standalone/container/ensure-profile.ts](../deploy/standalone/container/ensure-profile.ts):
  unprivileged profile helper run via `run_as_app` (uid/gid 10001). It
  verifies the state directory is owner-only 0700, validates an existing
  profile as a single-link 0600 regular file owned by the service uid without
  following links (`O_RDONLY | O_NOFOLLOW`), or creates one with
  `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` and mode 0600 using fresh random
  tokens. It uses no predictable temp path, prints no token values and lets
  the product `readFixtureProfile` validate again on startup.
- [deploy/standalone/container/probe.ts](../deploy/standalone/container/probe.ts):
  container-local loopback probe run as
  `railway ssh ... bun /opt/aboiteau-probe/probe.ts first|verify`. It reads
  the profile without printing it and reports sanitized booleans/statuses for
  PID 1 identity/exec, state/volume modes, **complete listener enumeration**
  across `/proc/net/{tcp,tcp6,udp,udp6}` (TCP `0A` listen entries and bound
  UDP entries; exact set must be only `tcp4:0100007F:2253` = `127.0.0.1:8787`
  and zero UDP, handling IPv4/IPv6 hex formatting), health,
  authority/origin/address-claim refusals, 401/403/404 responses, accepted
  synthetic turn, authorized `: connected` SSE, retained turn and SQLite
  inode across restart/redeploy. Error messages are redacted across the full
  text before truncation.
- [tests/standalone-container.test.ts](../tests/standalone-container.test.ts):
  static contract checks for the pinned base/source, root-owned read-only
  bundle modes, sole root `/data` preparation, no root writes in state,
  app-owned `O_EXCL|O_NOFOLLOW` profile helper, full socket enumeration,
  redaction order and pinned-source wording, plus behavioral helper tests for
  fresh/existing profiles and symlink/hardlink/malformed/wide-mode/unsafe-dir
  refusal and error-redaction boundary tests.

Build and run locally with a Docker/BuildKit daemon from this directory as
build context (pinned-source recipe; reproducibility not yet verified):

```sh
docker build --build-arg SOURCE_REVISION=1c5770439b7ccf3ae9e2c1ddc411942100b8b36a \
  -t aboiteau-fixture-container:0.1.0 deploy/standalone/container
# Mount a fresh owner-only volume at /data; do not publish 8787 publicly.
docker run --rm -v aboiteau-fixture-data:/data aboiteau-fixture-container:0.1.0
```

For a Railway-style deployment use the same directory as the uploaded build
context (Dockerfile builder), create a persistent volume mounted at `/data`,
and attach no public domain. The live Railway observations in
[475-railway-container-2026-12-19.md](evidence/475-railway-container-2026-12-19.md)
predate the review hardening; a fresh isolated deployment is required to
observe the hardened image and probe live.

## Applicability against the systemd clean-host checklist

The rows in [clean-host-acceptance.md](clean-host-acceptance.md) are **not**
claimed by this profile; a row is qualified only where separately recorded
(the Ubuntu systemd host rerun evidence linked above records 25 Pass including
CH-01 under operator-authorized scope variance, with CH-05/CH-25 Not run and
CH-24 blocked Not run). This matrix records how the container evidence maps to
them honestly.

| Checklist area | Container/PaaS status and scope |
| --- | --- |
| CH-01 host/systemd preflight | **Not run / not applicable**: Railway container has no systemd PID 1, cgroup BPF unit properties, journald, host firewall or outbound-isolation attestation. Linux x64 container platform observed; runtime outbound calls absent by design and code, not egress-firewall measured. |
| CH-02 accounts/ownership | **Passed in container form**: non-root uid/gid 10001; `/data`, install root and state 0700; files 0600; no root service. Not a host `aboiteau:aboiteau` account. |
| CH-03 bundle/attestation/install | **Partial**: image builder fetched pinned public source, asserted clean tree, `build.ts` generated and self-verified manifest/provenance/SBOM/notes and a 0700 build-stage bundle; the final image ships a root-owned read-only 0755/0644/0755 bundle validated before use and the runtime installer reads it and publishes an app-owned copy. Runtime installer verified/repeat-installed changed `true` then `false`. Independent out-of-band signature/trust anchor and production signing key remain **Not run**. |
| CH-04/CH-05 systemd unit/layout | **Not run / not applicable**: no systemd unit, `StateDirectory`, `ProtectSystem` or rendered/staged unit layout in this profile. |
| CH-06 controller process/health/refusals/listener | **Passed in adapted container form (pre-hardening live run)**: PID 1 is the packaged executable only, uid/gid 10001, umask 0077, `serve.lock` names PID 1, listener only `127.0.0.1:8787` TCP, health 200 `ok`, exact Origin 200, foreign Host/Origin/address claims 403. Captured startup/request-status log excerpts carried only sanitized fields/statuses (no exhaustive full-log audit). Post-observation hardening adds complete TCP LISTEN + UDP enumeration assertion and redaction-before-truncation; not yet re-deployed. Not `systemctl enable/active`, BPF IPAddress/SocketBind or journald. |
| CH-07 fixture overlay | **Passed in adapted container form (pre-hardening live run)**: `ABOITEAU_FIXTURE_BINDING=1` in container environment; ephemeral synthetic `fixture-binding.json` 0600 single-link regular file owned 10001 in 0700 state; no real credentials. Hardened entrypoint/profile helper generates/validates it as uid 10001 with `O_EXCL`/`O_NOFOLLOW` and no root writes inside state; not yet re-deployed. No systemd drop-in. |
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
| CH-28 evidence completeness/redaction | **Passed for published captures only**: recorded probe/stat/startup/usage excerpts contain no tokens, private keys, database bytes, workspace/account/project/volume/deployment IDs or private local paths. Raw container state was not copied to the repo. Full log stream was not exhaustively audited. |

## What this evidence does not establish

- **Live verification of post-observation hardening**: the app-owned
  `O_EXCL|O_NOFOLLOW` profile helper, root-owned read-only image bundle,
  complete TCP/UDP listener exact-set assertion, redaction-before-truncation
  and pinned-source wording were changed after the Railway deployment and
  project deletion. They are locally tested only; a fresh isolated Railway
  deployment is required to observe them live.
- **#456 physical storage-loss durability is not proven** by an opaque Railway
  volume, container restart, redeploy or SQLite inode retention. It does not
  show host loss, volume loss, power loss, fsync durability under fault,
  backup freshness or recovery of the checked ledger after physical loss.
- **#455 independent custody is not satisfied** by a same-account,
  same-workspace Railway project, service and volume. Railway is an external
  platform but not independent custody.
- This container profile must not be cited as systemd activation, Caddy TLS,
  rate-limit-through-proxy, SIGKILL auto-restart, upgrade/rollback,
  backup/restore or host teardown evidence; those systemd rows are recorded
  separately in the Ubuntu systemd host rerun evidence (25 Pass including
  CH-01 under operator-authorized scope variance; CH-05/CH-25 Not run; CH-24
  blocked Not run) and are not qualified by this profile.
- No production identity, tenants, email, provider, executor, OpenCode,
  browser, telemetry or Cloudflare capability is added; no gate transition
  was made.
