# Clean-host provisioning and qualification acceptance (#475)

> Status: 2026-12-19 · designated Ubuntu systemd host rerun completed after
> reversible quarantine of the host's Cloudflare artifacts into
> `/var/tmp/aboiteau-cloudflare-quarantine-2026-12-19/` and owner-authorized
> unit-level isolation attestation. Host-run source revision `e120a412` was
> based on `7b0faaf` (docs-only over `7b0faaf`); the branch was later rebased
> onto `dcaaa97` including merged #836, with no delta to systemd build inputs
> (`src/`, `scripts/standalone-install/` unchanged). [Host evidence](evidence/475-ubuntu-systemd-host-2026-12-19.md)
> records **25 Pass — including CH-01 Pass under operator-authorized scope
> variance dated 2026-12-19** — with CH-05/CH-25 **Not run** (not chosen) and
> CH-24 **Not run (blocked until a hold-bearing standalone release exists)**,
> followed by measured teardown. **No roadmap gate changed**; owning-team gate
> review remains separate and #475 gate is not moved. The operator-authorized
> scope variance reuses a non-air-gapped Ubuntu user workstation with
> pre-existing unrelated services/data and running tunnel processes untouched,
> deeper paths outside maxdepth-4 unscanned, 10 Cloudflare hits reversibly
> quarantined outside scanned roots, visible default LAN route, no host-level
> air-gap/firewall claim, and observed unit-level systemd BPF isolation.
> Earlier status: 2026-12-18 procedure defined on base `e9ea464`
> (all rows Not run); the first 2026-12-19 attempt on a shared host failed
> CH-01 (pre-existing unrelated Cloudflare tooling/config and host default
> route) and CH-23 (restored inode not recorded), which drove the procedure
> fixes and the authorized quarantine/rerun recorded in the evidence. This
> document defines the repeatable acceptance run for a fresh, dedicated,
> non-Cloudflare Linux host. It does not by itself authorize deployment or
> replace the staged rehearsal evidence in [runbook.md](runbook.md).
>
> A distinct, narrower **container/PaaS profile** is defined in
> [container-profile-acceptance.md](container-profile-acceptance.md) and was
> exercised on Railway for the synthetic offline fixture; see
> [evidence](evidence/475-railway-container-2026-12-19.md). That profile does
> not qualify the systemd checklist rows below, does not prove #456 physical
> storage-loss durability on an opaque volume, does not satisfy #455
> independent custody and makes no #475 gate transition.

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

## Container/PaaS profile (distinct from this systemd host checklist)

The packaged offline fixture can run as a container/PaaS profile without a
dedicated systemd machine: a pinned `oven/bun:1.4.5-slim` base-image
digest, non-root uid/gid 10001 PID 1 foreground executable, owner-only
0700/0600 state on a persistent volume (Railway mount `/data`), ephemeral
synthetic fixture profile generated inside the volume, loopback
`127.0.0.1:8787` only and no public ingress. Build/runtime contract,
applicability mapping against the systemd checklist rows and limits are in
[container-profile-acceptance.md](container-profile-acceptance.md); the
first Railway run on the synthetic fixture is recorded in
[475-railway-container-2026-12-19.md](evidence/475-railway-container-2026-12-19.md).
That profile passed adapted container checks for build/install integrity
(self-verified), PID 1 identity/umask, state/volume modes, health/refusal/auth
and SSE checks, synthetic turn retention and unchanged SQLite inode across
platform restart/redeploy, and project deletion. The live Railway run predates
post-observation hardening (app-owned `O_EXCL|O_NOFOLLOW` profile helper,
root-owned read-only image bundle, complete TCP/UDP listener enumeration and
redaction before truncation); those changes are locally tested only and need a
fresh isolated deployment for live observation. It does **not** itself qualify the
rows in the systemd checklist below: systemd unit/BPF/journald, Caddy TLS,
SIGKILL supervision, host upgrade/rollback, backup/restore and host teardown
were qualified on a separate designated Ubuntu systemd host rerun
([evidence](evidence/475-ubuntu-systemd-host-2026-12-19.md): 25 Pass including
CH-01 under operator-authorized scope variance; CH-05/CH-25 Not run; CH-24
blocked Not run), while unresolved-hold backup/restore (CH-24) remains
**blocked Not run** until a hold-bearing standalone release exists. #456 physical storage-loss durability is not
proven by an opaque volume; #455 independent custody is not satisfied by a
same-account project; no roadmap gate changes.

## What is already proven, and what only a real host can prove

| Area | Local tests and CI rehearsal already cover | Only the designated real host run proves |
| --- | --- | --- |
| Bundle build, manifest and install | Pinned Linux Bun 1.4.5 build, ELF audit, manifest integrity, release provenance/SBOM/notes validation, detached ES256 attestation fixture tests, socket-denied install/repeat/upgrade/rollback and incompatible-state refusal; Ubuntu CI step wired for this | The fetched/transferred bundle and detached signature are independently authenticated against an out-of-band trust anchor before execution; a persistent system account installs it into the real host root; real state ownership, data-version and SQLite files survive on the host disk |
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
  `openssl`, `jq`, `sha256sum`, `sha512sum`, `stat`, `find`, `getent`,
  `useradd`, `groupadd`, `install`, `tar`, `ss` (iproute2), `cmp`,
  `readlink`, `pgrep`, `awk`, `grep`, `mktemp`, `ip`, and `timeout`
  (coreutils); optional `systemd-analyze`, `sqlite3`, `nft`, and `iptables`. If a required tool is absent,
  record that check as Not run; do not substitute an unverified claim.

### Trusted inputs, staged outside the install root

- One or more release bundles built by the pinned Linux Bun 1.4.5 builder on
  the reviewed source revision, with `manifest.json`, `components.json`,
  `provenance.json`, `sbom.cdx.json`, `RELEASE-NOTES.md` and an independently
  authenticated build receipt containing the source revision and
  executable/manifest digests. The offline build's capabilities and empty
  dependency list are part of that receipt. Self-verification detects
  corruption, not a substituted publisher, so compare against the receipt
  before running the installer.
- A detached `manifest.sig.json` sidecar outside the measured bundle and an
  independently obtained trust anchor file outside the bundle, verified before
  execution on the trusted staging builder (or by an already-trusted verifier,
  not by executing the new bundle binary) with the repository's
  `scripts/standalone-install/attest.ts` `verify BUNDLE SIGNATURE TRUST`. The trust anchor must be delivered out-of-band; never accept a key
  embedded in the bundle or use trust-on-first-use. The local implementation
  covers strict provenance/SBOM/notes schemas, ES256 keyId and subject digest
  checks, active/revoked/expired/rotation trust rules and negative fixtures
  only. **No production signing key, key-custody ceremony, published trust
  anchor or real signed production release exists yet; real signed production
  release and key custody remain Not run.** Fixture or rehearsal keys are
  ephemeral test keys only and must never be treated as production trust. For
  this fixture-host procedure only, the trusted staging builder may generate
  an ephemeral ES256 rehearsal key, sign the staged fixture bundle offline
  (private key never on the host, in the bundle, in logs or in evidence), and
  transfer only the detached signature and public trust file.
- The official pinned Caddy 2.8.4 release archive for the host architecture.
  [scripts/standalone-install/caddy-release.ts](../scripts/standalone-install/caddy-release.ts)
  pins the **downloaded tarball's** SHA-256 and SHA-512 (not the extracted
  binary's hash). Verify the archive bytes against both pins before extracting,
  or generate and retain the script's JSON receipt; then verify the extracted
  `caddy` file is a regular, single-link, non-empty file and `caddy version`
  reports exact first token `v2.8.4`. Record the extracted binary's own
  SHA-256 separately. Do not use a package-manager Caddy of another version.
- The exact [deploy/standalone/Caddyfile](../deploy/standalone/Caddyfile)
  (HTTP/1.1 and HTTP/2 only; no HTTP/3/UDP/QUIC, admin off, autosave off, access
  log discarded, no automatic HTTPS or issuance).
- An offline CA certificate and leaf certificate/key for DNS SAN
  `localhost` only, with `serverAuth` EKU, generated or transferred from a
  trusted offline authority. Keep the CA private key off the host. Supply a
  separate unrelated CA certificate (not the offline CA) for the explicit
  `--cacert` negative trust check. Manual rotation is required; no ACME or
  network fetch is used.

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
UNRELATED_CA=$STAGE/unrelated-ca.crt
NEG=/opt/aboiteau-neg
NEG_INCOMPAT=/opt/aboiteau-neg-incompatible
RUN=/var/tmp/aboiteau-run
EVIDENCE=/var/tmp/aboiteau-acceptance-$(date -u +%Y%m%dT%H%M%SZ)
BACKUP=/var/tmp/aboiteau-backup-$(date -u +%Y%m%dT%H%M%SZ)
```

`RUN` is a private scratch directory for the service account. `EVIDENCE` is
root-owned 0700 and must contain no secret values; see
[Evidence collection](#evidence-collection). `BACKUP` is a **separate**
root-owned 0700 directory outside `$EVIDENCE` for raw state archives, which
can contain synthetic tokens and SQLite content; never move or copy its raw
files into `$EVIDENCE` or the repository. Run the procedure in one persistent
root shell so variables and the `wait_health` helper defined below persist.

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
  if [ -d /run/systemd/system ]; then
    echo "systemd-pid1=yes"
  else
    echo "CONFLICT systemd-pid1=no"
  fi
  systemctl --version | head -n1
  systemd_version=$(systemctl --version | awk 'NR==1 {print $2}')
  echo "systemd-version=${systemd_version:-unknown}"
  [ "${systemd_version:-0}" -ge 249 ] &&
    echo "systemd>=249=yes" || echo "CONFLICT systemd<249"
  test -f /sys/fs/cgroup/cgroup.controllers &&
    echo "cgroup2-controllers=yes" || echo "CONFLICT cgroup2-missing"
  mount | grep ' on /sys/fs/cgroup type cgroup2 ' || echo "CONFLICT cgroup2-not-mounted"
  # Kernel BPF/cgroup evidence; if config is hidden, record the absence and
  # verify the runtime SocketBind/IPAddress properties after unit start.
  ( zcat /proc/config.gz 2>/dev/null ||
    cat "/boot/config-$(uname -r)" 2>/dev/null ) |
    grep -E '^CONFIG_CGROUP_BPF=y$' || echo "CONFIG_CGROUP_BPF not visible"
  getent hosts localhost
  getent passwd aboiteau || true
  getent passwd aboiteau-caddy || true
  getent group aboiteau || true
  getent group aboiteau-caddy || true
  if command -v cloudflared >/dev/null 2>&1; then
    echo "CONFLICT cloudflared present"
  else
    echo "cloudflared=absent"
  fi
  if command -v wrangler >/dev/null 2>&1; then
    echo "CONFLICT wrangler present"
  else
    echo "wrangler=absent"
  fi
  # List variable names only; never print credential values into evidence.
  cloudflare_env_names=$(env | cut -d= -f1 |
    grep -Ei '^(CLOUDFLARE_|CF_API|CF_ACCOUNT|WRANGLER_|NODE_AUTH_TOKEN)' || true)
  if [ -n "$cloudflare_env_names" ]; then
    printf '%s\n' "$cloudflare_env_names" | sed 's/^/CONFLICT cloudflare-env-name=/'
  else
    echo "cloudflare-env-name=none"
  fi
  cloudflare_files=$(find /etc /root /home /opt /srv -maxdepth 4 \
    \( -name 'wrangler.toml' -o -name 'wrangler.jsonc' -o -name '.wrangler' \
       -o -name 'cloudflared*' \) -print 2>/dev/null | head -50)
  if [ -n "$cloudflare_files" ]; then
    printf '%s\n' "$cloudflare_files" | sed 's/^/CONFLICT cloudflare-config=/'
  else
    echo "cloudflare-config=none"
  fi
  for p in 8787 8443 2019; do ss -lntup | grep -E "[:.]${p}[[:space:]]" || true; done
  for path in "$ROOT" "$STAGE" "$CADDY_ROOT" /etc/aboiteau \
              /etc/systemd/system/aboiteau.service \
              /etc/systemd/system/aboiteau-caddy.service \
              /etc/systemd/system/aboiteau.service.d \
              /etc/systemd/system/multi-user.target.wants/aboiteau.service \
              /etc/systemd/system/multi-user.target.wants/aboiteau-caddy.service \
              /var/lib/aboiteau-caddy /var/lib/aboiteau "$NEG" "$NEG_INCOMPAT"; do
    if [ -e "$path" ] || [ -L "$path" ]; then echo "CONFLICT $path"; fi
  done
  # Outbound-network isolation evidence (record one or an operator attestation):
  echo "--- network isolation ---"
  ip route 2>/dev/null || true
  cat /etc/resolv.conf 2>/dev/null || true
  ( nft list ruleset 2>/dev/null || iptables -S 2>/dev/null || true ) | head -80
} | tee "$EVIDENCE/preflight.txt"
```

Require no conflict lines, no existing `aboiteau`/`aboiteau-caddy` entries,
no drop-in directory or enable links, no listeners on 8787, 8443 or 2019
(TCP or UDP), and no Cloudflare tooling or environment/config. The outbound
network must be blocked/isolated (no default route), or record an operator
attestation naming the isolation mechanism and date. Record systemd version
`>=249`, cgroup2, and BPF evidence; if the kernel config is not visible,
record that and verify runtime `SocketBind*`/`IPAddress*` properties after
start. Fail the run if the host already carries production state or unrelated
`/etc/aboiteau` content.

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
# Staging is a root-owned read-only input, not the installed release tree.
# Set exact modes rather than preserving transfer/setuid bits or using a
# blanket a+rX: directories 0755, regular files 0644, binary 0755, no links.
test -z "$(find "$BUNDLE" -type l -print -quit)"
find "$BUNDLE" -type d -exec chmod 0755 {} +
find "$BUNDLE" -type f ! -path "$BUNDLE/bin/aboiteau" -exec chmod 0644 {} +
chmod 0755 "$BUNDLE/bin/aboiteau"
sha256sum "$BUNDLE/manifest.json" "$BUNDLE/bin/aboiteau" \
  "$BUNDLE/components.json" "$BUNDLE/provenance.json" "$BUNDLE/sbom.cdx.json" \
  "$BUNDLE/RELEASE-NOTES.md" | tee "$EVIDENCE/bundle.sha256"
jq '{version, target, data, capabilities, dependencies,
     files: [.files[] | {path, bytes, sha256}]}' "$BUNDLE/manifest.json" \
  > "$EVIDENCE/manifest-summary.json"

# Detached signature and public trust anchor are staged outside $BUNDLE and
# independently delivered. The private signing key never reaches the host.
install -m 0644 -o root -g root \
  /path/to/staged/manifest.sig.json "$STAGE/manifest.sig.json"
install -m 0644 -o root -g root \
  /path/to/staged/release-trust.json "$STAGE/release-trust.json"
test ! -e "$BUNDLE/manifest.sig.json"
test ! -e "$BUNDLE/release-trust.json"
sha256sum "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
  | tee "$EVIDENCE/attestation-inputs.sha256"
# On the trusted staging builder with this reviewed checkout and Bun (not by
# executing the untrusted new bundle binary), verify the detached signature
# before transfer and carry the redacted report to the host evidence:
#   bun --no-env-file --no-install scripts/standalone-install/attest.ts verify \
#     "$BUNDLE" "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
#     > "$EVIDENCE/attestation.json"
# See Trusted inputs for the production key-custody limit.
```

Compare the manifest and executable digests, version, target architecture,
data range, capability list and empty dependency list with the independently
authenticated build receipt, and inspect provenance/SBOM/notes consistency
with the manifest. The installer re-verifies the manifest, file
sizes/SHA-256, real-file and single-link rules, release documents and package
pins; the attested install path also verifies the detached signature and trust
anchor outside the measured bundle before activation; a mismatch, missing
sidecar, tampered manifest/signature, unknown/wrong key or expired trust must
stop here, before any file executes. Never place the private signing key or a
key file in `$BUNDLE`, `$EVIDENCE` or `$BACKUP`. `$STAGE` is root-owned
0755 and readable but not writable by `aboiteau`; the installer later copies
files into the owner-only `$ROOT/releases/<version>` tree as
`aboiteau:aboiteau` directories 0700, files 0600, executable 0700. Do not
leave writable bundles in the install root.

### 4. Caddy binary, Caddyfile, offline certificate and trust

Install the pinned Caddy release only after verifying its **archive** digests,
then verify the extracted binary itself, install the exact reviewed Caddyfile,
and install only the leaf certificate/key plus public CA certificates. Keep
the CA private key off the host.

The pins in
[scripts/standalone-install/caddy-release.ts](../scripts/standalone-install/caddy-release.ts)
are for the official `caddy_2.8.4_linux_<arch>.tar.gz` archive. Use one of
these two paths and record the result:

```sh
# Option A (recommended): on the trusted Linux staging builder, run the
# repository downloader. It verifies archive SHA-256 and SHA-512 before
# extraction, requires extracted caddy to be a regular, single-link, non-empty
# file, and checks exact v2.8.4 first-token output. Transfer the extracted
# caddy and its JSON receipt intact.
#   install -d -m 0700 "$STAGE/caddy-release"
#   bun --no-env-file --no-install scripts/standalone-install/caddy-release.ts \
#     "$STAGE/caddy-release" | tee "$EVIDENCE/caddy-release-receipt.json"
#
# --- Option B commands (skip this section if Option A provided caddy) ---
# Option B (offline archive): verify both archive digests BEFORE extracting.
# The expected values are the host-architecture pins from caddy-release.ts.
case "$(uname -m)" in
  x86_64)
    EXPECTED_SHA256=a7e8306c54138cf88e371c5ec0caf7baf142ecc1d60a30897dfb67d65d3748c8
    EXPECTED_SHA512=b8bec15d14fb033562af9f207850027bcbaa1f891edc9efe00d38bf39e1bf9944f8b6b8eba041ddd4c171cd70c905174c704d705be2f23bc678fe1eaf37a2485
    CADDY_ARCH=amd64 ;;
  aarch64|arm64)
    EXPECTED_SHA256=93a3eb31883d678c6590c6d823eb6bb9f7a3af66dcd9d53df3eb2c7528b2af05
    EXPECTED_SHA512=5466234be3e988071cef937aedbdd94c15b6f75cf7307397e67c2641219ac9bfe2c2bb3b31fc05bc68d3b6398bbe50abfa16ccf3b127318ccac31115ad26507c
    CADDY_ARCH=arm64 ;;
  *) echo "Unsupported Caddy architecture"; exit 1 ;;
esac
CADDY_ARCHIVE=/path/to/caddy_2.8.4_linux_${CADDY_ARCH}.tar.gz
printf '%s  %s\n' "$EXPECTED_SHA256" "$CADDY_ARCHIVE" | sha256sum -c - \
  > "$EVIDENCE/caddy-archive-digests.txt" 2>&1 ||
  { echo "FAIL: Caddy archive SHA-256 mismatch"; cat "$EVIDENCE/caddy-archive-digests.txt"; exit 1; }
printf '%s  %s\n' "$EXPECTED_SHA512" "$CADDY_ARCHIVE" | sha512sum -c - \
  >> "$EVIDENCE/caddy-archive-digests.txt" 2>&1 ||
  { echo "FAIL: Caddy archive SHA-512 mismatch"; cat "$EVIDENCE/caddy-archive-digests.txt"; exit 1; }
cat "$EVIDENCE/caddy-archive-digests.txt"
# Extract only after both archive checks pass:
mkdir -m 0700 -p "$RUN/caddy-extract"
tar --no-same-owner -xzf "$CADDY_ARCHIVE" -C "$RUN/caddy-extract" caddy

# For Option A use CADDY_CANDIDATE="$STAGE/caddy-release/caddy"; for Option B:
CADDY_CANDIDATE="$RUN/caddy-extract/caddy"
test "$(stat -c '%F' "$CADDY_CANDIDATE")" = "regular file"
test "$(stat -c '%h' "$CADDY_CANDIDATE")" = "1"
test -s "$CADDY_CANDIDATE"
install -d -m 0755 -o root -g root "$CADDY_ROOT"
install -m 0755 -o root -g root "$CADDY_CANDIDATE" "$CADDY_BIN"
"$CADDY_BIN" version | tee "$EVIDENCE/caddy-version.txt"
test "$(awk 'NR==1 {print $1}' "$EVIDENCE/caddy-version.txt")" = "v2.8.4"
sha256sum "$CADDY_BIN" | tee "$EVIDENCE/caddy-binary.sha256"

# The reviewed commit's Caddyfile is staged as Caddyfile.expected from a
# trusted checkout, e.g.:
#   git -C /path/to/reviewed-checkout show <reviewed-sha>:deploy/standalone/Caddyfile > Caddyfile.expected
install -m 0644 -o root -g root /path/to/staged/Caddyfile.expected "$STAGE/Caddyfile.expected"
install -m 0644 -o root -g root /path/to/staged/Caddyfile "$STAGE/Caddyfile"
sha256sum "$STAGE/Caddyfile.expected" "$STAGE/Caddyfile" | tee "$EVIDENCE/caddyfile.sha256"
cmp -s "$STAGE/Caddyfile.expected" "$STAGE/Caddyfile" ||
  { echo "Caddyfile differs from reviewed deploy/standalone/Caddyfile"; exit 1; }

install -d -m 0755 -o root -g root /etc/aboiteau "$TLS_DIR"
install -m 0644 -o root -g root /path/to/offline/localhost.crt "$TLS_DIR/localhost.crt"
install -m 0640 -o root -g aboiteau-caddy /path/to/offline/localhost.key "$TLS_DIR/localhost.key"
install -m 0644 -o root -g root /path/to/offline/ca.crt "$CA"
install -m 0644 -o root -g root /path/to/unrelated-ca.crt "$UNRELATED_CA"
install -m 0644 -o root -g root "$STAGE/Caddyfile" /etc/aboiteau/Caddyfile
cmp -s "$STAGE/Caddyfile" /etc/aboiteau/Caddyfile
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
openssl verify -purpose sslserver -CAfile /path/to/offline/ca.crt \
  /path/to/offline/localhost.crt | tee "$EVIDENCE/tls-cert-verify.txt"
openssl x509 -in /path/to/offline/localhost.crt -noout -ext subjectAltName \
  | tee "$EVIDENCE/tls-cert-san.txt"
# Must show only: X509v3 Subject Alternative Name: DNS:localhost
openssl x509 -in /path/to/offline/localhost.crt -noout -subject -issuer \
  -serial -dates -fingerprint -sha256 | tee "$EVIDENCE/tls-cert-info.txt"
stat -c '%a %U %G %n' /etc/aboiteau /etc/aboiteau/Caddyfile "$TLS_DIR" \
  "$TLS_DIR/localhost.crt" "$TLS_DIR/localhost.key" "$CA" "$UNRELATED_CA" \
  | tee "$EVIDENCE/tls-modes.txt"
```

Client trust is explicit: pass `--cacert "$CA"` to TLS probes. Do not add the
offline CA to the host trust store for this procedure. If an operator instead
installs it into the OS trust store (`/usr/local/share/ca-certificates` plus
`update-ca-certificates`), record that change and remove it during teardown;
use an unrelated untrusted CA or bundle for the negative trust check. Trust
rotates manually; no certificate is fetched automatically.

Write the operator-provided Caddy unit below and install it at
`/etc/systemd/system/aboiteau-caddy.service` with explicit `0644`
`root:root` ownership and mode. This unit is a clean-host provisioning
artifact, not a repository template; record its SHA-256 and verify the paths,
account, pre-start directory and restrictions match. It runs Caddy as
`aboiteau-caddy`, gives it only `127.0.0.1:8443` binding and loopback
egress, and keeps systemd hardening on.

```sh
cat > /etc/systemd/system/aboiteau-caddy.service <<'UNIT'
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
UNIT
chown root:root /etc/systemd/system/aboiteau-caddy.service
chmod 0644 /etc/systemd/system/aboiteau-caddy.service
stat -c '%a %U %G %n' /etc/systemd/system/aboiteau-caddy.service  # 644 root root
sha256sum /etc/systemd/system/aboiteau-caddy.service | tee "$EVIDENCE/caddy-unit.sha256"
```

### 5. Install the bundle and render/install the controller unit

Run all installer, inspection, check, unit-render and rollback commands as the
unprivileged `aboiteau` account with an isolated home/temp directory.

```sh
install -d -m 0700 -o aboiteau -g aboiteau "$RUN"
# Every install uses the five-argument attested form: absolute bundle,
# detached signature and public trust anchor paths outside $BUNDLE.
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$BUNDLE/bin/aboiteau" install "$ROOT" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
  | tee "$EVIDENCE/install-first.json"
# Expected: {"ok":true,"changed":true,"version":"0.1.0"}

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$BUNDLE/bin/aboiteau" install "$ROOT" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
  | tee "$EVIDENCE/install-repeat.json"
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

cp "$RUN/aboiteau.service" "$EVIDENCE/rendered.service"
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
# Bounded health retry used after every controller start/restart/upgrade/restore.
wait_health() {
  for i in $(seq 1 100); do
    if curl --noproxy '*' -fsS --max-time 1 http://127.0.0.1:8787/health \
      2>/dev/null | grep -qx ok; then return 0; fi
    sleep 0.2
  done
  echo "Controller did not become healthy on 127.0.0.1:8787" >&2
  return 1
}
ss -lntup | grep -E '[:.]8787[[:space:]]' && { echo "8787 already in use"; exit 1; }
systemctl enable --now aboiteau.service
systemctl is-enabled aboiteau.service | tee "$EVIDENCE/enabled.txt"   # enabled
systemctl is-active aboiteau.service | tee "$EVIDENCE/active.txt"     # active
wait_health
curl --noproxy '*' -fsS http://127.0.0.1:8787/health | tee "$EVIDENCE/health-direct.txt"  # ok
systemctl show --no-pager -p ActiveState -p SubState -p MainPID -p User -p Group \
  -p WorkingDirectory -p Environment -p ProtectSystem -p ProtectHome \
  -p NoNewPrivileges -p Restart -p FragmentPath -p DropInPaths \
  -p IPAddressDeny -p IPAddressAllow -p SocketBindDeny -p SocketBindAllow aboiteau.service \
  | tee "$EVIDENCE/aboiteau-show.txt"
# Verify the runtime accepted the BPF-backed address/socket limits. systemd 255
# displays IPAddressDeny=any expanded to "::/0 0.0.0.0/0" and
# SocketBindAllow=ipv4:tcp:8787 normalized to "ipv4:tcp8787"; accept those
# equivalent normalized forms and record the observed values.
DENY=$(systemctl show -p IPAddressDeny --value aboiteau.service)
BIND=$(systemctl show -p SocketBindAllow --value aboiteau.service)
printf 'IPAddressDeny=%s\nIPAddressAllow=%s\nSocketBindDeny=%s\nSocketBindAllow=%s\n' \
  "$DENY" "$(systemctl show -p IPAddressAllow --value aboiteau.service)" \
  "$(systemctl show -p SocketBindDeny --value aboiteau.service)" "$BIND" \
  | tee "$EVIDENCE/runtime-bpf.txt"
case "$DENY" in any|"::/0 0.0.0.0/0") ;; *) echo "FAIL IPAddressDeny=$DENY"; exit 1 ;; esac
test "$(systemctl show -p IPAddressAllow --value aboiteau.service)" = 127.0.0.1/32
test "$(systemctl show -p SocketBindDeny --value aboiteau.service)" = any
case "$BIND" in ipv4:tcp:8787|ipv4:tcp8787) ;; *) echo "FAIL SocketBindAllow=$BIND"; exit 1 ;; esac
PID=$(systemctl show -p MainPID --value aboiteau.service)
grep -E '^(Uid|Gid|Groups|Umask):' "/proc/$PID/status" | tee "$EVIDENCE/process.txt"
# Expected: Uid/Gid aboiteau, no supplementary privileges, Umask 0077.
stat -c '%a %U %G %n' "$ROOT/state/serve.lock"
awk 'NR==1 {print "lock-pid=" $1}' "$ROOT/state/serve.lock" | tee "$EVIDENCE/lock-pid.txt"
test "$(awk 'NR==1 {print $1}' "$ROOT/state/serve.lock")" = "$PID"
ss -lntup | tee "$EVIDENCE/listeners-baseline.txt"
# Expected: only 127.0.0.1:8787 TCP for aboiteau; no 8787 UDP, no 8443/2019 yet.
journalctl -u aboiteau.service --no-pager -o cat | tail -n 20 | tee "$EVIDENCE/journal-start.txt"
```

Direct loopback checks without the fixture overlay:

```sh
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/health \
  | tee "$EVIDENCE/health-direct-status.txt" # 200
for h in 'Host: foreign.invalid' 'Origin: https://evil.invalid' 'Forwarded: for=198.51.100.7' \
         'X-Forwarded-For: 198.51.100.7' 'X-Real-IP: 198.51.100.7' \
         'CF-Connecting-IP: 198.51.100.7'; do
  curl --noproxy '*' -sS -o /dev/null -H "$h" -w "%{http_code} $h\n" http://127.0.0.1:8787/health
done | tee "$EVIDENCE/direct-refusals.txt"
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
cp /etc/systemd/system/aboiteau.service.d/10-fixture.conf "$EVIDENCE/fixture-dropin.conf"
systemctl daemon-reload
systemctl restart aboiteau.service
# Type=exec returns once the process is spawned; wait for the listener before probes.
wait_health
systemctl show --no-pager -p Environment -p DropInPaths aboiteau.service \
  | tee "$EVIDENCE/fixture-loaded.txt"
```

Keep `$DEV` and `$READER` only in the operator shell/private password
manager; never copy them into `$EVIDENCE` or public notes. The synthetic
conversation key is
`tenant:rehearsal:agent:default:portable:session`; URL-encode it as
`tenant%3Arehearsal%3Aagent%3Adefault%3Aportable%3Asession`.

```sh
stat -c '%a %U %G %n' "$ROOT/state/fixture-binding.json" \
  | tee "$EVIDENCE/fixture-modes.txt"  # 600 aboiteau aboiteau
ENC='tenant%3Arehearsal%3Aagent%3Adefault%3Aportable%3Asession'
DIRECT=http://127.0.0.1:8787
WRONG_BEARER=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# Missing/wrong bearer and reader write refusal on the direct adapter:
curl --noproxy '*' -sS -D "$EVIDENCE/direct-unauth.headers" -o "$EVIDENCE/direct-unauth.json" \
  "$DIRECT/api/conversations/$ENC/events"
# Expected: 401 JSON {"error":"access denied"}, no text/event-stream.
curl --noproxy '*' -sS -D "$EVIDENCE/direct-wrong-bearer.headers" \
  -o "$EVIDENCE/direct-wrong-bearer.json" \
  -H "authorization: Bearer $WRONG_BEARER" "$DIRECT/api/conversations/$ENC/events"
# Expected: 401 JSON {"error":"access denied"}, no text/event-stream.
! grep -qi '^content-type:.*event-stream' "$EVIDENCE/direct-unauth.headers" \
  "$EVIDENCE/direct-wrong-bearer.headers"
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' -X POST \
  -H "authorization: Bearer $READER" -H 'content-type: application/json' \
  --data '{"text":"synthetic prompt","idempotencyKey":"direct-reader"}' \
  "$DIRECT/api/conversations/$ENC/messages" \
  | tee "$EVIDENCE/direct-reader-post.txt"   # 403
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' \
  "$DIRECT/api/conversations/tenant%3Aother%3Aagent%3Adefault%3Aportable%3Asession/events" \
  -H "authorization: Bearer $READER" \
  | tee "$EVIDENCE/direct-unknown.txt"   # 404
```

### 8. Caddy start, TLS trust and proxy refusals

Start Caddy after the controller is active, then measure listeners and log
output. Confirm the admin port 2019 and UDP/QUIC are absent.

```sh
systemctl enable --now aboiteau-caddy.service
systemctl is-enabled aboiteau-caddy.service | tee "$EVIDENCE/caddy-enabled.txt"  # enabled
systemctl is-active aboiteau-caddy.service | tee "$EVIDENCE/caddy-active.txt"    # active
systemctl show --no-pager -p ActiveState -p SubState -p MainPID -p User -p Group \
  -p WorkingDirectory -p FragmentPath aboiteau-caddy.service | tee "$EVIDENCE/caddy-show.txt"
ss -lntup | tee "$EVIDENCE/listeners-tls.txt"
ss -lnup | tee "$EVIDENCE/listeners-tls-udp.txt"
# Expected: Caddy TCP only on 127.0.0.1:8443, no UDP 8443, no :2019, no 80/443.
for port in 8443 8787 2019; do
  ss -lntup | grep -E "[:.]${port}[[:space:]]" || echo "closed $port"
done | tee "$EVIDENCE/listener-port-check.txt"
if find /var/lib/aboiteau-caddy -mindepth 1 -maxdepth 4 -printf '%P\n' 2>/dev/null |
   tee "$EVIDENCE/caddy-home.txt" | grep -q .; then
  echo "FAIL: unexpected files in Caddy home"; exit 1
fi
# Initial startup journal snapshot; post-restart and post-stop snapshots below
# are compared against the exact startup/shutdown allowlist. The raw unit journal
# also includes systemd manager lines; classify Caddy process output separately
# with _COMM=caddy (scope with --since on a host with prior journal entries).
journalctl -u aboiteau-caddy.service --no-pager -o cat | tee "$EVIDENCE/caddy-journal-start.txt"
journalctl -u aboiteau-caddy.service _COMM=caddy --no-pager -o cat \
  | tee "$EVIDENCE/caddy-journal-start-process.txt"
```

Caddy output must start with the exact three-message startup sequence
(`using config from file`, `adapted config to JSON`, `redirected default
logger` with `from: stderr` and `to: discard`). After a restart, the new
process emits that startup sequence again; any prior-process shutdown info
lines must be in the allowlist below. After a stop, only these info-level
shutdown messages are allowed beyond the startup sequence (matching
[scripts/standalone-install/tls-checks.ts](../scripts/standalone-install/tls-checks.ts)):

- `shutting down apps, then terminating`
- `servers shutting down; grace period initiated`
- `servers shutting down with eternal grace period`
- `exiting; bypassing further shutdown reloads`
- `shutting down admin server`

Any other line, any access-log record, any non-info record outside the exact
startup sequence, or any line in the post-restart/post-stop snapshots outside
the startup/shutdown allowlists fails this check. The Caddy home must contain
no `autosave.json` and no log file.

Run TLS probes against `https://localhost:8443` with explicit `--cacert "$CA"`.
Keep one consistent `curl` variable so the Origin and headers are not lost:

```sh
BASE=https://localhost:8443
tls_curl() { curl --noproxy '*' -sS --cacert "$CA" --resolve localhost:8443:127.0.0.1 "$@"; }
# Bounded TLS readiness retry after Caddy starts/restarts:
for i in $(seq 1 100); do
  if tls_curl --max-time 1 "$BASE/health" 2>/dev/null | grep -qx ok; then break; fi
  sleep 0.2
done
tls_curl -o "$EVIDENCE/tls-health.body" -w '%{http_code} %{http_version}\n' "$BASE/health" \
  | tee "$EVIDENCE/tls-health.txt"
cat "$EVIDENCE/tls-health.body" | tee "$EVIDENCE/tls-health-body.txt" # 200 ok
tls_curl --http2 -o /dev/null -w 'h2=%{http_version} status=%{http_code}\n' "$BASE/health" \
  | tee "$EVIDENCE/tls-http2.txt"
tls_curl --http1.1 -o /dev/null -w 'h1.1=%{http_version} status=%{http_code}\n' "$BASE/health" \
  | tee "$EVIDENCE/tls-http11.txt"
# Both HTTP/2 and HTTP/1.1 must succeed; there must be no HTTP/3/UDP listener.

# Untrusted client using an unrelated CA bundle must fail certificate verify:
if curl --noproxy '*' --resolve localhost:8443:127.0.0.1 -sS \
  --cacert "$UNRELATED_CA" -o /dev/null "$BASE/health" \
  2>"$EVIDENCE/untrusted.err"; then
  echo "FAIL: trusted with unrelated CA"; exit 1
fi
grep -Ei 'certificate|verify|self.signed|unable' "$EVIDENCE/untrusted.err"

# Plain HTTP on the TLS port: 400, no redirect/Location:
curl --noproxy '*' -sS -D "$EVIDENCE/plain.headers" -o /dev/null http://127.0.0.1:8443/health
head -n1 "$EVIDENCE/plain.headers" | tee "$EVIDENCE/plain-status.txt"  # HTTP/1.1 400 Bad Request
! grep -qi '^location:' "$EVIDENCE/plain.headers"

# Exact and absent Origin succeed; foreign Origins are empty 403:
{
  for origin in 'https://localhost:8443' ''; do
    if [ -n "$origin" ]; then
      tls_curl -H "Origin: $origin" -o "$RUN/body" \
        -w "origin=$origin %{http_code} %{size_download}\n" "$BASE/health"
    else
      tls_curl -o "$RUN/body" -w "origin=absent %{http_code} %{size_download}\n" "$BASE/health"
    fi
  done
  for origin in 'https://evil.invalid' 'http://localhost:8443' 'https://localhost:8443/'; do
    tls_curl -H "Origin: $origin" -o "$RUN/body" \
      -w "origin=$origin %{http_code} %{size_download}\n" "$BASE/health"
    # Expected: 403 0
  done
} | tee "$EVIDENCE/tls-origins.txt"

# Address claims and spoofed proxy metadata are empty 403 before the adapter:
{
  for header in 'Forwarded: for=198.51.100.7' 'X-Forwarded-For: 198.51.100.7' \
                'X-Real-IP: 198.51.100.7' 'CF-Connecting-IP: 198.51.100.7'; do
    tls_curl -H "Origin: https://localhost:8443" -H "$header" -o "$RUN/body" \
      -w "$header -> %{http_code} %{size_download}\n" "$BASE/health"
    # Expected: 403 0
  done
} | tee "$EVIDENCE/tls-claims.txt"

# Unauthenticated SSE through Caddy must be 401 JSON, not event-stream:
tls_curl -D "$EVIDENCE/tls-unauth.headers" -o "$EVIDENCE/tls-unauth.json" \
  "$BASE/api/conversations/$ENC/events"
head -n1 "$EVIDENCE/tls-unauth.headers" | tee "$EVIDENCE/tls-unauth-status.txt"
cat "$EVIDENCE/tls-unauth.json" | tee "$EVIDENCE/tls-unauth-body.txt"
! grep -qi '^content-type:.*event-stream' "$EVIDENCE/tls-unauth.headers"

# Admin endpoint closed:
if curl --noproxy '*' -sS --max-time 2 http://127.0.0.1:2019/config/ >/dev/null 2>&1; then
  echo "FAIL: Caddy admin port reachable"; exit 1
fi
echo "admin-port-2019=closed" | tee "$EVIDENCE/tls-admin-closed.txt"

# Caddy restart: assert a new MainPID, bounded TLS health, capture restart
# show/journal, and still no admin/UDP listener.
CADDY_PID1=$(systemctl show -p MainPID --value aboiteau-caddy.service)
systemctl restart aboiteau-caddy.service
for i in $(seq 1 100); do
  CADDY_PID2=$(systemctl show -p MainPID --value aboiteau-caddy.service)
  if [ -n "$CADDY_PID2" ] && [ "$CADDY_PID2" != 0 ] && [ "$CADDY_PID2" != "$CADDY_PID1" ] &&
     tls_curl --max-time 1 "$BASE/health" 2>/dev/null | grep -qx ok; then break; fi
  sleep 0.2
done
test -n "$CADDY_PID2" && test "$CADDY_PID2" != 0 && test "$CADDY_PID2" != "$CADDY_PID1"
systemctl is-active aboiteau-caddy.service | tee "$EVIDENCE/caddy-active-restart.txt"
systemctl show --no-pager -p ActiveState -p SubState -p MainPID -p NRestarts \
  aboiteau-caddy.service | tee "$EVIDENCE/caddy-show-restart.txt"
tls_curl --max-time 1 "$BASE/health" | tee "$EVIDENCE/tls-health-restart.txt" # ok
journalctl -u aboiteau-caddy.service --no-pager -o cat | tee "$EVIDENCE/caddy-journal-restart.txt"
journalctl -u aboiteau-caddy.service _COMM=caddy --no-pager -o cat \
  | tee "$EVIDENCE/caddy-journal-restart-process.txt"
if ss -lntup | grep -E '[:.]2019[[:space:]]'; then echo "FAIL: admin port open"; exit 1; fi
if ss -lnup | grep -E '[:.]8443[[:space:]]'; then echo "FAIL: UDP 8443 open"; exit 1; fi
echo "caddy-restart=listener-policy-ok" | tee "$EVIDENCE/caddy-restart-listeners.txt"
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
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"' \
  | tee "$EVIDENCE/turn-retained.json"

# Authorized SSE through Caddy: capture client-measured arrival times. The
# leading number is the loop's elapsed-ms prefix (NOT a server timestamp);
# the server emits ': heartbeat' frames at the 15 s cadence. Expected elapsed
# prefix for ': heartbeat' is 10000-20000 ms; a 10 s cutoff fails.
START=$(date +%s%3N)
timeout 25s curl --noproxy '*' -sS -N --cacert "$CA" \
  --resolve localhost:8443:127.0.0.1 \
  -H "authorization: Bearer $READER" -H 'Origin: https://localhost:8443' \
  "$BASE/api/conversations/$ENC/events" |
  while IFS= read -r line; do
    printf '%s %s\n' "$(( $(date +%s%3N) - START ))" "$line"
  done | tee "$EVIDENCE/sse-timing.txt"
# Required: a line containing ': connected' and a line containing
# ': heartbeat' whose leading client-measured elapsed-ms prefix is between
# 10000 and 20000. The server emits only ': heartbeat' (no timestamp or ms
# value). The timeout/disconnect is expected after capture.

# Disconnect did not cancel the accepted turn:
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"' \
  | tee "$EVIDENCE/turn-after-disconnect.json"

# Credential-scoped rate limit: after the submit, 59 GETs succeed and the
# 60th GET (61st request for this credential) returns 429 RATE_LIMITED.
: > "$EVIDENCE/rate-limit-sequence.txt"
for i in $(seq 1 60); do
  code=$(tls_curl -o "$EVIDENCE/rate-limit-body.json" -D "$EVIDENCE/rate-limit.headers" \
    -w '%{http_code}' -H "authorization: Bearer $DEV" \
    "$BASE/api/conversations/$ENC/turns/$TURN_ENC")
  echo "$i $code" | tee -a "$EVIDENCE/rate-limit-sequence.txt"
  if [ "$code" = 429 ]; then
    grep -Ei '^(HTTP/|ratelimit-(limit|remaining):|retry-after:)' "$EVIDENCE/rate-limit.headers" \
      | tee "$EVIDENCE/rate-limit-summary.txt"
    jq -e '.error.code == "RATE_LIMITED"' "$EVIDENCE/rate-limit-body.json" >/dev/null
    break
  fi
done
# Required: 59 successes then 429 on the 60th GET (RateLimit-Limit 60,
# RateLimit-Remaining 0, Retry-After 60). The separate reader credential
# must still return 200:
tls_curl -o /dev/null -w '%{http_code}\n' -H "authorization: Bearer $READER" \
  "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | tee "$EVIDENCE/rate-limit-separate.txt"   # 200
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
systemctl is-active aboiteau.service | tee "$EVIDENCE/controller-active-restart.txt"
wait_health
curl --noproxy '*' -fsS http://127.0.0.1:8787/health | tee "$EVIDENCE/health-restart.txt"
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"' \
  | tee "$EVIDENCE/turn-restart.json"
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
test "$(awk 'NR==1 {print $1}' "$ROOT/state/serve.lock")" = "$PID2"

# The unit contract sets StartLimitBurst=3 in 60s and earlier enable/fixture
# restarts in this procedure count toward that window. Wait out the window so
# the SIGKILL auto-restart is not refused with "Start request repeated too
# quickly"; wait_health below still bounds the restart itself.
sleep 61
# SIGKILL the main process only after confirming unit/PID identity:
systemctl show --no-pager -p ActiveState -p SubState -p MainPID aboiteau.service
systemctl kill --kill-who=main -s KILL aboiteau.service
for i in $(seq 1 125); do
  PID3=$(systemctl show -p MainPID --value aboiteau.service)
  NR=$(systemctl show -p NRestarts --value aboiteau.service)
  if [ -n "$PID3" ] && [ "$PID3" != 0 ] && [ "$PID3" != "$PID2" ] && [ "$NR" -ge 1 ]; then break; fi
  sleep 0.2
done
systemctl show --no-pager -p ActiveState -p SubState -p MainPID -p NRestarts -p Result \
  aboiteau.service | tee "$EVIDENCE/controller-show-sigkill.txt"
wait_health
curl --noproxy '*' -fsS http://127.0.0.1:8787/health | tee "$EVIDENCE/health-sigkill.txt"
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"' \
  | tee "$EVIDENCE/turn-sigkill.json"
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
test "$(awk 'NR==1 {print $1}' "$ROOT/state/serve.lock")" = "$PID3"   # reclaimed lock names new PID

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

### 11. Upgrade, rollback and negative controls

Stage the next verified bundle version (for example `$STAGE/0.1.1`, same
reviewed source/data version) and follow the same digest/receipt comparison
and staging steps as section 3. Never overwrite a version directory already
present under `$ROOT/releases`; differing contents for the same version are
refused. After each selection, re-render the unit from the selected release,
compare it with the installed unit, and `daemon-reload` only if it changed.

```sh
render_and_sync_unit() {
  sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
    "$APP" service "$ROOT" | jq -r .unit > "$RUN/aboiteau.service.desired"
  if cmp -s "$RUN/aboiteau.service.desired" /etc/systemd/system/aboiteau.service; then
    echo "unit unchanged" | tee -a "$EVIDENCE/unit-sync.txt"
  else
    install -m 0644 -o root -g root "$RUN/aboiteau.service.desired" \
      /etc/systemd/system/aboiteau.service
    sha256sum /etc/systemd/system/aboiteau.service | tee -a "$EVIDENCE/unit.sha256"
    systemctl daemon-reload
    systemctl show --no-pager -p ActiveState -p MainPID aboiteau.service
    echo "unit updated and daemon-reloaded" | tee -a "$EVIDENCE/unit-sync.txt"
  fi
}

NEXT="$STAGE/0.1.1"
NEXT_SIG="$STAGE/0.1.1.manifest.sig.json"
# (Stage and verify NEXT, its detached signature at $NEXT_SIG outside $NEXT, and
# its manifest/binary hashes as in section 3; the same independently obtained
# $STAGE/release-trust.json applies, or a rotated trust file replaces it.)
PREV=$(readlink "$ROOT/current" | sed 's#^releases/##')
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$NEXT/bin/aboiteau" install "$ROOT" "$NEXT" "$NEXT_SIG" \
  "$STAGE/release-trust.json" | tee "$EVIDENCE/upgrade.json"
# Expected: ok true, changed true, version 0.1.1
readlink "$ROOT/current"; readlink "$ROOT/previous"
# Expected: releases/0.1.1 and releases/$PREV
render_and_sync_unit

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" inspect "$ROOT" | tee "$EVIDENCE/inspect-upgrade.json"
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" check "$ROOT" | tee "$EVIDENCE/check-upgrade.json"
# Expected: health 200, syntheticLimit 429, recovered true; state not migrated.
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]

systemctl start aboiteau.service
systemctl is-active aboiteau.service | tee "$EVIDENCE/controller-active-upgrade.txt"
wait_health
curl --noproxy '*' -fsS http://127.0.0.1:8787/health | tee "$EVIDENCE/health-upgrade.txt"
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"' \
  | tee "$EVIDENCE/turn-upgrade.json"
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]

# Rollback:
systemctl stop aboiteau.service
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" rollback "$ROOT" | tee "$EVIDENCE/rollback.json"   # {"ok":true}
readlink "$ROOT/current"; readlink "$ROOT/previous"
# Expected: current releases/$PREV, previous releases/0.1.1
render_and_sync_unit
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" inspect "$ROOT" | tee "$EVIDENCE/inspect-rollback.json"
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" check "$ROOT" | tee "$EVIDENCE/check-rollback.json"
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
systemctl start aboiteau.service
systemctl is-active aboiteau.service | tee "$EVIDENCE/controller-active-rollback.txt"
wait_health
curl --noproxy '*' -fsS http://127.0.0.1:8787/health | tee "$EVIDENCE/health-rollback.txt"
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"' \
  | tee "$EVIDENCE/turn-rollback.json"
[ "$(stat -c '%i' "$ROOT/state/workspace-tools.sqlite")" = "$INO" ]
```

#### Negative controls (use a separate temporary root)

Run these against a separate owner-only `$NEG` root so failed assertions cannot
damage the main acceptance root. All must refuse before pointer switch; the
synthetic interrupted lock must survive the refusal and be removed only
after recording that fact (never remove a real interrupted lock automatically).

```sh
NEG=/opt/aboiteau-neg
as_ab() {
  sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" "$@"
}
install -d -m 0700 -o aboiteau -g aboiteau "$NEG"
as_ab "$BUNDLE/bin/aboiteau" install "$NEG" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" >/dev/null
test "$(readlink "$NEG/current")" = "releases/0.1.0"
NEG_INO=$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")

stage_negative() {
  local name="$1" dest="$STAGE/negative-$name"
  install -d -m 0755 -o root -g root "$dest"
  cp -a "$BUNDLE/." "$dest/"
  chown -R root:root "$dest"
  find "$dest" -type d -exec chmod 0755 {} +
  find "$dest" -type f ! -path "$dest/bin/aboiteau" -exec chmod 0644 {} +
  chmod 0755 "$dest/bin/aboiteau"
  printf '%s\n' "$dest"
}

# 1. Incompatible data version: the valid signed bundle must pass attestation
#    and be refused by its data range before any pointer/state change.
install -d -m 0700 -o aboiteau -g aboiteau "$NEG_INCOMPAT"
as_ab "$BUNDLE/bin/aboiteau" install "$NEG_INCOMPAT" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" >/dev/null
INC_INO=$(stat -c '%i' "$NEG_INCOMPAT/state/workspace-tools.sqlite")
as_ab sh -c 'printf "2\n" > "$1"' sh "$NEG_INCOMPAT/state/data-version"
if as_ab "$BUNDLE/bin/aboiteau" install "$NEG_INCOMPAT" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
  > "$EVIDENCE/negative-incompatible.json" 2>&1; then
  echo "FAIL: incompatible data version was accepted"; exit 1
fi
grep -F 'Incompatible data version' "$EVIDENCE/negative-incompatible.json"
test "$(readlink "$NEG_INCOMPAT/current")" = "releases/0.1.0"
test "$(cat "$NEG_INCOMPAT/state/data-version")" = "2"
test "$(stat -c '%i' "$NEG_INCOMPAT/state/workspace-tools.sqlite")" = "$INC_INO"

# 2. Corrupted bundle: changed bytes fail manifest verification before activation.
CORRUPT=$(stage_negative corrupt)
printf '\n' >> "$CORRUPT/components.json"
if as_ab "$CORRUPT/bin/aboiteau" install "$NEG" "$CORRUPT" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
  > "$EVIDENCE/negative-corrupt.json" 2>&1; then
  echo "FAIL: corrupted bundle was accepted"; exit 1
fi
grep -F 'size or SHA-256 mismatch' "$EVIDENCE/negative-corrupt.json"
test "$(readlink "$NEG/current")" = "releases/0.1.0"
test "$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")" = "$NEG_INO"

# 3. Same-version changed contents: append whitespace/newline to manifest.json
#    only, so strict manifest/document validation still passes and the raw-byte
#    detached signature subject digest check is reached and refuses before
#    activation. Exercising the release version/content comparison itself needs
#    a builder-signed alternate bundle; local release tests cover that path, so
#    record this host refusal honestly and leave CH-20 limited to local
#    release-test coverage.
SAME=$(stage_negative same-version)
printf '\n' >> "$SAME/manifest.json"
chown root:root "$SAME/manifest.json"; chmod 0644 "$SAME/manifest.json"
if as_ab "$SAME/bin/aboiteau" install "$NEG" "$SAME" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
  > "$EVIDENCE/negative-same-version.json" 2>&1; then
  echo "FAIL: changed same-version contents were accepted"; exit 1
fi
grep -F 'Release attestation refused: subject digest mismatch' "$EVIDENCE/negative-same-version.json"
test "$(readlink "$NEG/current")" = "releases/0.1.0"
test "$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")" = "$NEG_INO"

# 4. Live or interrupted release lock: refuse before pointer switch and
#    preserve the lock. Remove only this known synthetic test lock after
#    recording that it survived; never auto-delete a real lock.
install -d -m 0700 -o aboiteau -g aboiteau "$NEG/.release-lock"
if as_ab "$BUNDLE/bin/aboiteau" install "$NEG" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/release-trust.json" \
  > "$EVIDENCE/negative-lock.json" 2>&1; then
  echo "FAIL: install ran with an existing release lock"; exit 1
fi
grep -F 'Release writer active or interrupted' "$EVIDENCE/negative-lock.json"
test -d "$NEG/.release-lock"
test "$(readlink "$NEG/current")" = "releases/0.1.0"
test "$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")" = "$NEG_INO"
# Rollback shares the same writer lock and must also refuse without touching it.
if as_ab "$BUNDLE/bin/aboiteau" rollback "$NEG" \
  > "$EVIDENCE/negative-lock-rollback.json" 2>&1; then
  echo "FAIL: rollback ran with an existing release lock"; exit 1
fi
grep -F 'Release writer active or interrupted' "$EVIDENCE/negative-lock-rollback.json"
test -d "$NEG/.release-lock"
echo "release lock preserved as required" | tee "$EVIDENCE/negative-lock-preserved.txt"
rmdir "$NEG/.release-lock"

# 5. Unsigned/missing sidecar: refuse before activation and preserve state.
if as_ab "$BUNDLE/bin/aboiteau" install "$NEG" "$BUNDLE" \
  "$STAGE/unsigned.sig.json" "$STAGE/release-trust.json" \
  > "$EVIDENCE/negative-unsigned.json" 2>&1; then
  echo "FAIL: unsigned bundle was accepted"; exit 1
fi
grep -F 'Invalid release sidecar' "$EVIDENCE/negative-unsigned.json"
test "$(readlink "$NEG/current")" = "releases/0.1.0"
test "$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")" = "$NEG_INO"

# 6. Tampered signature subject digest: refuse before activation.
jq --arg digest "$(printf 'b%.0s' {1..64})" '.subjectDigest = $digest' \
  "$STAGE/manifest.sig.json" > "$STAGE/tampered.sig.json"
chown root:root "$STAGE/tampered.sig.json"; chmod 0644 "$STAGE/tampered.sig.json"
if as_ab "$BUNDLE/bin/aboiteau" install "$NEG" "$BUNDLE" \
  "$STAGE/tampered.sig.json" "$STAGE/release-trust.json" \
  > "$EVIDENCE/negative-tampered-signature.json" 2>&1; then
  echo "FAIL: tampered signature was accepted"; exit 1
fi
grep -F 'Release attestation refused: subject digest mismatch' "$EVIDENCE/negative-tampered-signature.json"
test "$(readlink "$NEG/current")" = "releases/0.1.0"
test "$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")" = "$NEG_INO"

# 7. Wrong-key trust anchor: a valid trust file for another ES256 key must not
#    authenticate this signature. The temporary private key stays in a
#    root-only directory and is removed; only the public trust file remains.
wrongdir=$(mktemp -d)
openssl ecparam -name prime256v1 -genkey -noout -out "$wrongdir/key.pem"
openssl pkey -in "$wrongdir/key.pem" -pubout -out "$wrongdir/pub.pem"
wrong_key_id=$(openssl pkey -pubin -in "$wrongdir/pub.pem" -outform DER | sha256sum | cut -d' ' -f1)
jq -n --arg keyId "$wrong_key_id" --rawfile publicKey "$wrongdir/pub.pem" \
  '{schemaVersion: 1, keys: [{keyId: $keyId, algorithm: "ES256",
    publicKey: $publicKey, status: "active",
    notBefore: "2020-01-01T00:00:00.000Z", notAfter: "2099-01-01T00:00:00.000Z"}]}' \
  > "$STAGE/wrong-trust.json"
chown root:root "$STAGE/wrong-trust.json"; chmod 0644 "$STAGE/wrong-trust.json"
rm -rf "$wrongdir"
if as_ab "$BUNDLE/bin/aboiteau" install "$NEG" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/wrong-trust.json" \
  > "$EVIDENCE/negative-wrong-key.json" 2>&1; then
  echo "FAIL: wrong-key trust was accepted"; exit 1
fi
grep -F 'Release attestation refused: unknown trust key' "$EVIDENCE/negative-wrong-key.json"
test "$(readlink "$NEG/current")" = "releases/0.1.0"
test "$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")" = "$NEG_INO"

# 8. Expired trust anchor: the same key with a past validity window must be
#    refused before activation.
jq '.keys |= map(.notBefore = "2020-01-01T00:00:00.000Z" | .notAfter = "2020-01-02T00:00:00.000Z")' \
  "$STAGE/release-trust.json" > "$STAGE/expired-trust.json"
chown root:root "$STAGE/expired-trust.json"; chmod 0644 "$STAGE/expired-trust.json"
if as_ab "$BUNDLE/bin/aboiteau" install "$NEG" "$BUNDLE" \
  "$STAGE/manifest.sig.json" "$STAGE/expired-trust.json" \
  > "$EVIDENCE/negative-expired-trust.json" 2>&1; then
  echo "FAIL: expired trust was accepted"; exit 1
fi
grep -F 'Release attestation refused: trust key expired' "$EVIDENCE/negative-expired-trust.json"
test "$(readlink "$NEG/current")" = "releases/0.1.0"
test "$(stat -c '%i' "$NEG/state/workspace-tools.sqlite")" = "$NEG_INO"
test ! -e "$NEG/.release-lock"
```

Data version remains 1 here; schema migration is not proven. Record every
negative control result in the checklist (Pass/Fail/Not run); do not mark a
negative-control row pass from static tests alone.

### 12. Backup, restore and unresolved-hold handling

Backups must be taken with writers stopped. A live SQLite copy without
quiescence is not accepted. Keep backups root-only; do not put keys, tokens or
database contents into evidence.

```sh
systemctl stop aboiteau.service
systemctl stop aboiteau-caddy.service
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive
test "$(systemctl show -p ActiveState --value aboiteau-caddy.service)" = inactive
test "$(systemctl show -p MainPID --value aboiteau.service)" = 0
test "$(systemctl show -p MainPID --value aboiteau-caddy.service)" = 0
systemctl show --no-pager -p ActiveState -p SubState -p MainPID aboiteau-caddy.service \
  | tee "$EVIDENCE/caddy-show-stop.txt"
journalctl -u aboiteau-caddy.service --no-pager -o cat | tee "$EVIDENCE/caddy-journal-stop.txt"
journalctl -u aboiteau-caddy.service _COMM=caddy --no-pager -o cat \
  | tee "$EVIDENCE/caddy-journal-stop-process.txt"
jq -r '.msg // empty' "$EVIDENCE/caddy-journal-stop-process.txt" | sort -u \
  | tee "$EVIDENCE/caddy-journal-stop-messages.txt"
# Post-stop Caddy journal classification: the snapshot must contain only the
# three startup messages plus allowlisted info shutdown messages matching
# tls-checks.ts: "shutting down apps, then terminating"; "servers shutting down;
# grace period initiated"; "servers shutting down with eternal grace period";
# "exiting; bypassing further shutdown reloads"; "shutting down admin server".
# Any other message, access-log record or non-info line fails CH-12.
ss -lntup | grep -E '[:.](8787|8443|2019)[[:space:]]' && { echo "FAIL: listener remains"; exit 1; } || true

# BACKUP is a separate root-only 0700 directory outside EVIDENCE; it contains
# raw state (synthetic fixture tokens in fixture-binding.json and SQLite
# content) and must never be placed in or copied verbatim into EVIDENCE.
case "$BACKUP" in "$EVIDENCE"|"$EVIDENCE"/*) echo "FAIL: BACKUP inside EVIDENCE"; exit 1 ;; esac
install -d -m 0700 -o root -g root "$BACKUP"
tar --numeric-owner --xattrs --acls -cpf "$BACKUP/state.tar" -C "$ROOT" state
sha256sum "$BACKUP/state.tar" > "$BACKUP/state.tar.sha256"
cp "$BACKUP/state.tar.sha256" "$EVIDENCE/state-archive-sha256.txt"
tar -tvf "$BACKUP/state.tar" > "$BACKUP/state.list"
cp "$BACKUP/state.list" "$EVIDENCE/state-archive-list.txt"   # names/modes/sizes only
stat -c '%i %s %a %U %G %n' "$ROOT/state"/* | tee "$EVIDENCE/state-before-backup.txt"
printf 'recorded-inode=%s\n' "$INO" > "$BACKUP/state-inode.txt"
cp "$BACKUP/state-inode.txt" "$EVIDENCE/state-inode.txt"
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "file:$ROOT/state/workspace-tools.sqlite?mode=ro" 'PRAGMA quick_check;' \
    | tee "$EVIDENCE/sqlite-quick-check.txt"
else
  echo "sqlite3 absent: quick_check not run" | tee "$EVIDENCE/sqlite-quick-check.txt"
fi
# Config hashes only: unit, drop-in, Caddyfile, TLS public certificate/CA
# fingerprint (never print private key or tokens).
sha256sum /etc/systemd/system/aboiteau.service /etc/systemd/system/aboiteau-caddy.service \
  /etc/aboiteau/Caddyfile "$TLS_DIR/localhost.crt" "$CA" > "$BACKUP/config.sha256"
cp "$BACKUP/config.sha256" "$EVIDENCE/config-hashes.txt"
```

`$BACKUP` retention and cleanup: it is root-only 0700 and outside
`$EVIDENCE`, git and shared storage. Keep it only for the approved restore
drill/retention window; after the restore is verified and before handoff or
teardown, either remove it or archive it only to approved encrypted offline
custody and record the action. Never archive `$BACKUP` with evidence; only its
hash/inventory/inode metadata above may enter `$EVIDENCE`.

Same-host restore drill (this tests the procedure and state integrity; it does
not prove independent custody or host-loss recovery):

```sh
# Keep the pre-restore state owner-only until the drill is verified.
mv "$ROOT/state" "$ROOT/state.before-restore"
tar --numeric-owner --xattrs --acls -xpf "$BACKUP/state.tar" -C "$ROOT"
chown -R aboiteau:aboiteau "$ROOT/state"
find -P "$ROOT/state" -printf '%y %u %g %m %p\n' > "$EVIDENCE/state-tree-restored.txt"
stat -c '%i %s %a %U %G %n' "$ROOT/state/workspace-tools.sqlite" \
  | tee "$EVIDENCE/inode-restored.txt"
# Verify restored state: owner-only, no symlinks, data-version present.

sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" inspect "$ROOT" | tee "$EVIDENCE/inspect-restore.json"
# Expected: ok true, database private, compatible data version.
# Earlier lifecycle starts (SIGKILL auto-restart, upgrade, rollback) share the
# StartLimitBurst=3/60s window; wait it out before the restore start.
sleep 61
systemctl start aboiteau.service aboiteau-caddy.service
systemctl is-active aboiteau.service aboiteau-caddy.service
wait_health
for i in $(seq 1 100); do
  if tls_curl --max-time 1 "$BASE/health" 2>/dev/null | grep -qx ok; then break; fi
  sleep 0.2
done
curl --noproxy '*' -fsS http://127.0.0.1:8787/health | tee "$EVIDENCE/health-restore.txt"
tls_curl -H "authorization: Bearer $READER" "$BASE/api/conversations/$ENC/turns/$TURN_ENC" \
  | jq -e --arg id "$TURN" '.turn.id == $id and .turn.state == "running"' \
  | tee "$EVIDENCE/turn-restore.json"
# The restored file has a new inode (expected for a file restore); the exact
# turn ID and running state must survive with no new prompt or dispatch.

systemctl stop aboiteau.service
test "$(systemctl show -p ActiveState --value aboiteau.service)" = inactive
sudo -u aboiteau -- env -i PATH=/usr/bin:/bin HOME="$RUN" TMPDIR="$RUN" \
  "$APP" check "$ROOT" | tee "$EVIDENCE/check-restore.json"
rm -rf "$ROOT/state.before-restore"
test ! -e "$ROOT/state.before-restore"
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
synthetic running turn only. **Unresolved-hold backup/restore — Not run
(blocked until a hold-bearing standalone release exists).** Do not mark it
pass from a synthetic turn; record it as Not run and keep hold-bearing
restoration/cutover gated until a later release exposes verifiable hold
records and a host run passes that row.

A fresh-host restore uses the same rule with a new empty root: install the
matching verified bundle, restore the quiescent state under owner-only
permissions, run `inspect`/`check`, then start and verify retained records.
Same-host copies do not prove independent custody or host-loss recovery.

### 13. Qualification overlay removal and deletion/teardown

First remove the rehearsal-only overlay and verify the clean baseline, then
tear down only if the host is disposable or the operator has recorded the
retention decision for evidence/backups.

```sh
# Remove the synthetic drop-in first and restart into the baseline (no
# ABOITEAU_FIXTURE_BINDING), then confirm the synthetic conversation is no
# longer served while the synthetic tokens are still available for the probe.
rm -f /etc/systemd/system/aboiteau.service.d/10-fixture.conf
rmdir /etc/systemd/system/aboiteau.service.d 2>/dev/null || true
systemctl daemon-reload
systemctl restart aboiteau.service
systemctl is-active aboiteau.service
wait_health
systemctl show --no-pager -p DropInPaths -p Environment aboiteau.service | tee "$EVIDENCE/overlay-removed.txt"
# Expected: no drop-in and no ABOITEAU_FIXTURE_BINDING in Environment.
NO_BINDING_CODE=$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' \
  -H "authorization: Bearer $READER" \
  "http://127.0.0.1:8787/api/conversations/tenant%3Arehearsal%3Aagent%3Adefault%3Aportable%3Asession/events")
[ "$NO_BINDING_CODE" != 200 ] || { echo "FAIL: synthetic binding still served"; exit 1; }
printf 'no_binding_code=%s\n' "$NO_BINDING_CODE" | tee "$EVIDENCE/overlay-probe.txt"
rm -f "$ROOT/state/fixture-binding.json"

# Redaction scan: use grep -a (no -I) so binary files cannot hide tokens or
# key material, and reject any SQLite/archive/backup/private-key artifact in
# EVIDENCE. Called before teardown and again after teardown writes its files;
# synthetic tokens remain only in the operator shell until the final scan.
redaction_check() {
  fail=0
  for secret in "${DEV:-}" "${READER:-}"; do
    if [ -n "$secret" ] && grep -RalF -- "$secret" "$EVIDENCE" >/dev/null 2>&1; then
      echo "REDACTION FAIL: token value found in EVIDENCE"
      grep -RalF -- "$secret" "$EVIDENCE" || true
      fail=1
    fi
  done
  if grep -RalE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|"(developerToken|readerToken)"[[:space:]]*:' \
    "$EVIDENCE" >/dev/null 2>&1; then
    echo "REDACTION FAIL: key/token field found in EVIDENCE"
    grep -RalE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|"(developerToken|readerToken)"[[:space:]]*:' \
      "$EVIDENCE" || true
    fail=1
  fi
  if find "$EVIDENCE" -type f \( -name '*.sqlite' -o -name '*.sqlite-*' \
      -o -name '*.db' -o -name '*.db-*' -o -name '*.tar' -o -name '*.tar.*' \
      -o -name '*.tgz' -o -name '*.gz' -o -name '*.bz2' -o -name '*.xz' \
      -o -name '*.zst' -o -name '*.zip' -o -name '*.7z' -o -name '*.backup' \
      -o -name '*.journal' -o -name '*.bin' -o -name '*.elf' -o -name '*.so' \
      -o -name '*.key' -o -name '*.pem' -o -name 'fixture-binding.json' \
      -o -name 'state.tar*' -o -name 'backup*' \) -print -quit | grep -q .; then
    echo "REDACTION FAIL: SQLite/archive/binary/backup artifact found in EVIDENCE"
    find "$EVIDENCE" -type f \( -name '*.sqlite' -o -name '*.sqlite-*' \
      -o -name '*.db' -o -name '*.db-*' -o -name '*.tar' -o -name '*.tar.*' \
      -o -name '*.tgz' -o -name '*.gz' -o -name '*.bz2' -o -name '*.xz' \
      -o -name '*.zst' -o -name '*.zip' -o -name '*.7z' -o -name '*.backup' \
      -o -name '*.journal' -o -name '*.bin' -o -name '*.elf' -o -name '*.so' \
      -o -name '*.key' -o -name '*.pem' -o -name 'fixture-binding.json' \
      -o -name 'state.tar*' -o -name 'backup*' \) -print || true
    fail=1
  fi
  if [ -e "$EVIDENCE/backup" ] || [ -L "$EVIDENCE/backup" ] ||
     find "$EVIDENCE" -type d -name 'backup*' -print -quit | grep -q .; then
    echo "REDACTION FAIL: backup directory found inside EVIDENCE"; fail=1
  fi
  return "$fail"
}
redaction_check || { echo "REDACTION FAIL: pre-teardown scan"; exit 1; }
echo "pre-teardown redaction check passed" | tee "$EVIDENCE/redaction-check-pre.txt"
```

A clean baseline must have no drop-in and no fixture-binding file; a synthetic
conversation is no longer served, and the persisted state remains on disk.

Full teardown template (only after the pre-teardown redaction scan passed,
deletion/retention is approved and backups are handled; the final redaction
scan reruns after teardown before evidence is archived; fail closed if any
precondition is false):

```sh
systemctl disable --now aboiteau-caddy.service aboiteau.service
# Confirm both units are inactive with MainPID 0 before deleting anything:
for unit in aboiteau.service aboiteau-caddy.service; do
  systemctl show --no-pager -p ActiveState -p SubState -p MainPID "$unit"
  test "$(systemctl show -p ActiveState --value "$unit")" = inactive
  test "$(systemctl show -p MainPID --value "$unit")" = 0
done
# If either check fails, STOP and investigate before removing anything.

# Confirm enable links are gone before deleting unit files:
for link in /etc/systemd/system/multi-user.target.wants/aboiteau.service \
            /etc/systemd/system/multi-user.target.wants/aboiteau-caddy.service; do
  if [ -e "$link" ] || [ -L "$link" ]; then
    echo "FAIL: enable link remains: $link"; exit 1
  fi
done

rm -f /etc/systemd/system/aboiteau.service \
      /etc/systemd/system/aboiteau-caddy.service
rm -rf /etc/systemd/system/aboiteau.service.d
systemctl daemon-reload
systemctl reset-failed aboiteau.service aboiteau-caddy.service 2>/dev/null || true
systemctl show --no-pager -p LoadState --value aboiteau.service
systemctl show --no-pager -p LoadState --value aboiteau-caddy.service
# Expected: not-found for both.

# Guarded removal of Caddy's systemd StateDirectory. Remove it only after both
# units are inactive/MainPID 0, with expected owner/mode and no unexpected files.
if [ -e /var/lib/aboiteau-caddy ] || [ -L /var/lib/aboiteau-caddy ]; then
  test "$(stat -c '%F' /var/lib/aboiteau-caddy)" = directory
  test "$(stat -c '%U:%G %a' /var/lib/aboiteau-caddy)" = "aboiteau-caddy:aboiteau-caddy 700"
  if find -P /var/lib/aboiteau-caddy -mindepth 1 -print -quit | grep -q .; then
    echo "STOP: unexpected files in /var/lib/aboiteau-caddy"; exit 1
  fi
  rm -rf /var/lib/aboiteau-caddy
fi
test ! -e /var/lib/aboiteau-caddy && test ! -L /var/lib/aboiteau-caddy

# If the optional CH-05 staged relative StateDirectory=aboiteau layout was
# used, guard-remove its /var/lib/aboiteau state tree too. The primary
# installer-root layout leaves this path absent.
if [ -e /var/lib/aboiteau ] || [ -L /var/lib/aboiteau ]; then
  test "$(stat -c '%F' /var/lib/aboiteau)" = directory
  test "$(stat -c '%U:%G %a' /var/lib/aboiteau)" = "aboiteau:aboiteau 700"
  if find -P /var/lib/aboiteau \( ! -user aboiteau -o ! -group aboiteau -o -type l \) \
      -print -quit | grep -q .; then
    echo "STOP: unexpected /var/lib/aboiteau entries"; exit 1
  fi
  rm -rf /var/lib/aboiteau
fi
test ! -e /var/lib/aboiteau && test ! -L /var/lib/aboiteau

# Remove only TLS/config artifacts created for this run:
rm -f "$TLS_DIR/localhost.crt" "$TLS_DIR/localhost.key" "$CA" \
      "$UNRELATED_CA" /etc/aboiteau/Caddyfile
rmdir "$TLS_DIR" /etc/aboiteau 2>/dev/null || true
# If the CA was installed into the OS trust store, remove that exact file and
# rerun update-ca-certificates; do not remove unrelated trust anchors.

# Destructive: remove Caddy, install root (including state), both
# negative-control roots (including their state/releases), staging and scratch
# only after approved backups/evidence are retained elsewhere as required.
# BACKUP is separate; retain/archive/remove it per the recorded retention
# decision and never add it to EVIDENCE.
rm -rf "$CADDY_ROOT" "$ROOT" "$NEG" "$NEG_INCOMPAT" "$STAGE" "$RUN"

# Remove only accounts created by this procedure if still unused. On Ubuntu,
# userdel can remove a same-name unused private group automatically; tolerate
# groupdel "does not exist" and rely on the getent checks below.
userdel aboiteau-caddy
groupdel aboiteau-caddy 2>/dev/null || true
userdel aboiteau
groupdel aboiteau 2>/dev/null || true

for name in aboiteau aboiteau-caddy; do
  if getent passwd "$name" >/dev/null; then echo "FAIL: passwd $name remains"; exit 1; fi
  if getent group "$name" >/dev/null; then echo "FAIL: group $name remains"; exit 1; fi
done
if pgrep -af '(/opt/aboiteau/|/opt/aboiteau-caddy/|/opt/aboiteau-neg)' >/dev/null; then
  echo "FAIL: matching process remains"; pgrep -af '(/opt/aboiteau/|/opt/aboiteau-caddy/|/opt/aboiteau-neg)'
  exit 1
fi
ss -lntup | tee "$EVIDENCE/teardown-listeners.txt"
if ss -lntup | grep -E '[:.](8787|8443|2019)[[:space:]]'; then
  echo "FAIL: TCP listener remains"; exit 1
fi
if ss -lnup | grep -E '[:.](8787|8443|2019)[[:space:]]'; then
  echo "FAIL: UDP listener remains"; exit 1
fi
for path in /etc/aboiteau /etc/aboiteau/Caddyfile "$TLS_DIR" /etc/systemd/system/aboiteau.service \
            /etc/systemd/system/aboiteau-caddy.service /etc/systemd/system/aboiteau.service.d \
            /var/lib/aboiteau-caddy /var/lib/aboiteau "$CADDY_ROOT" "$ROOT" "$NEG" "$NEG_INCOMPAT" "$STAGE" "$RUN"; do
  if [ -e "$path" ] || [ -L "$path" ]; then echo "FAIL: remains: $path"; exit 1; fi
done
for link in /etc/systemd/system/multi-user.target.wants/aboiteau.service \
            /etc/systemd/system/multi-user.target.wants/aboiteau-caddy.service; do
  if [ -e "$link" ] || [ -L "$link" ]; then echo "FAIL: enable link remains: $link"; exit 1; fi
done
if find /etc/systemd/system -maxdepth 3 -name '*aboiteau*' -print | tee "$EVIDENCE/teardown-unit-leftovers.txt" |
   grep -q .; then
  echo "FAIL: unit leftover remains"; exit 1
fi

# Teardown wrote new evidence files; rerun the full redaction scan now while
# the synthetic tokens are still available, then unset them.
redaction_check || { echo "REDACTION FAIL: post-teardown scan"; exit 1; }
echo "redaction check passed pre- and post-teardown" | tee "$EVIDENCE/redaction-check.txt"
unset DEV READER
```

Teardown is measured, not assumed: record absence of units (load state
`not-found`, no enable links under `/etc/systemd/system/multi-user.target.wants`),
the drop-in directory, exact certificate/key/config/account/group/root/work
entries, `/var/lib/aboiteau-caddy` and, when CH-05 was used,
`/var/lib/aboiteau`, both negative-control roots `$NEG` and `$NEG_INCOMPAT`
(with no leftover owner-only root/state/releases trees), no matching process
and no TCP/UDP listener on 8787, 8443 or 2019. Never remove pre-existing accounts or artifacts, never
delete while unit state is unconfirmed, and preserve an interrupted
`.release-lock` or partial cleanup for operator review. Keep evidence per the
approved retention policy; handle `$BACKUP` separately; remove synthetic
tokens/keys/private key material from staging and scratch, and verify the
final `$EVIDENCE` redaction scan before archiving.

## Evidence collection

Record a private, root-owned 0700 directory containing commands and outputs
for each checklist row, plus hashes and limitations. Suggested contents:

- `preflight.txt`: date, OS/kernel, architecture, systemd PID 1/version
  `>=249`, cgroup2/BPF evidence, explicit absent/CONFLICT markers for
  Cloudflare tooling/env/config, outbound-network isolation evidence or
  operator attestation, listener baseline, drop-in/enable-link and
  negative-control-root conflict checks and host revision/operator.
- `inputs.sha256`, `bundle.sha256`, `manifest-summary.json`,
  `components.json` digest, `provenance.json`/`sbom.cdx.json`/`RELEASE-NOTES.md`
  digest or validation summary, signed build receipt reference, public trust
  anchor digest, `attestation-inputs.sha256` and `attestation.json` from
  detached signature verification (never a private signing key), Caddy archive
  digest verification or `caddy-release-receipt.json`, extracted binary
  regular/single-link/version checks and separate `caddy-binary.sha256`,
  explicit Caddyfile `cmp` against reviewed `deploy/standalone/Caddyfile`.
- `unit.sha256`, `caddy-unit.sha256`, `fixture-dropin.sha256`, installed
  unit/drop-in comparisons, `systemd-analyze.txt`, `unit-sync.txt`.
- TLS public certificate subject/issuer/serial/dates/SAN/fingerprint, CA
  certificate fingerprint and trust method, file mode/owner listing; never
  the private key or CA key.
- State tree listing with owner/mode, `data-version`, SQLite inode before and
  after each lifecycle step, optional read-only `PRAGMA quick_check;` result.
- Probe outputs for direct/proxied health, trust/refusal with unrelated CA,
  origin/headers, auth, submit/turn retention, rate-limit headers, SSE frame
  elapsed timestamps/heartbeat, Caddy restart, controller restart, SIGKILL,
  stop, upgrade/rollback, negative controls, backup/restore, overlay removal
  and teardown; keep failures and skipped checks visible with their reason.
- Sanitized journal excerpts proving no request paths, query strings, bearer
  tokens, conversation content, access logs or persisted Caddy autosave.
- Redaction check output (`redaction-check-pre.txt` before teardown and
  `redaction-check.txt` after teardown) showing no `$DEV`, `$READER`,
  token-field, private-key marker, SQLite/archive/binary/backup artifact or raw
  `state.tar`/`fixture-binding.json` present in `$EVIDENCE`; `$BACKUP` remains
  outside and separate.
- Limitations: local vs PR CI vs merged vs real host vs live; what was not
  run (including unresolved-hold restoration, data migration, independent
  custody, host-loss, public DNS/cert issuance/rotation, staged relative
  StateDirectory layout if unused, fresh-host restore if unused, reboot if
  skipped, and any optional tool absent).

Never put bearer/fixture tokens, private keys, CA key, `fixture-binding.json`
contents, raw state database rows, conversation content or credentials into
evidence, commit history, registers or public notes. Keep `$BACKUP` raw
archives root-only 0700 outside `$EVIDENCE`; before archiving evidence run
the redaction scan in section 13 and require no hits. On public evidence omit
account identifiers, hostnames and private local paths; refer to artifacts by
digest or synthetic label. A green local/CI check cannot establish live host
behavior, and this document's definition grants no deployment, spending,
publication or gate approval.

## Acceptance checklist

Copy this table to the host evidence. For each row check exactly one of Pass,
Fail or Not run with the command/artifact reference. **Latest result:
2026-12-19 designated Ubuntu 24.04 systemd host rerun (host-run source revision
`e120a412`, based on `7b0faaf`, docs-only over `7b0faaf`; branch later rebased
onto `dcaaa97` including #836 with `src/` and `scripts/standalone-install/`
unchanged) after authorized quarantine and unit-level isolation attestation:
25 Pass including CH-01 Pass under operator-authorized scope variance dated
2026-12-19, CH-05/CH-25 Not run (not chosen), CH-24 blocked Not run; no roadmap
gate changed and #475 gate not moved.** See
[host evidence](evidence/475-ubuntu-systemd-host-2026-12-19.md). The
"Known locally/CI" column describes rehearsal coverage only, not host
evidence. Optional rows (CH-05 if the staged relative layout is not chosen,
CH-25 if fresh-host restore is not performed) must still record their scope
and status; CH-24 must remain `Not run (blocked until a hold-bearing
standalone release exists)` and can never be marked pass from this offline
fixture. Earlier status: 2026-12-18 on base `e9ea464` every row was Not run;
the first 2026-12-19 attempt on base `1c57704` failed CH-01/CH-23 until
quarantine/attestation and the restored-inode procedure fix were applied.

| ID | Check and expected | Known locally/CI (not host) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CH-01 | Fresh non-Cloudflare Debian/Ubuntu-compatible host preflight: systemd PID 1 >=249, cgroup2/BPF evidence, explicit absent/CONFLICT markers for cloudflared/Wrangler/Cloudflare env names and config, outbound network blocked/isolated or operator attestation, ports 8787/8443/2019 free, no conflicting accounts/units/drop-in dir/enable links/paths including both negative-control roots `$NEG` and `$NEG_INCOMPAT`. Recorded Pass under operator-authorized scope variance dated 2026-12-19 (not a claim that standard fresh/dedicated isolated host prerequisites were met; see evidence). | Prerequisites documented; clean-host OS not tested | [x] | [ ] | [ ] | **Pass under operator-authorized scope variance dated 2026-12-19**: `preflight.txt` clean after reversible quarantine of the 10 Cloudflare artifacts to `/var/tmp/aboiteau-cloudflare-quarantine-2026-12-19/` (post-quarantine find/command/env clean). Variance covers reused non-air-gapped Ubuntu user workstation with pre-existing unrelated services/data and running tunnel processes untouched, deeper paths outside maxdepth-4 not scanned, 10 hits quarantined reversibly outside scanned roots, visible default LAN route, no host-level air-gap/firewall claim, observed unit-level systemd BPF isolation; owner authorization via user instruction dated 2026-12-19; gate review remains separate and #475 gate is not moved. |
| CH-02 | Dedicated non-login `aboiteau:aboiteau` and separate `aboiteau-caddy:aboiteau-caddy` accounts; unprivileged UID/GID; root/state/release trees owned by `aboiteau` 0700; files 0600/0700; no root service; no symlinks in state | Account/unit static and UI-free unit tests | [x] | [ ] | [ ] | account/stat/find outputs |
| CH-03 | Staged bundle root-owned read-only exact modes (dirs 0755/files 0644/bin 0755, no links); hashes match independently authenticated receipt; manifest self-verification and strict `provenance.json`/`sbom.cdx.json`/`RELEASE-NOTES.md` validation pass; detached `manifest.sig.json` verifies against an independent out-of-band trust anchor; five-argument attested first/repeat `install` is used; tampered manifest/signature, unsigned/missing sidecar, wrong-key and expired trust are refused before activation; first `install` changed true, repeat changed false; `inspect` ok private offline; `state/data-version`=1 and SQLite present | New local fixture tests cover documented bundles, five-argument attested CLI install/refusal, symlink/alias/hardlink containment, signature/trust refusal, provenance/SBOM consistency and key hygiene; no production signing key, key custody, published trust anchor, Linux build run or real host run — real signed production release remains Not run; Ubuntu CI step wired only for unsigned fixture rehearsal | [x] | [ ] | [ ] | `bundle.sha256`, `manifest-summary.json`, `attestation-inputs.sha256`, `attestation.json`, `manifest.sig.json`, public `release-trust.json`, `install-*.json`, `inspect-initial.json`, `negative-unsigned.json`, `negative-tampered-signature.json`, `negative-wrong-key.json`, `negative-expired-trust.json` |
| CH-04 | Rendered installer unit contains `User/Group=aboiteau`, `ExecStart=<root>/current/bin/aboiteau`, `WorkingDirectory=<root>/state`, `Environment=STATE_DIRECTORY=<root>/state`, `ReadWritePaths=<root>/state`; hardening/loopback limits; no root/StateDirectory/EnvironmentFile/credentials; installed 0644 root with matching hash | Unit rendering/static tests; supervised lifecycle; temporary-account activation rehearsal CI-wired | [x] | [ ] | [ ] | `rendered.service`, `unit.sha256`, installed unit `cmp` |
| CH-05 | Staged relative StateDirectory variant (only if chosen; otherwise record Not run/not applicable): checked-in template retains `StateDirectory=aboiteau`, `StateDirectoryMode=0700`, `WorkingDirectory=/var/lib/aboiteau` with no `Environment`/`ReadWritePaths`; not mixed with installer-root state | Static tests only; no packaged path initializes `/var/lib/aboiteau` | [ ] | [ ] | [x] | template hash/layout choice note |
| CH-06 | Controller enable/start/check: `enable --now` reports enabled/active, bounded health retry returns 200 `ok`, `check` reports health 200/syntheticLimit 429/expected recovered/maintenance, process `aboiteau:aboiteau` with umask 0077, `serve.lock` 0600 naming live PID, listener only 127.0.0.1:8787 TCP (no UDP/root service), runtime BPF-backed IPAddress/SocketBind properties accepted, direct foreign Host/Origin/address claims 403, logs sanitized | Direct loopback/supervised lifecycle tests; temporary-account activation rehearsal | [x] | [ ] | [ ] | `enabled.txt`, `active.txt`, `check-*.json`, `process.txt`, `runtime-bpf.txt`, `health-direct-status.txt`, `direct-refusals.txt`, listeners, lock, journal |
| CH-07 | Synthetic fixture overlay: drop-in 0644 root:root and `fixture-binding.json` 0600 `aboiteau:aboiteau` in owner-only state; daemon-reload/restart shows environment/drop-in; no real credentials; explicit opt-in enforced | Fixture validation/loopback tests; activation/TLS rehearsal | [x] | [ ] | [ ] | `fixture-dropin.conf`, `fixture-dropin.sha256`, `fixture-loaded.txt`, `fixture-modes.txt` |
| CH-08 | Direct fixture auth/refusal probes: missing and wrong bearer SSE return 401 JSON without event-stream; reader POST returns 403; unknown conversation returns 404; synthetic binding requires explicit opt-in and owner-only files | Fixture validation/loopback tests; activation/TLS rehearsal | [x] | [ ] | [ ] | `direct-unauth.headers`, `direct-unauth.json`, `direct-wrong-bearer.headers/json`, `direct-reader-post.txt`, `direct-unknown.txt` |
| CH-09 | Pinned Caddy provisioning: archive SHA-256 and SHA-512 verified against `caddy-release.ts` pins before extraction with digest output captured (or `caddy-release.ts` receipt recorded); extracted `caddy` is regular, single-link, non-empty and exact `v2.8.4` first token; separate binary SHA-256 recorded; staged/installed Caddyfile `cmp` equal to reviewed commit's `deploy/standalone/Caddyfile`; certificate SAN DNS:localhost/modes/chain captured; Caddy unit installed 0644 root:root; separate Caddy account; enable/start succeeds with bounded TLS readiness | Caddy release pin/adaptation/TLS rehearsal scripts; CI-wired, latest hosted run not observed | [x] | [ ] | [ ] | bundle Caddy archive/binary hashes, `caddy-release-receipt.json` or `caddy-archive-digests.txt`, `caddy-binary.sha256`, `caddyfile.sha256`, `tls-cert-*.txt`, `tls-modes.txt`, `caddy-unit.sha256`, `caddy-show.txt`, `caddy-journal-start.txt` |
| CH-10 | Caddy TLS trust/refusal/admin/UDP/log checks: offline-CA health succeeds over HTTP/1.1 and HTTP/2; unrelated `--cacert` client is rejected; plain HTTP on 8443 returns 400 with no redirect/Location; exact and absent Origin return 200, foreign Origins and `Forwarded`/`X-Forwarded-For`/`X-Real-IP`/`CF-Connecting-IP` return empty 403; unauthenticated SSE returns 401 JSON; admin port 2019 closed; `ss` shows no UDP/QUIC 8443; no autosave/log files; Caddy outputs are startup-only discard plus allowlisted shutdown lines with no paths/tokens/access log | Caddyfile/static tests, TLS rehearsal probes; no explicit CI UDP listener probe | [x] | [ ] | [ ] | `tls-health.txt`, `tls-health-body.txt`, `tls-http2.txt`, `tls-http11.txt`, `untrusted.err`, `plain.headers`, `plain-status.txt`, `tls-origins.txt`, `tls-claims.txt`, `tls-unauth.*`, `tls-admin-closed.txt`, `listeners-tls.txt`, `listeners-tls-udp.txt`, `caddy-home.txt`, Caddy journals, `caddy-journal-start-process.txt`, `caddy-journal-restart-process.txt`, `caddy-journal-stop-process.txt` |
| CH-11 | TLS accepted work, rate limit, SSE heartbeat and disconnect retention: authenticated submit is 200 running and retained; SSE through Caddy produces `: connected` and `: heartbeat` with the client loop's leading elapsed-ms prefix between 10000 and 20000 (server emits `: heartbeat` only; 15 s cadence, survives idle timeout); disconnect retains the running turn; after submit 59 GETs succeed and 60th GET returns 429 `RATE_LIMITED` with `RateLimit-Limit: 60`, `RateLimit-Remaining: 0`, `Retry-After: 60`; separate credential still 200 | TLS rehearsal probes plus local idle-timeout fix tests | [x] | [ ] | [ ] | `submit.json`, `turn-retained.json`, `sse-timing.txt`, `turn-after-disconnect.json`, `rate-limit-sequence.txt`, `rate-limit.headers`, `rate-limit-summary.txt`, `rate-limit-body.json`, `rate-limit-separate.txt` |
| CH-12 | Caddy restart/stop behavior and journal classification: restart produces a new MainPID (`CADDY_PID2 != CADDY_PID1`), bounded TLS health succeeds, admin 2019 remains closed and no UDP 8443 listener; both units stop with Caddy MainPID 0/inactive and 8443/2019 closed; startup sequence matches the three startup messages and only allowlisted info shutdown messages (matching `scripts/standalone-install/tls-checks.ts`: shutting down apps then terminating; servers shutting down grace period initiated/eternal; exiting bypassing further shutdown reloads; shutting down admin server) appear after restart/stop, with no access-log or unexpected lines | Temporary-account TLS rehearsal only | [x] | [ ] | [ ] | `caddy-show-restart.txt`, `caddy-active-restart.txt`, `caddy-journal-start.txt`, `caddy-journal-start-process.txt`, `caddy-journal-restart.txt`, `caddy-journal-restart-process.txt`, `caddy-show-stop.txt`, `caddy-journal-stop.txt`, `caddy-journal-stop-process.txt`, `caddy-journal-stop-messages.txt`, `caddy-restart-listeners.txt` |
| CH-13 | `systemctl restart aboiteau.service` produces new MainPID, bounded health returns ok, retained turn and SQLite inode are unchanged and `serve.lock` names the new PID | Supervised/activation rehearsal | [x] | [ ] | [ ] | `inode-initial.txt`, `controller-active-restart.txt`, `health-restart.txt`, `turn-restart.json`, show output, lock |
| CH-14 | Root-signalled SIGKILL of confirmed active MainPID triggers `Restart=on-failure` new MainPID within about 25 seconds, `NRestarts>=1`, bounded health/turn/inode retained and stale lock reclaimed | Activation rehearsal in CI-wired step | [x] | [ ] | [ ] | `controller-show-sigkill.txt`, `health-sigkill.txt`, `turn-sigkill.json`, inode, lock |
| CH-15 | `systemctl stop aboiteau.service` exits gracefully: inactive/dead, MainPID 0, ExecMainStatus 0, Result success; 8787 closed; `serve.lock` removed; state privacy/inode unchanged | Supervised/activation rehearsal | [x] | [ ] | [ ] | `stop-show.txt`, listener/lock/state checks |
| CH-16 | Upgrade while stopped to next verified compatible version: changed true, current/previous links correct, inspect/check recovered true, re-render unit compared and daemon-reload only if changed, start with bounded health, retained turn and SQLite inode unchanged | Release tests; loopback upgrade rehearsal | [x] | [ ] | [ ] | `upgrade.json`, links, `unit-sync.txt`, `check-upgrade.json`, `inspect-upgrade.json`, `controller-active-upgrade.txt`, `health-upgrade.txt`, `turn-upgrade.json`, inode |
| CH-17 | Rollback while stopped: ok true, links swap, re-render unit compared and daemon-reload only if changed, inspect/check pass, start with bounded health, retained turn and SQLite inode unchanged | Release/rollback tests; loopback rollback rehearsal | [x] | [ ] | [ ] | `rollback.json`, links, `unit-sync.txt`, `check-rollback.json`, `inspect-rollback.json`, `controller-active-rollback.txt`, `health-rollback.txt`, `turn-rollback.json`, inode |
| CH-18 | Negative control (incompatible data version): a valid signed bundle installed against a separate state marker `data-version`=2 is refused with `Incompatible data version` before pointer switch; current, marker and SQLite inode remain unchanged | Release tests cover incompatible refusal locally; attested CLI refusal covered locally | [x] | [ ] | [ ] | `negative-incompatible.json` |
| CH-19 | Negative control (corrupted bundle): changed bytes fail manifest `size or SHA-256 mismatch` before activation even with the valid detached signature/trust; current, state and inode remain unchanged | Manifest/release tests; attested CLI refusal covered locally | [x] | [ ] | [ ] | `negative-corrupt.json` |
| CH-20 | Negative control (same-version changed contents): appending whitespace/newline to `manifest.json` only keeps strict manifest/document validation passing, then the raw-byte detached attestation refuses with `Release attestation refused: subject digest mismatch` before activation; current, state and inode remain unchanged. A valid-signature same-version different-content refusal (`Release version already has different contents`) requires a builder-signed alternate bundle and remains local release-test coverage only | Release tests cover same-version refusal locally; attested CLI whitespace-manifest refusal covered locally; host procedure records attestation refusal before the release comparison | [x] | [ ] | [ ] | `negative-same-version.json` |
| CH-21 | Negative control (live/interrupted `.release-lock`): five-argument attested install and rollback are refused (`Release writer active or interrupted`), pointer/state/inode remain unchanged, no new lock is created and the known synthetic lock remains present; only that synthetic lock is removed after recording; a real interrupted lock is preserved for operator review | Release tests cover lock refusal locally | [x] | [ ] | [ ] | `negative-lock.json`, `negative-lock-rollback.json`, `negative-lock-preserved.txt` |
| CH-22 | Quiescent backup outside `$EVIDENCE`: service and Caddy stopped/inactive and listeners closed; `$BACKUP` is root-only 0700 outside EVIDENCE; state tar SHA-256/inventory/inode/data-version and optional read-only SQLite quick_check recorded; only metadata copied to EVIDENCE; retention/cleanup decision recorded | No standalone hold-bearing backup proof | [x] | [ ] | [ ] | `state-archive-sha256.txt`, `state-archive-list.txt`, `state-before-backup.txt`, quick_check |
| CH-23 | Same-host restore (synthetic turn): owner-only tree restored, `inspect` ok, bounded controller/Caddy health ok, exact synthetic turn still running with no new dispatch, restored inode recorded, `check` passes, pre-restore copy removed | No real-host restore proof; same-host only | [x] | [ ] | [ ] | `inode-restored.txt`, `inspect-restore.json`, `health-restore.txt`, `turn-restore.json`, `check-restore.json` Host rerun Pass: restored SQLite inode 10485990 recorded with 600 `aboiteau:aboiteau`; exact synthetic turn retained; pre-restore copy removed. |
| CH-24 | Unresolved-hold backup/restore — Not run (blocked until a hold-bearing standalone release exists): hold-bearing state preserves unresolved holds/unknowns/receipts exactly or semantically, never auto-releases/zeroes/settles/dispatches, fails closed when holds cannot be verified | Offline fixture has no production accounting/hold surface; blocked pending hold-bearing release | [ ] | [ ] | [x] | blocked/limitation note; never pass from synthetic turn |
| CH-25 | Fresh-host restore if performed (otherwise record Not run/not applicable): matching verified bundle into new empty root, quiescent state restored owner-only, inspect/check pass, retained records and hold rule verified; same-host copy is not independent custody | Procedure only; no fresh-host restore evidence | [ ] | [ ] | [x] | fresh-host transcript or not-run reason |
| CH-26 | Overlay removal clean baseline: fixture drop-in/dir and `fixture-binding.json` removed; synthetic conversation no longer served (`no_binding_code` != 200); pre-teardown redaction check passed; daemon-reload/restart with bounded health; DropInPaths/Environment absent; persisted state remains on disk | No real-host baseline claim yet | [x] | [ ] | [ ] | `overlay-removed.txt`, `overlay-probe.txt`, `redaction-check-pre.txt`, health |
| CH-27 | Measured teardown/deletion bounds after approval: both units disabled/stopped confirmed inactive with MainPID 0 before deletion; enable links/drop-in dir/unit files removed and LoadState not-found; guarded removal and absence of `/var/lib/aboiteau-caddy` with expected owner/mode/no unexpected files and, if CH-05 was used, guarded removal/absence of `/var/lib/aboiteau`; certificate/key/config/CA/Caddy/root, both negative-control roots `$NEG` and `$NEG_INCOMPAT` (including state/releases), stage/scratch removed only if created; accounts removed only if created; no process; no TCP/UDP listeners on 8787/8443/2019; no pre-existing artifacts or real interrupted lock deleted; backup handled per retention; post-teardown redaction scan passed | Temporary-account activation/TLS teardown rehearsals; persistent-host teardown unproven | [x] | [ ] | [ ] | teardown outputs, absence checks for both negative-control roots, `teardown-listeners.txt`, `teardown-unit-leftovers.txt`, `redaction-check.txt`, directory/account/process checks |
| CH-28 | Evidence completeness/redaction: commands, outputs, hashes, pass/fail/not-run marks, failures/skips and limitations recorded; `grep -a` redaction scan finds no `$DEV`/`$READER`, token field, private-key marker, SQLite/archive/binary/backup artifact or raw backup/profile in `$EVIDENCE` before and after teardown; no secrets/private keys/content in public evidence; `$BACKUP` separate outside `$EVIDENCE` | Procedure defined only | [x] | [ ] | [ ] | evidence review, `redaction-check-pre.txt`, `redaction-check.txt` |

## Failure and stop rules

- Stop immediately on an unexpected privilege, ownership, unit, listener,
  certificate, state privacy or secret-leak finding; preserve the installation
  and any `.release-lock` for operator review rather than deleting state.
- Never bypass the dedicated account, run the controller or Caddy as root, add
  credentials/Cloudflare services, disable hardening to make a probe pass, or
  treat an HTTP 200 from a different port/path as acceptance.
- Record every failed or skipped check and every absent optional tool. A row
  with no observed result is **Not run**, not pass.
- Only after a designated host run completes all required rows with evidence
  may the owning team update the register and roadmap gate evidence; this
  document and local checks do not mark the host qualified.
