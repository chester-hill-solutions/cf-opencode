# Clean-host provisioning and qualification acceptance (#475)

> Status: 2026-12-18 · procedure defined, not executed on a designated host.
> This document defines the repeatable acceptance run for a fresh, dedicated,
> non-Cloudflare Linux host. It does not qualify a host, change a roadmap gate,
> authorize deployment or replace the staged rehearsal evidence in
> [runbook.md](runbook.md). Until a designated host run records evidence for
> every required row, every real-host checklist row is **Not run**.

Scope: Debian/Ubuntu-compatible Linux x64 or arm64 (glibc), systemd PID 1
(systemd 249+ with cgroup BPF), no Cloudflare account, credentials, Workers,
D1, R2, containers, cloudflared or other cloud service. The qualification
subject is the packaged offline fixture built by
[scripts/standalone-install/build.ts](../scripts/standalone-install/build.ts)
with the service contract in [deploy/standalone/README.md](../deploy/standalone/README.md)
and [deploy/standalone/Caddyfile](../deploy/standalone/Caddyfile). It has
**no tenants or accounts**; the synthetic fixture binding is rehearsal-only and
is never a production identity. Keep real customer data, production state and
real credentials off the qualification host.

## What is already proven, and what only a real host can prove

| Area | Local tests and CI rehearsal already cover | Only the designated real host run proves |
| --- | --- | --- |
| Bundle build, manifest and install | Pinned Linux Bun 1.4.5 build, ELF audit, manifest integrity, socket-denied install/repeat/upgrade/rollback and incompatible-state refusal; Ubuntu CI step wired for this | The fetched/transferred bundle is independently authenticated before execution; a persistent system account installs it into the real host root; real state ownership, data-version and SQLite files survive on the host disk |
| Loopback service and SSE | Packaged loopback health, authority/origin/address-claim refusals, 401/403/404, authorized `: connected` SSE, retained turn, inode preservation, duplicate-instance lock refusal, graceful stop and supervised foreground lifecycle | Persistent `systemd` activation, enablement, process identity/umask, live listener ownership and real journal output on the host |
| systemd unit and account | Static unit contract and `systemd-analyze verify` when available; scripted activation with a temporary `aboiteau:aboiteau` account that is removed after teardown | The durable non-login account, real `/etc/systemd/system/aboiteau.service`, `enable --now`, `systemctl restart`, root-signalled SIGKILL `Restart=on-failure`, graceful stop and persistent host state |
| Caddy TLS termination | Pinned Caddy 2.8.4 release digests, stock Caddyfile adaptation when Caddy is on `PATH`, scripted offline CA/leaf TLS rehearsal covering trust refusal, origin/claim refusals, plain HTTP 400, 401 SSE, submit/retain, 60-request credential rate limit, 15-second heartbeat through the proxy, log discard and teardown (CI-wired; hosted run of the latest slices not observed from this worktree) | Host-provisioned separate Caddy account and unit, root-owned certificate/key paths and offline client trust, measured loopback-only listener with no UDP/QUIC, measured closed admin port, live log/autosave absence and Caddy restart/stop behavior |
| Upgrade and rollback | Local release tests for repeat/reverse selection, incompatible refusal, lock refusal and inode retention; loopback rehearsal upgrade/rollback | On-host upgrade/rollback with the persistent account and Caddy running, preserving state, turn and SQLite inode; recorded refusal of incompatible/interrupted changes |
| Backup, restore, holds and teardown | File-level release/state tests only; no hold-bearing standalone fixture surface exists | Quiescent backup/restore, same-host synthetic-turn retention, a truthful unresolved-hold result (blocked until a hold-bearing release exists), and measured post-qualification deletion leaving no accounts, processes, listeners, units or secrets |

Still unproven even after a green clean-host fixture run: production identity,
tenants, email, provider/executor/OpenCode/browser/telemetry capabilities;
schema/data migration beyond data version 1; public DNS/certificate issuance or
manual rotation; host-loss recovery and independent custody (#455/#456);
unresolved accounting-hold restoration; host firewall or external ingress
policy; and any live or Cloudflare change.

## Prerequisites

### Host and access

- A fresh dedicated Debian/Ubuntu-compatible Linux host on the target
  architecture. Confirm systemd is PID 1, version is 249 or newer and cgroup
  BPF enforcement is available. Do not use a host that also serves production
  state or other Aboiteau/Caddy instances.
- An operator with root or passwordless provisioned `sudo` for host setup and
  `systemctl`. The `aboiteau` CLI itself refuses UID 0: run it as the
  unprivileged `aboiteau` account (for example `sudo -u aboiteau -- env -i ...`),
  never as root. If using the CI rehearsal scripts
  (`scripts/standalone-install/activate.ts`, `tls-rehearse.ts`), note they
  require an unprivileged Linux runner with passwordless `sudo` and create
  temporary accounts that they remove; those scripts are supplementary, not a
  substitute for this persistent-host run.
- No Cloudflare credentials, `cloudflared`, Wrangler configuration, registry
  login or telemetry endpoint are required or permitted in this run. Stage all
  inputs first, then run with outbound network blocked or on an isolated host;
  the service itself makes no outbound calls.
- Ports 8787 (controller), 8443 (TLS proxy) and 2019 (Caddy admin, which must
  stay closed) must be free before starting. No pre-existing `aboiteau` or
  `aboiteau-caddy` user/group, unit, drop-in, enable link, `/opt` root or
  `/etc/aboiteau` path may conflict; record or correct conflicts rather than
  reusing pre-existing artifacts.
- Tools on the host: `systemctl`, `journalctl`, `curl` with HTTP/2 support,
  `openssl`, `jq`, `sha256sum`, `stat`, `find`, `getent`, `useradd`,
  `groupadd`, `install`, `tar`, `ss` (iproute2), `cmp`, `readlink`,
  `pgrep`; optional `systemd-analyze` and `sqlite3`. If a tool is absent,
  record that check as Not run; do not substitute an unverified claim.

### Trusted inputs, staged outside the install root

- One or more release bundles built by the pinned Linux Bun 1.4.5 builder on
  the reviewed source revision, with their `manifest.json`, `components.json`
  and an independently authenticated build receipt containing the source
  revision and executable/manifest digests. The offline build's capabilities
  and empty dependency list are part of that receipt. Self-verification detects
  corruption, not a substituted publisher, so compare against the receipt
  before running the installer.
- The official pinned Caddy 2.8.4 binary for the host architecture, verified
  against the pinned SHA-256 and SHA-512 in
  [scripts/standalone-install/caddy-release.ts](../scripts/standalone-install/caddy-release.ts).
  `caddy version` must report exact first token `v2.8.4`. Do not use a
  package-manager Caddy of another version.
- The exact [deploy/standalone/Caddyfile](../deploy/standalone/Caddyfile)
  (HTTP/1.1 and HTTP/2 only; no HTTP/3/UDP/QUIC, admin off, autosave off, access
  log discarded, no automatic HTTPS or issuance).
- An offline CA certificate and leaf certificate/key for DNS SAN
  `localhost` only, with `serverAuth` EKU, generated or transferred from a
  trusted offline authority. Keep the CA private key off the host. Generate a
  separate unrelated CA or keep an empty untrusted bundle for the negative
  trust check. Manual rotation is required; no ACME or network fetch is used.

Use these shell variables throughout; override only to documented absolute
paths. Commands below are run as root unless prefixed with
`sudo -u aboiteau`:

```sh
umask 077
ROOT=/opt/aboiteau
STAGE=/opt/aboiteau-bundles
APP=$ROOT/current/bin/aboiteau
CADDY_ROOT=/opt/aboiteau-caddy
CADDY_BIN=$CADDY_ROOT/caddy
TLS_DIR=/etc/aboiteau/tls
CA=$TLS_DIR/offline-ca.crt
RUN=/var/tmp/aboiteau-run
EVIDENCE=/var/tmp/aboiteau-acceptance-$(date -u +%Y%m%dT%H%M%SZ)
```

`RUN` is a private scratch directory for the service account. `EVIDENCE` is
root-owned 0700 and must contain no secret values; see
[Evidence collection](#evidence-collection).

## Host provisioning

### 1. Preflight and baseline

Capture the host identity and the absence of conflicting artifacts before
making changes. Keep the output in `$EVIDENCE` without private keys or tokens.

```sh
install -d -m 0700 -o root -g root "$EVIDENCE"
{
  date -u
  uname -a
  cat /etc/os-release
  test -d /run/systemd/system && echo "systemd-pid1=yes"
  systemctl --version | head -n1
  getent hosts localhost
  getent passwd aboiteau || true
  getent passwd aboiteau-caddy || true
  getent group aboiteau || true
  getent group aboiteau-caddy || true
  for p in 8787 8443 2019; do ss -lntup | grep -E "[:.]${p}[[:space:]]" || true; done
  for path in "$ROOT" "$STAGE" "$CADDY_ROOT" /etc/aboiteau /etc/systemd/system/aboiteau.service /etc/systemd/system/aboiteau-caddy.service; do
    test -e "$path" && echo "CONFLICT $path" || true
  done
} | tee "$EVIDENCE/preflight.txt"
```

Require no conflict lines, no existing `aboiteau`/`aboiteau-caddy` entries and
no listeners on 8787, 8443 or 2019 (TCP or UDP). Fail the run if the host
already carries production state or unrelated `/etc/aboiteau` content.

### 2. Accounts, directories and file modes

Create two separate, dedicated, non-login system accounts. Caddy must not run
as the controller account, and the service must not run as root.

```sh
groupadd --system aboiteau
useradd --system --gid aboiteau --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin aboiteau
groupadd --system aboiteau-caddy
useradd --system --gid aboiteau-caddy --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin aboiteau-caddy

install -d -m 0700 -o aboiteau -g aboiteau "$ROOT"
install -d -m 0700 -o aboiteau -g aboiteau "$RUN"
install -d -m 0755 -o root -g root "$STAGE"
```

Verify the entries are unprivileged, the primary groups match, shells are
`nologin`, and neither account is a member of `root` or `sudo`. The packaged
installer creates and initializes `<root>/state` as `aboiteau:aboiteau` 0700
on first install. Do **not** pre-create an empty `<root>/state`: an empty
state lacks `data-version` and SQLite and is refused. Never share state with
Caddy or chown it to root. The installer requires the installation root and
release/state trees to be owned by the invoking account with mode 0700, files
0600/0700; a root-owned read-only release tree is not supported by the
packaged CLI (record that as a limitation if a root-owned tree is required).

The release tree is read/executable by the `aboiteau` account through its
owner-only `0700` directories and `0700` executable; the rendered unit names
`User=aboiteau`, `Group=aboiteau`, and never `root`. No root service is
installed for Aboiteau.

### 3. Bundle verification and staging

Transfer each verified bundle intact (including executable mode). Keep an
approved copy of every release outside the install root; `$STAGE` is that
copy location for this procedure.

```sh
BUNDLE="$STAGE/0.1.0"
install -d -m 0755 -o root -g root "$BUNDLE"
cp -a /path/to/verified/bundle/. "$BUNDLE/"
chown -R root:root "$BUNDLE"
chmod -R a+rX "$BUNDLE"
sha256sum "$BUNDLE/manifest.json" "$BUNDLE/bin/aboiteau" \
  "$BUNDLE/components.json" | tee "$EVIDENCE/bundle.sha256"
jq '{version, target, data, capabilities, dependencies,
     files: [.files[] | {path, bytes, sha256}]}' "$BUNDLE/manifest.json" \
  > "$EVIDENCE/manifest-summary.json"
```

Compare the manifest and executable digests, version, target architecture,
data range, capability list and empty dependency list with the independently
authenticated build receipt. The installer re-verifies the manifest, file
sizes/SHA-256, real-file and single-link rules and package pins; a mismatch
must stop here, before any file executes. Keep approved copies readable only
by the operator/service account as needed; do not leave writable bundles in
the install root.

### 4. Caddy binary, Caddyfile, offline certificate and trust

Install the pinned Caddy binary, the unchanged Caddyfile, and only the leaf
certificate/key plus public CA certificate. Keep the CA private key off the
host.

```sh
install -d -m 0755 -o root -g root "$CADDY_ROOT"
install -m 0755 -o root -g root /path/to/caddy "$CADDY_BIN"
install -m 0644 -o root -g root /path/to/reviewed/Caddyfile "$STAGE/Caddyfile"
"$CADDY_BIN" version | tee "$EVIDENCE/caddy-version.txt"
sha256sum "$CADDY_BIN" "$STAGE/Caddyfile" | tee "$EVIDENCE/caddy.sha256"
# Compare the staged Caddyfile digest to the reviewed deploy/standalone/Caddyfile
# receipt/source digest before installing it.

install -d -m 0755 -o root -g root /etc/aboiteau "$TLS_DIR"
install -m 0644 -o root -g root /path/to/offline/localhost.crt "$TLS_DIR/localhost.crt"
install -m 0640 -o root -g aboiteau-caddy /path/to/offline/localhost.key "$TLS_DIR/localhost.key"
install -m 0644 -o root -g root /path/to/offline/ca.crt "$CA"
install -m 0644 -o root -g root "$STAGE/Caddyfile" /etc/aboiteau/Caddyfile
```

The Caddyfile is the complete stock configuration: it binds
`127.0.0.1:8443`, terminates TLS with the two files above, limits
`servers { protocols h1 h2 }` (no HTTP/3 so no UDP/QUIC listener), disables
the admin endpoint (2019 closed), disables autosave/automatic HTTPS/OCSP, and
discards default logs. Before proxying, it refuses with an empty 403:
`Forwarded`, `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`, and any
supplied `Origin` other than the exact `https://localhost:8443`. Only that
exact origin is translated to `http://127.0.0.1:8787`; absent Origin stays
absent; all forwarding headers are removed. There is no trusted proxy IP list,
no HTTP-80 redirect listener, no issuance path and no client-IP rate limiter.

If the leaf certificate was generated offline rather than supplied, use the
same constraints as the rehearsal (RSA CA and leaf, DNS SAN `localhost` only,
`serverAuth` extended key usage, SHA-256) and verify before install:

```sh
openssl verify -purpose sslserver -CAfile /path/to/offline/ca.crt /path/to/offline/localhost.crt
openssl x509 -in /path/to/offline/localhost.crt -noout -ext subjectAltName
# Must show only: X509v3 Subject Alternative Name: DNS:localhost
stat -c '%a %U %G %n' /etc/aboiteau /etc/aboiteau/Caddyfile "$TLS_DIR" \
  "$TLS_DIR/localhost.crt" "$TLS_DIR/localhost.key" "$CA"
```

Client trust is explicit: pass `--cacert "$CA"` to TLS probes. Do not add the
offline CA to the host trust store for this procedure. If an operator instead
installs it into the OS trust store (`/usr/local/share/ca-certificates` plus
`update-ca-certificates`), record that change and remove it during teardown;
use an unrelated untrusted CA or bundle for the negative trust check. Trust
rotates manually; no certificate is fetched automatically.

Install the operator-provided Caddy unit below at
`/etc/systemd/system/aboiteau-caddy.service` (0644 `root:root`). This unit is
a clean-host provisioning artifact, not a repository template; record its
SHA-256 and verify the paths, account, pre-start directory and restrictions
match. It runs Caddy as `aboiteau-caddy`, gives it only `127.0.0.1:8443`
binding and loopback egress, and keeps systemd hardening on.

```ini
[Unit]
Description=Aboiteau offline TLS proxy
After=local-fs.target aboiteau.service

[Service]
Type=exec
User=aboiteau-caddy
Group=aboiteau-caddy
StateDirectory=aboiteau-caddy
StateDirectoryMode=0700
WorkingDirectory=/var/lib/aboiteau-caddy
UMask=0077
ExecStart=/opt/aboiteau-caddy/caddy run --config /etc/aboiteau/Caddyfile --adapter caddyfile
Restart=on-failure
RestartSec=5s
TimeoutStopSec=15s
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
PrivateDevices=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_UNIX AF_INET
IPAddressDeny=any
IPAddressAllow=127.0.0.1/32
SocketBindDeny=any
SocketBindAllow=ipv4:tcp:8443

[Install]
WantedBy=multi-user.target
```

### 5. Install the bundle and render/install the controller unit

Run all installer, inspection, check, unit-render and rollback commands as the
unprivileged `aboiteau` account with an isolated home/temp directory.

```sh
install -d -m 0700 -o aboiteau -g aboiteau "$RUN"
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$BUNDLE/bin/aboiteau" install "$ROOT" "$BUNDLE" | tee "$EVIDENCE/install-first.json"
# Expected: {"ok":true,"changed":true,"version":"0.1.0"}

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$BUNDLE/bin/aboiteau" install "$ROOT" "$BUNDLE" | tee "$EVIDENCE/install-repeat.json"
# Expected: {"ok":true,"changed":false,"version":"0.1.0"}

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" inspect "$ROOT" | tee "$EVIDENCE/inspect-initial.json"
# Expected: ok true, database "private", offline capabilities, dependencies []

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" check "$ROOT" | tee "$EVIDENCE/check-initial.json"
# Expected: health 200, syntheticLimit 429, recovered false, maintenance status

readlink "$ROOT/current"; readlink "$ROOT/previous" 2>/dev/null || true
stat -c '%a %U %G %n' "$ROOT" "$ROOT/state" "$ROOT/state/data-version" \
  "$ROOT/state/workspace-tools.sqlite" | tee "$EVIDENCE/state-modes.txt"
find -P "$ROOT/state" -printf '%y %u %g %m %p\n' | tee "$EVIDENCE/state-tree.txt"
```

Expected: the root, `releases`, selected release directory and `state` are
owned by `aboiteau:aboiteau`, directories 0700, regular files 0600 (executable
0700), no symlinks inside state and no group/other bits. `state/data-version`
contains `1`; `state/workspace-tools.sqlite` exists as a regular single-link
0600 file. `inspect` is read-only and must report the offline profile and no
outbound dependencies. `check` exercises in-process health, a synthetic
signup limit (429 before the discard-only sender) and one maintenance
transaction; it does not exercise Better Auth or dispatch work.

Render the unit from the installed release and check every contract line
before installing it:

```sh
install -d -m 0700 -o aboiteau -g aboiteau "$RUN"
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" service "$ROOT" | jq -r .unit > "$RUN/aboiteau.service"
cat "$RUN/aboiteau.service"

for line in \
  'User=aboiteau' 'Group=aboiteau' \
  "WorkingDirectory=$ROOT/state" \
  "Environment=STATE_DIRECTORY=$ROOT/state" \
  "ReadWritePaths=$ROOT/state" \
  "ExecStart=$ROOT/current/bin/aboiteau" \
  'Type=exec' 'UMask=0077' 'Restart=on-failure' 'RestartSec=5s' \
  'TimeoutStopSec=30s' 'ProtectSystem=strict' 'ProtectHome=yes' \
  'NoNewPrivileges=yes' 'CapabilityBoundingSet=' \
  'IPAddressDeny=any' 'IPAddressAllow=127.0.0.1/32' \
  'SocketBindDeny=any' 'SocketBindAllow=ipv4:tcp:8787' \
  'RestrictAddressFamilies=AF_UNIX AF_INET' 'WantedBy=multi-user.target'; do
  grep -Fxq "$line" "$RUN/aboiteau.service" ||
    { echo "UNIT CONTRACT FAIL: $line"; exit 1; }
done
if grep -Eq '^(StateDirectory|EnvironmentFile|PassEnvironment|ExecStartPre|ExecStartPost|ExecStop|User=root|Group=root)' \
  "$RUN/aboiteau.service"; then echo "Unexpected unit line"; exit 1; fi

install -m 0644 -o root -g root "$RUN/aboiteau.service" /etc/systemd/system/aboiteau.service
sha256sum /etc/systemd/system/aboiteau.service "$RUN/aboiteau.service" | tee "$EVIDENCE/unit.sha256"
cmp -s "$RUN/aboiteau.service" /etc/systemd/system/aboiteau.service
```

For the installer-root layout the rendered unit has no `StateDirectory=`:
`WorkingDirectory`, `Environment=STATE_DIRECTORY=<root>/state` and
`ReadWritePaths=<root>/state` are the absolute state contract and systemd
does not create that state path; the installer did. Never mix this with
`StateDirectory=aboiteau`.

The checked-in staged `/opt` template
[deploy/standalone/aboiteau.service](../deploy/standalone/aboiteau.service) is
the other layout: it keeps the relative `StateDirectory=aboiteau`,
`StateDirectoryMode=0700` and `WorkingDirectory=/var/lib/aboiteau` (systemd
creates `/var/lib/aboiteau` 0700) with no `Environment` or
`ReadWritePaths`. Static tests cover that template, but the packaged
installer initializes `<root>/state`, not `/var/lib/aboiteau`; a real-host
run of the relative-`StateDirectory` layout remains unproven. Record which
layout was used; do not hand-edit one unit into the other.

Validate and install both units with systemd:

```sh
sha256sum /etc/systemd/system/aboiteau-caddy.service | tee "$EVIDENCE/caddy-unit.sha256"
systemd-analyze verify /etc/systemd/system/aboiteau.service \
  /etc/systemd/system/aboiteau-caddy.service 2>&1 | tee "$EVIDENCE/systemd-analyze.txt" || true
systemctl daemon-reload
```

Record any `systemd-analyze` warning or absence as a limitation; do not let an
unexplained warning count as a pass.

### 6. Start, enable and check the baseline service

Confirm port 8787 is closed, then enable and start the controller. Enabling
makes the unit persistent for future boots; record whether a reboot was
actually tested or leave that optional check Not run.

```sh
ss -lntup | grep -E '[:.]8787[[:space:]]' && { echo "8787 already in use"; exit 1; }
systemctl enable --now aboiteau.service
systemctl is-enabled aboiteau.service | tee "$EVIDENCE/enabled.txt"   # enabled
systemctl is-active aboiteau.service | tee "$EVIDENCE/active.txt"     # active
systemctl show --no-pager -p ActiveState -p SubState -p MainPID -p User -p Group \
  -p WorkingDirectory -p Environment -p ProtectSystem -p ProtectHome \
  -p NoNewPrivileges -p Restart -p FragmentPath -p DropInPaths aboiteau.service \
  | tee "$EVIDENCE/aboiteau-show.txt"
curl --noproxy '*' -fsS http://127.0.0.1:8787/health | tee "$EVIDENCE/health-direct.txt"  # ok
PID=$(systemctl show -p MainPID --value aboiteau.service)
grep -E '^(Uid|Gid|Groups|Umask):' "/proc/$PID/status" | tee "$EVIDENCE/process.txt"
# Expected: Uid/Gid aboiteau, no supplementary privileges, Umask 0077.
stat -c '%a %U %G %n' "$ROOT/state/serve.lock"
head -c 32 "$ROOT/state/serve.lock"; echo
ss -lntup | tee "$EVIDENCE/listeners-baseline.txt"
# Expected: only 127.0.0.1:8787 TCP for aboiteau; no 8787 UDP, no 8443/2019 yet.
journalctl -u aboiteau.service --no-pager -o cat | tail -n 20 | tee "$EVIDENCE/journal-start.txt"
```

Direct loopback checks without the fixture overlay:

```sh
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/health # 200
for h in 'Host: foreign.invalid' 'Origin: https://evil.invalid' 'Forwarded: for=198.51.100.7' \
         'X-Forwarded-For: 198.51.100.7' 'X-Real-IP: 198.51.100.7' \
         'CF-Connecting-IP: 198.51.100.7'; do
  curl --noproxy '*' -sS -o /dev/null -H "$h" -w "%{http_code} $h\n" http://127.0.0.1:8787/health
done
# Each must be 403. The service logs only sanitized request IDs and statuses.
```

The baseline offline build has empty bindings and serves health; it has no
synthetic conversation until the qualification overlay below is applied.
`serve.lock` must name the running PID and be 0600 owned by `aboiteau`.
A dead-holder lock is reclaimed automatically; a malformed/unreadable lock is
refused, and a PID-reuse lock must not be removed until the operator confirms
no Aboiteau service is running. Crash leftovers `serve.lock.tmp-*` or
`serve.lock.stale-*` may be removed only once the service is stopped.

### 7. Qualification overlay: synthetic fixture binding (staging only)

SSE, credential rate-limit and retained-turn probes require the rehearsal-only
synthetic binding. It binds one `rehearsal` tenant and refuses unless
`ABOITEAU_FIXTURE_BINDING=1`, the state directory is a real owner-only 0700
directory, and `fixture-binding.json` is a regular single-link 0600 file owned
by `aboiteau`. Never use real tokens or production identity here; remove both
the drop-in and the profile after qualification.

```sh
umask 077
DEV=$(openssl rand -hex 32)
READER=$(openssl rand -hex 32)
[ "$DEV" != "$READER" ] || { echo "Generate distinct tokens"; exit 1; }
printf '{"developerToken":"%s","readerToken":"%s"}\n' "$DEV" "$READER" > "$RUN/fixture-binding.json"
install -m 0600 -o aboiteau -g aboiteau "$RUN/fixture-binding.json" "$ROOT/state/fixture-binding.json"
rm -f "$RUN/fixture-binding.json"

install -d -m 0755 -o root -g root /etc/systemd/system/aboiteau.service.d
printf '[Service]\nEnvironment=ABOITEAU_FIXTURE_BINDING=1\n' \
  > /etc/systemd/system/aboiteau.service.d/10-fixture.conf
chmod 0644 /etc/systemd/system/aboiteau.service.d/10-fixture.conf
chown root:root /etc/systemd/system/aboiteau.service.d/10-fixture.conf
sha256sum /etc/systemd/system/aboiteau.service.d/10-fixture.conf | tee "$EVIDENCE/fixture-dropin.sha256"
systemctl daemon-reload
systemctl restart aboiteau.service
systemctl show --no-pager -p Environment -p DropInPaths aboiteau.service
```

Keep `$DEV` and `$READER` only in the operator shell/private password
manager; never copy them into `$EVIDENCE` or public notes. The synthetic
conversation key is
`tenant:rehearsal:agent:default:portable:session`; URL-encode it as
`tenant%3Arehearsal%3Aagent%3Adefault%3Aportable%3Asession`.

```sh
ENC='tenant%3Arehearsal%3Aagent%3Adefault%3Aportable%3Asession'
DIRECT=http://127.0.0.1:8787
# Missing/wrong bearer and reader write refusal on the direct adapter:
curl --noproxy '*' -sS -D - -o "$RUN/unauth.json" "$DIRECT/api/conversations/$ENC/events"
# Expected: 401 JSON {"error":"access denied"}, no text/event-stream.
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' -X POST \
  -H "authorization: Bearer $READER" -H 'content-type: application/json' \
  --data '{"text":"synthetic prompt","idempotencyKey":"direct-reader"}' \
  "$DIRECT/api/conversations/$ENC/messages"   # 403
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' \
  "$DIRECT/api/conversations/tenant%3Aother%3Aagent%3Adefault%3Aportable%3Asession/events" \
  -H "authorization: Bearer $READER"   # 404
```

### 8. Caddy start, TLS trust and proxy refusals

Start Caddy after the controller is active, then measure listeners and log
output. Confirm the admin port 2019 and UDP/QUIC are absent.

```sh
systemctl enable --now aboiteau-caddy.service
systemctl is-enabled aboiteau-caddy.service
systemctl is-active aboiteau-caddy.service
systemctl show --no-pager -p ActiveState -p SubState -p MainPID -p User -p Group \
  -p WorkingDirectory -p FragmentPath aboiteau-caddy.service | tee "$EVIDENCE/caddy-show.txt"
ss -lntup | tee "$EVIDENCE/listeners-tls.txt"
# Expected: Caddy TCP only on 127.0.0.1:8443, no UDP 8443, no :2019, no 80/443.
for port in 8443 8787 2019; do
  ss -lntup | grep -E "[:.]${port}[[:space:]]" || echo "closed $port"
done
find /var/lib/aboiteau-caddy -mindepth 1 -maxdepth 4 -printf '%P\n' 2>/dev/null || true
journalctl -u aboiteau-caddy.service --no-pager -o cat | tee "$EVIDENCE/caddy-journal.txt"
```

Caddy output must be startup-only (config read, adapted, then default logger
redirected to discard) followed only by allowlisted info shutdown lines after
a stop; any access-log line or unexpected line fails this check. The Caddy
home must contain no `autosave.json` and no log file.

Run TLS probes against `https://localhost:8443` with explicit `--cacert "$CA"`.
Keep one consistent `curl` variable so the Origin and headers are not lost:

```sh
BASE=https://localhost:8443
tls_curl() { curl --noproxy '*' -sS --cacert "$CA" --resolve localhost:8443:127.0.0.1 "$@"; }
tls_curl -o "$RUN/health" -w '%{http_code} %{http_version}\n' "$BASE/health"
cat "$RUN/health" # 200 ok
tls_curl --http2 -o /dev/null -w 'h2=%{http_version} status=%{http_code}\n' "$BASE/health"
tls_curl --http1.1 -o /dev/null -w 'h1.1=%{http_version} status=%{http_code}\n' "$BASE/health"
# Both HTTP/2 and HTTP/1.1 must succeed; there must be no HTTP/3/UDP listener.

# Untrusted client (no CA, or an unrelated CA) must fail certificate verification:
if curl --noproxy '*' --resolve localhost:8443:127.0.0.1 -sS -o /dev/null \
  "$BASE/health" 2>"$EVIDENCE/untrusted.err"; then
  echo "FAIL: trusted without offline CA"; exit 1
fi
grep -Ei 'certificate|verify|self.signed|unable' "$EVIDENCE/untrusted.err"

# Plain HTTP on the TLS port: 400, no redirect/Location:
curl --noproxy '*' -sS -D "$RUN/plain.headers" -o /dev/null http://127.0.0.1:8443/health
head -n1 "$RUN/plain.headers"  # HTTP/1.1 400 Bad Request
! grep -qi '^location:' "$RUN/plain.headers"

# Exact and absent Origin succeed; foreign Origins are empty 403:
for origin in 'https://localhost:8443' ''; do
  if [ -n "$origin" ]; then
    tls_curl -H "Origin: $origin" -o "$RUN/body" -w "origin=$origin %{http_code} %{size_download}\n" "$BASE/health"
  else
    tls_curl -o "$RUN/body" -w "origin=absent %{http_code} %{size_download}\n" "$BASE/health"
  fi
done
for origin in 'https://evil.invalid' 'http://localhost:8443' 'https://localhost:8443/'; do
  tls_curl -H "Origin: $origin" -o "$RUN/body" -w "origin=$origin %{http_code} %{size_download}\n" "$BASE/health"
  # Expected: 403 0
done

# Address claims and spoofed proxy metadata are empty 403 before the adapter:
for header in 'Forwarded: for=198.51.100.7' 'X-Forwarded-For: 198.51.100.7' \
              'X-Real-IP: 198.51.100.7' 'CF-Connecting-IP: 198.51.100.7'; do
  tls_curl -H "Origin: https://localhost:8443" -H "$header" -o "$RUN/body" \
    -w "$header -> %{http_code} %{size_download}\n" "$BASE/health"
  # Expected: 403 0
done

# Unauthenticated SSE through Caddy must be 401 JSON, not event-stream:
tls_curl -D "$RUN/tls-unauth.headers" -o "$RUN/tls-unauth.json" \
  "$BASE/api/conversations/$ENC/events"
head -n1 "$RUN/tls-unauth.headers"; cat "$RUN/tls-unauth.json"
! grep -qi '^content-type:.*event-stream' "$RUN/tls-unauth.headers"

# Admin endpoint closed:
curl --noproxy '*' -sS --max-time 2 http://127.0.0.1:2019/config/ >/dev/null 2>&1 \
  && { echo "FAIL: Caddy admin port reachable"; exit 1; } || true
```

### 9. Accepted turn, rate limit, SSE heartbeat and disconnect retention

Submit one synthetic developer turn, verify retention and exercise the
per-credential rate limit (60 requests per 60-second window; the submit counts
as one). Use the separate reader credential for SSE and turn reads so the
rate-limited developer credential does not block them.

```sh
SUBMIT=$(tls_curl -X POST \
  -H "authorization: Bearer $DEV" -H 'content-type: application/json' \
  -H 'Origin: https://localhost:8443' \
  --data '{"text":"synthetic prompt","idempotencyKey":"clean-host-turn-1"}' \
  "$BASE/api/conversations/$ENC/messages")
echo "$SUBMIT" | tee "$EVIDENCE/submit.json"
echo "$SUBMIT" | jq -e '.ok == true and .turn.state == "running"' >/dev/null
TURN=$(echo "$SUBMIT" | jq -r '.turn.id')
TURN_ENC=$(printf '%s' "$TURN" | jq -sRr @uri)

# Retained turn is readable with the reader credential:
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"'

# Authorized SSE through Caddy: capture arrival times. Expected heartbeat
# arrival is 10-20 s after stream open (15 s cadence); a 10 s cutoff fails.
START=$(date +%s%3N)
timeout 25s curl --noproxy '*' -sS -N --cacert "$CA" \
  --resolve localhost:8443:127.0.0.1 \
  -H "authorization: Bearer $READER" -H 'Origin: https://localhost:8443' \
  "$BASE/api/conversations/$ENC/events" |
  while IFS= read -r line; do
    printf '%s %s\n' "$(( $(date +%s%3N) - START ))" "$line"
  done | tee "$EVIDENCE/sse-timing.txt"
# Required: a ': connected' frame and a ': heartbeat' frame with its ms value
# between 10000 and 20000. The timeout/disconnect is expected after capture.

# Disconnect did not cancel the accepted turn:
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"'

# Credential-scoped rate limit: after the submit, 59 GETs succeed and the
# 60th GET (61st request for this credential) returns 429 RATE_LIMITED.
for i in $(seq 1 60); do
  code=$(tls_curl -o "$RUN/rl-body" -D "$RUN/rl-headers" \
    -w '%{http_code}' -H "authorization: Bearer $DEV" \
    "$BASE/api/conversations/$ENC/turns/$TURN_ENC")
  echo "$i $code"
  if [ "$code" = 429 ]; then
    grep -Ei '^(HTTP/|ratelimit-(limit|remaining):|retry-after:)' "$RUN/rl-headers" | tee "$EVIDENCE/rate-limit.headers"
    jq -e '.error.code == "RATE_LIMITED"' "$RUN/rl-body"
    break
  fi
done
# Required: 59 successes then 429 on the 60th GET (RateLimit-Limit 60,
# RateLimit-Remaining 0, Retry-After 60). The separate reader credential
# must still return 200:
tls_curl -o /dev/null -w '%{http_code}\n' -H "authorization: Bearer $READER" \
  "$BASE/api/conversations/$ENC/turns/$TURN_ENC"   # 200
```

Record any deviation as a Failed row. The rate limit is per bearer credential,
not per client address; there is no trusted proxy IP and no client-IP limiter.

### 10. Restart, SIGKILL auto-restart and graceful stop

Record the SQLite inode and keep the retained turn. The fixture binding
remains enabled for synthetic turn checks.

```sh
INO=$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")
echo "$INO" | tee "$EVIDENCE/inode-initial.txt"

PID1=$(systemctl show -p MainPID --value aboiteau.service)
systemctl restart aboiteau.service
for i in $(seq 1 100); do
  PID2=$(systemctl show -p MainPID --value aboiteau.service)
  [ -n "$PID2" ] && [ "$PID2" != 0 ] && [ "$PID2" != "$PID1" ] && break
  sleep 0.2
done
systemctl is-active aboiteau.service
curl --noproxy '*' -fsS http://127.0.0.1:8787/health
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"'
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
head -c 32 "$ROOT/state/serve.lock"; echo

# SIGKILL the main process only after confirming unit/PID identity:
systemctl show --no-pager -p ActiveState -p SubState -p MainPID aboiteau.service
systemctl kill --kill-who=main -s KILL aboiteau.service
for i in $(seq 1 125); do
  PID3=$(systemctl show -p MainPID --value aboiteau.service)
  NR=$(systemctl show -p NRestarts --value aboiteau.service)
  if [ -n "$PID3" ] && [ "$PID3" != 0 ] && [ "$PID3" != "$PID2" ] && [ "$NR" -ge 1 ]; then break; fi
  sleep 0.2
done
systemctl show --no-pager -p ActiveState -p SubState -p MainPID -p NRestarts -p Result aboiteau.service
curl --noproxy '*' -fsS http://127.0.0.1:8787/health
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"'
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
head -c 32 "$ROOT/state/serve.lock"; echo   # reclaimed lock names new PID

# Graceful stop:
systemctl stop aboiteau.service
systemctl show --no-pager -p ActiveState -p SubState -p MainPID \
  -p ExecMainStatus -p Result aboiteau.service | tee "$EVIDENCE/stop-show.txt"
# Expected: inactive/dead, MainPID 0, ExecMainStatus 0, Result success.
curl --noproxy '*' -sS --max-time 2 http://127.0.0.1:8787/health >/dev/null 2>&1 \
  && { echo "FAIL: listener remains"; exit 1; } || true
test ! -e "$ROOT/state/serve.lock" || { echo "FAIL: lock remains"; exit 1; }
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
find -P "$ROOT/state" -printf '%y %u %g %m %p\n'
```

`Restart=on-failure` with `RestartSec=5s` must produce a new MainPID within
about 25 seconds after SIGKILL with `NRestarts >= 1`; `StartLimitBurst=3` in
60 seconds means do not loop kills. If the unit cannot reach inactive with
MainPID 0, stop and investigate; do not delete the root, unit or account while
systemd state is unconfirmed.

### 11. Upgrade and rollback preserving state and inode

Stage the next verified bundle version (for example `$STAGE/0.1.1`, same
reviewed source/data version) and follow the same digest/receipt comparison
and staging steps as section 3. Never overwrite a version directory already
present under `$ROOT/releases`; differing contents for the same version are
refused.

```sh
NEXT="$STAGE/0.1.1"
# (Stage and verify NEXT as in section 3; record its manifest and binary hashes.)
PREV=$(readlink "$ROOT/current" | sed 's#^releases/##')
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$NEXT/bin/aboiteau" install "$ROOT" "$NEXT" | tee "$EVIDENCE/upgrade.json"
# Expected: ok true, changed true, version 0.1.1
readlink "$ROOT/current"; readlink "$ROOT/previous"
# Expected: releases/0.1.1 and releases/$PREV

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" inspect "$ROOT" | tee "$EVIDENCE/inspect-upgrade.json"
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" check "$ROOT" | tee "$EVIDENCE/check-upgrade.json"
# Expected: health 200, syntheticLimit 429, recovered true; state not migrated.
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]

systemctl start aboiteau.service
# Wait active/healthy, then verify the retained turn, health and inode:
systemctl is-active aboiteau.service
curl --noproxy '*' -fsS http://127.0.0.1:8787/health
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"'

# Rollback:
systemctl stop aboiteau.service
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" rollback "$ROOT" | tee "$EVIDENCE/rollback.json"   # {"ok":true}
readlink "$ROOT/current"; readlink "$ROOT/previous"
# Expected: current releases/$PREV, previous releases/0.1.1
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" inspect "$ROOT" | tee "$EVIDENCE/inspect-rollback.json"
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" check "$ROOT" | tee "$EVIDENCE/check-rollback.json"
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
systemctl start aboiteau.service
systemctl is-active aboiteau.service
curl --noproxy '*' -fsS http://127.0.0.1:8787/health
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"'
```

Also record the refusal behavior if testing negative controls: an incompatible
data version, corrupted bundle, changed contents for an existing version, or
a live/interrupted `.release-lock` must fail before switching. Never delete an
interrupted `.release-lock` automatically; preserve it and the installation
for operator review. Data version remains 1 here; schema migration is not
proven.

### 12. Backup, restore and unresolved-hold handling

Backups must be taken with writers stopped. A live SQLite copy without
quiescence is not accepted. Keep backups root-only; do not put keys, tokens or
database contents into evidence.

```sh
systemctl stop aboiteau.service
systemctl stop aboiteau-caddy.service
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive
test "$(systemctl show -p ActiveState --value aboiteau-caddy.service)" = inactive

BACKUP="$EVIDENCE/backup"
install -d -m 0700 -o root -g root "$BACKUP"
tar --numeric-owner --xattrs --acls -cpf "$BACKUP/state.tar" -C "$ROOT" state
sha256sum "$BACKUP/state.tar" | tee "$BACKUP/state.tar.sha256"
tar -tvf "$BACKUP/state.tar" > "$BACKUP/state.list"
stat -c '%i %s %a %U %G %n' "$ROOT/state"/* | tee "$EVIDENCE/state-before-backup.txt"
printf 'recorded-inode=%s\n' "$INO" | tee "$BACKUP/state-inode.txt"
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "file:$ROOT/state/workspace-tools.sqlite?mode=ro" 'PRAGMA quick_check;' \
    | tee "$EVIDENCE/sqlite-quick-check.txt"
else
  echo "sqlite3 absent: quick_check not run" | tee "$EVIDENCE/sqlite-quick-check.txt"
fi
# Optional sealed copy of config metadata/hashes: unit, drop-in, Caddyfile,
# TLS public certificate/CA fingerprint (never print private key or tokens).
sha256sum /etc/systemd/system/aboiteau.service /etc/systemd/system/aboiteau-caddy.service \
  /etc/aboiteau/Caddyfile "$TLS_DIR/localhost.crt" "$CA" | tee "$BACKUP/config.sha256"
```

Same-host restore drill (this tests the procedure and state integrity; it does
not prove independent custody or host-loss recovery):

```sh
# Keep the pre-restore state owner-only until the drill is verified.
mv "$ROOT/state" "$ROOT/state.before-restore"
tar --numeric-owner --xattrs --acls -xpf "$BACKUP/state.tar" -C "$ROOT"
chown -R aboiteau:aboiteau "$ROOT/state"
find -P "$ROOT/state" -printf '%y %u %g %m %p\n' > "$EVIDENCE/state-tree-restored.txt"
# Verify restored state: owner-only, no symlinks, data-version present.

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" inspect "$ROOT" | tee "$EVIDENCE/inspect-restore.json"
# Expected: ok true, database private, compatible data version.
systemctl start aboiteau.service aboiteau-caddy.service
systemctl is-active aboiteau.service aboiteau-caddy.service
curl --noproxy '*' -fsS http://127.0.0.1:8787/health
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"'
# The restored file has a new inode (expected for a file restore); the exact
# turn ID and running state must survive with no new prompt or dispatch.

systemctl stop aboiteau.service
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" check "$ROOT" | tee "$EVIDENCE/check-restore.json"
rm -rf "$ROOT/state.before-restore"
```

Unresolved-hold rule (required before any hold-bearing release can qualify a
host): if state contains accounting or effect holds, unknown charges, or
unresolved receipts, a backup/restore is accepted only if (a) writers were
stopped and the backup is quiescent, (b) every unresolved hold/unknown/receipt
is preserved exactly or verified semantically unchanged, (c) no hold is
auto-released, zeroed, settled, merged or converted into a grant to dispatch,
(d) restoring causes no prompt resend, effect replay or new charge, and (e) if
holds cannot be enumerated and verified, restore fails closed and blocks
deletion/cutover for operator review. The offline fixture used here has no
production accounting/hold surface (the manifest disables accounts, providers,
executor and related capabilities): this drill can prove retention of the
synthetic running turn only. **Unresolved-hold backup/restore must be recorded
Not run and remains blocked until a hold-bearing standalone release exposes
verifiable hold records; do not mark it pass from a synthetic turn.**

A fresh-host restore uses the same rule with a new empty root: install the
matching verified bundle, restore the quiescent state under owner-only
permissions, run `inspect`/`check`, then start and verify retained records.
Same-host copies do not prove independent custody or host-loss recovery.

### 13. Qualification overlay removal and deletion/teardown

First remove the rehearsal-only overlay and verify the clean baseline, then
tear down only if the host is disposable or the operator has recorded the
retention decision for evidence/backups.

```sh
# Remove the synthetic binding before any baseline handoff:
rm -f /etc/systemd/system/aboiteau.service.d/10-fixture.conf
rmdir /etc/systemd/system/aboiteau.service.d 2>/dev/null || true
rm -f "$ROOT/state/fixture-binding.json"
unset DEV READER
systemctl daemon-reload
systemctl restart aboiteau.service
systemctl is-active aboiteau.service
curl --noproxy '*' -fsS http://127.0.0.1:8787/health   # ok; synthetic binding absent
systemctl show --no-pager -p DropInPaths -p Environment aboiteau.service
```

A clean baseline must have no drop-in and no fixture-binding file; a synthetic
conversation is no longer served, and the persisted state remains on disk.

Full teardown template (only after evidence is archived and deletion/retention
is approved; fail closed if any precondition is false):

```sh
systemctl disable --now aboiteau-caddy.service aboiteau.service
# Confirm both units are inactive with MainPID 0 before deleting anything:
systemctl show --no-pager -p ActiveState -p SubState -p MainPID aboiteau.service
systemctl show --no-pager -p ActiveState -p SubState -p MainPID aboiteau-caddy.service
# If either is not inactive/MainPID 0, STOP and investigate.

rm -f /etc/systemd/system/aboiteau.service \
      /etc/systemd/system/aboiteau-caddy.service
rm -rf /etc/systemd/system/aboiteau.service.d
systemctl daemon-reload
systemctl reset-failed aboiteau.service aboiteau-caddy.service 2>/dev/null || true
systemctl show --no-pager -p LoadState --value aboiteau.service
systemctl show --no-pager -p LoadState --value aboiteau-caddy.service
# Expected: not-found for both.

# Remove only TLS/config artifacts created for this run:
rm -f "$TLS_DIR/localhost.crt" "$TLS_DIR/localhost.key" "$CA" /etc/aboiteau/Caddyfile
rmdir "$TLS_DIR" /etc/aboiteau 2>/dev/null || true
# If the CA was installed into the OS trust store, remove that exact file and
# rerun update-ca-certificates; do not remove unrelated trust anchors.

# Destructive: remove Caddy, install root (including state), staging and scratch
# only after approved backups/evidence are retained elsewhere as required.
rm -rf "$CADDY_ROOT" "$ROOT" "$STAGE" "$RUN"

# Remove only accounts created by this procedure if still unused:
userdel aboiteau-caddy
groupdel aboiteau-caddy
userdel aboiteau
groupdel aboiteau

for name in aboiteau aboiteau-caddy; do
  getent passwd "$name" && echo "FAIL: passwd $name remains"
  getent group "$name" && echo "FAIL: group $name remains"
done
pgrep -af '(/opt/aboiteau/|/opt/aboiteau-caddy/)' || true
ss -lntup | grep -E '[:.](8787|8443|2019)[[:space:]]' || echo "ports closed"
find /etc/aboiteau "$ROOT" "$CADDY_ROOT" "$STAGE" -maxdepth 1 2>/dev/null || true
```

Teardown is measured, not assumed: record absence of units (load state
`not-found`, no enable links under `/etc/systemd/system/multi-user.target.wants`),
exact certificate/key/config/account/group/root/work entries, no matching
process and no TCP/UDP listener on 8787, 8443 or 2019. Never remove
pre-existing accounts or artifacts, never delete while unit state is
unconfirmed, and preserve an interrupted `.release-lock` or partial cleanup
for operator review. Keep evidence/backups per the approved retention policy
and remove synthetic tokens and private keys from scratch locations.

## Evidence collection

Record a private, root-owned 0700 directory containing commands and outputs
for each checklist row, plus hashes and limitations. Suggested contents:

- `preflight.txt`, `environment.txt`: date, OS/kernel, architecture, systemd
  version, cgroup/BPF confirmation, listener baseline, host revision/operator.
- `inputs.sha256`, `bundle.sha256`, `manifest-summary.json`,
  `components.json` digest, signed build receipt reference, Caddy version and
  binary/Caddyfile SHA-256/SHA-512.
- `unit.sha256`, `caddy-unit.sha256`, `fixture-dropin.sha256`, installed
  unit/drop-in comparisons, `systemd-analyze.txt`.
- TLS public certificate subject/issuer/serial/dates/SAN/fingerprint, CA
  certificate fingerprint and trust method, file mode/owner listing; never
  the private key or CA key.
- State tree listing with owner/mode, `data-version`, SQLite inode before and
  after each lifecycle step, optional read-only `PRAGMA quick_check;` result.
- Probe outputs for health, trust/refusal, origin/headers, auth, submit/turn
  retention, rate-limit headers, SSE frame timestamps/heartbeat ms, restart,
  SIGKILL, stop, upgrade/rollback, backup/restore, overlay removal and
  teardown; keep failures and skipped checks visible with their reason.
- Sanitized journal excerpts proving no request paths, query strings, bearer
  tokens, conversation content, access logs or persisted Caddy autosave.
- Limitations: local vs PR CI vs merged vs real host vs live; what was not
  run (including unresolved-hold restoration, data migration, independent
  custody, host-loss, public DNS/cert issuance/rotation, reboot if skipped,
  and any optional tool absent).

Never put bearer/fixture tokens, private keys, CA key, `fixture-binding.json`
contents, raw state database rows, conversation content or credentials into
evidence, commit history, registers or public notes. On public evidence omit
account identifiers, hostnames and private local paths; refer to artifacts by
digest or synthetic label. A green local/CI check cannot establish live host
behavior, and this document's definition grants no deployment, spending,
publication or gate approval.

## Acceptance checklist

Copy this table to the host evidence. For each row check exactly one of Pass,
Fail or Not run with the command/artifact reference. **As recorded on
2026-12-18 from base `ab9d4448` (docs-only change), every row is Not run on a
real host**; no host qualification is claimed. The "Known locally/CI" column
describes rehearsal coverage only, not host evidence.

| ID | Check and expected | Known locally/CI (not host) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CH-01 | Fresh non-Cloudflare Debian/Ubuntu-compatible host; systemd PID 1 249+ with cgroup BPF; no cloudflared/Cloudflare credentials; ports 8787/8443/2019 free; no conflicting accounts/units/paths | Prerequisites documented; clean-host OS not tested | [ ] | [ ] | [x] | `preflight.txt` |
| CH-02 | Dedicated non-login `aboiteau:aboiteau` and separate `aboiteau-caddy:aboiteau-caddy` accounts; unprivileged UID/GID; root/state/release trees owned by `aboiteau` 0700; files 0600/0700; no root service; no symlinks in state | Account/unit static and UI-free unit tests | [ ] | [ ] | [x] | account/stat/find outputs |
| CH-03 | Bundle hashes match independently authenticated receipt; manifest self-verification and pinned capabilities/dependencies pass; first `install` changed true, repeat changed false; `inspect` ok private offline; `state/data-version`=1 and SQLite present | Build/manifest/release tests; Ubuntu CI step wired | [ ] | [ ] | [x] | `bundle.sha256`, `install-*.json`, `inspect-initial.json` |