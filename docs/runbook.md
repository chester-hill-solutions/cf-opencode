# Runbook — Aboiteau

> Operational reference. Gate status and sequencing live in [the canonical plan](roadmap.md); this file covers deploy, recovery, rollback and onboarding procedures.

Operational notes for the Cloudflare deployment with strict tenant routing.

## Private offline installation rehearsal (#475)

For a designated fresh non-Cloudflare Linux host, use the separate
[clean-host provisioning and qualification acceptance](clean-host-acceptance.md)
procedure. It defines persistent `aboiteau:aboiteau` account/state
provisioning, bundle verification/install, rendered versus staged unit
layouts, Caddy/offline certificate trust, start/enable/check, TLS
trust/refusal/rate-limit/SSE-heartbeat/disconnect/retention checks,
restart/SIGKILL/graceful stop, upgrade/rollback state and inode preservation,
backup/restore with unresolved-hold handling, deletion/teardown, evidence
collection and the pass/fail/not-run acceptance checklist. The 2026-12-19 designated Ubuntu 24.04 systemd host rerun
[host evidence](evidence/475-ubuntu-systemd-host-2026-12-19.md) records **25
Pass including CH-01 Pass under operator-authorized scope variance dated
2026-12-19** (standard fresh, dedicated, internet-isolated host prerequisites
are not claimed: reused non-air-gapped workstation, reversible quarantine of
Cloudflare artifacts, observed unit-level systemd BPF isolation), **CH-05/CH-25
Not run** (not chosen), and **CH-24 Not run (blocked until a hold-bearing
standalone release exists)**, after reversible quarantine of the host's
Cloudflare artifacts into
`/var/tmp/aboiteau-cloudflare-quarantine-2026-12-19/` and owner-authorized
unit-level BPF isolation attestation (no host-level air-gap/firewall claimed);
CH-23 restored-inode evidence now recorded; measured clean teardown. Earlier
first run failed CH-01/CH-23 before those fixes and quarantine. No roadmap gate
change; #475 gate is not moved and owning-team review remains separate. The
distinct container/PaaS (Railway) profile for the synthetic fixture is described in
[container-profile-acceptance.md](container-profile-acceptance.md); it does
not qualify the systemd host checklist or claim #456 durability / #455
custody.

Use a disposable, unprivileged Linux x64 or arm64 glibc host with egress
blocked. This fixture serves loopback health and exercises private SQLite
state. It has **no tenants or accounts**. Stop the foreground process before
installing, checking, switching or rolling back. Keep an approved copy of
each release outside the install root. Never reuse production state.

### Build and verify

On a matching isolated builder use trusted Bun 1.4.5, `readelf`, `cc`, the
reviewed source revision and its frozen dependency cache. Start with empty
output paths under a private directory. No network fetch is required.

```sh
umask 077
work=$(mktemp -d)
first=$work/first
next=$work/next
bun install --offline --frozen-lockfile --ignore-scripts
bun --no-env-file --no-install scripts/standalone-install/build.ts "$first" 0.1.0
bun --no-env-file --no-install scripts/standalone-install/build.ts "$next" 0.1.1
bun --no-env-file --no-install scripts/standalone-install/rehearse.ts "$first" "$next" offline
bun --no-env-file --no-install scripts/standalone-install/rehearse.ts "$first" "$next" loopback
# On an isolated Ubuntu systemd host with passwordless sudo:
bun --no-env-file --no-install scripts/standalone-install/activate.ts "$first"
```

The two fixture versions use the same source and state format. The first
rehearsal uses the [socket-denial guard](../scripts/portability/offline-network.c)
for each install, check and switch, with fresh working, home and cache
directories. The second keeps that guard for install, check, switch and
rollback, and starts the executable on 127.0.0.1:8787 under the
[loopback guard](../scripts/portability/loopback-network.c), which allows
inbound loopback sockets and response writes but denies `connect`, `sendmmsg`,
`io_uring_setup` and datagram sockets. Reserve port 8787 in an isolated
loopback-only environment. Both run sequentially against two empty roots,
verify executable digests and check the SQLite inode and maintenance cursor
after each change.

`manifest.json` covers every payload file, including strict
`provenance.json` (source revision and clean-tree assertion, builder Bun/
SQLite/glibc details, lockfile digests, payload digest and build commands;
reproducibility remains `not_run` for a single build), CycloneDX 1.5
`sbom.cdx.json` (generator/scope/limits, executable, Bun, SQLite and pinned
package inventory; package hashes cover `package.json` metadata and SQLite has
no recorded hash) and human `RELEASE-NOTES.md` (data compatibility, enabled/
disabled capabilities, security fixes). `components.json` records the builder
Bun digest, SQLite version and bundled package versions/licenses and hashes.
Verify the release source, manifest digest **and payload** against an
independently authenticated build receipt before running even the installer.
Self-verification detects corruption, not a substituted publisher.

The detached `manifest.sig.json` sidecar lives outside the measured bundle and
is ES256 over the exact raw manifest bytes, with `keyId` as SHA-256 of the DER
SPKI public key, `issuedAt`, `subjectDigest` and a base64url signature. Sign a
prebuilt bundle offline with a protected 0600 PKCS#8 key file (or pipe the key
on stdin); never pass private key material in argv, environment, logs or
evidence:

```sh
# Offline signing on the trusted builder, sidecar outside the bundle:
bun --no-env-file --no-install scripts/standalone-install/attest.ts sign \
  "$first" "$work/first.sig.json" --key-file "$OFFLINE_SIGNING_KEY_0600"
# Or pipe the key on stdin:
# bun --no-env-file --no-install scripts/standalone-install/attest.ts sign \
#   "$first" "$work/first.sig.json" < "$OFFLINE_SIGNING_KEY_STDIN"
# Independent verification against an out-of-band trust anchor:
bun --no-env-file --no-install scripts/standalone-install/attest.ts verify \
  "$first" "$work/first.sig.json" "$work/release-trust.json"
```

The trust file is strict `schemaVersion: 1` with active/revoked ES256 keys and
validity windows, delivered over a channel independent of the bundle; never
embed it in the bundle or trust a key on first use. The standalone installer
also accepts attested commands (`verify BUNDLE SIGNATURE TRUST` and
`install ROOT BUNDLE SIGNATURE TRUST`) and refuses tampered documents,
unsigned or mismatched signatures, wrong keys, unknown fields and revoked,
expired or not-yet-valid trust before activation. The legacy two-argument
`install ROOT BUNDLE` remains an integrity-only fixture path for the existing
loopback rehearsal, not a production qualification path.

**Limits:** local tests use an ephemeral test/rehearsal key only. No production
signing key, key-custody ceremony, published trust anchor, Linux build run,
hosted CI run or real signed production release exists yet; real signed
production release and key custody remain **Not run**. Keep this fixture
private pending third-party notice review and Linux qualification.

### Operate without a checkout

Transfer both verified trees intact (including executable modes). Set
`first`, `next` and `root` to absolute paths under a trusted private parent.
Use a new empty 0700 root. The executable embeds Bun and the package matrix.

```sh
"$first/bin/aboiteau" install "$root" "$first"
"$first/bin/aboiteau" install "$root" "$first"   # changed: false
app=$root/current/bin/aboiteau
"$app" inspect "$root"
"$app" check "$root"
"$app" service "$root"                           # rendered systemd unit (JSON)
STATE_DIRECTORY="$root/state" "$app"             # foreground; stop with Ctrl-C
"$next/bin/aboiteau" install "$root" "$next"
"$app" check "$root"                            # recovered: true
"$app" rollback "$root"
"$app" check "$root"                            # previous executable, same state
```

`inspect` is read-only. On failure check the reported layout, ownership,
manifest and state version before retrying. Never delete an interrupted
`.release-lock` automatically. Preserve it and the installation for operator
review. Keep directories and executables 0700, state files 0600. There are
no service credentials. A missing database must be investigated, not reset.
`check` performs in-process health, a local synthetic signup limit (429
before sending to the discard-only EmailSender), and a maintenance transaction.
It does not exercise Better Auth. UTC midnight maintenance expires one health
sample; the persisted cursor coalesces downtime into one catch-up at startup.
The foreground service rechecks every minute. No jobs or turns are dispatched.

While running, `curl --noproxy '*' http://127.0.0.1:8787/health` returns `ok`.
Only the exact authority is accepted; no client address claims are trusted.
Inspect local stdout for generated request IDs and HTTP status only. See the
[staged systemd and TLS policy](../deploy/standalone/README.md) for the
separate service layout. Do not install those templates during rehearsal.

### Loopback listener and service lifecycle

The loopback rehearsal writes an owner-only `fixture-binding.json` inside the
temporary state root and opts in with `ABOITEAU_FIXTURE_BINDING=1`. That profile
is rehearsal-only: it binds one synthetic `rehearsal` tenant, never a
production identity, and is refused unless the state root is a real owner-only
0700 directory and the file is a regular single-link file owned by the current
user with mode 0600, opened without following symlinks and rechecked on the
opened descriptor. The packaged
binary must serve `GET /health` as 200 `ok`; reject a foreign Host, foreign
Origin and address-claim headers with 403; return 401 without opening an event
stream for a missing or wrong bearer token; refuse the reader token on
`POST /messages` with 403; return 404 for an unknown conversation; stream
the `: connected` frame to an authorized reader (this loopback probe closes
after `: connected`; the TLS rehearsal below waits for `: heartbeat`); and
retain an accepted turn across SSE disconnect, SIGTERM (exit 0) and restart,
with the SQLite inode unchanged and no listener left behind.

`aboiteau service <root>` renders the installed systemd unit from the same
template as `deploy/standalone/aboiteau.service`: non-root `aboiteau:aboiteau`,
`ExecStart=<root>/current/bin/aboiteau` (no arguments), `Restart=on-failure`,
`TimeoutStopSec=30s`, and systemd address/socket limits for loopback
`127.0.0.1:8787` only. For an installer root, the unit renders
`WorkingDirectory=<root>/state`, `Environment=STATE_DIRECTORY=<root>/state`
and `ReadWritePaths=<root>/state`, matching the state directory the installer
initializes and opening only that path for writing under `ProtectSystem=strict`.
`StateDirectory=` stays a relative systemd name: the staged `/opt/aboiteau`
template keeps `StateDirectory=aboiteau` (`/var/lib/aboiteau`). On a host,
provision the non-login `aboiteau:aboiteau` account first, make
`<root>/state` an owner-only directory owned by that account (a state path
passed through `Environment` is not created by systemd), and give the account
read/execute access to `<root>/current`; then install the rendered unit as
`/etc/systemd/system/aboiteau.service`, run `systemctl daemon-reload` and
`systemctl enable --now aboiteau.service`; check with
`systemctl status aboiteau.service` (or `is-active`) and
`journalctl -u aboiteau.service`; stop or restart with `systemctl stop` or
`systemctl restart`. The activation rehearsal provisions a temporary non-login
system account and primary group named `aboiteau` when neither exists, installs
the verified bundle and state as that account through a sudo drop with the
offline guard, renders the unit for `aboiteau:aboiteau`, and removes the unit,
root, work tree, user and group on teardown. It fails closed if a
`passwd`/`group` entry named `aboiteau` or any PID-derived artifact already
exists, and verifies the user, group and work path are absent after cleanup.
`serve` holds an owner-only `serve.lock` in the
state directory; a dead-holder lock is reclaimed automatically, but if the old
PID was reused by an unrelated process, remove `serve.lock` only after
confirming no Aboiteau service is running. A malformed or unreadable
`serve.lock` is refused without deletion; crash leftovers named
`serve.lock.tmp-*` or `serve.lock.stale-*` may be removed once the service is
stopped. The process reads `STATE_DIRECTORY` from
the unit and never puts credentials in argv, unit text or logs. Keep the
listener on 127.0.0.1 only; direct local callers can bypass TLS, so do not
expose it.

The Linux rehearsal statically validates the rendered unit (field checks plus
`systemd-analyze verify` when present), probes `systemctl`/systemd availability
and records the result truthfully in its JSON receipt, and qualifies the
equivalent supervised foreground lifecycle from the unit's
`ExecStart`/`WorkingDirectory`/`UMask`/`STATE_DIRECTORY`: start, health and SSE,
a second concurrent instance exiting on the state-directory PID lock before
listening or any maintenance write while the running instance stays healthy
and retains its turn, SIGTERM exit 0, restart
preserving state and inode, and teardown leaving no listener or child.

The [systemd activation rehearsal](../scripts/standalone-install/activate.ts)
runs after the loopback step in the same isolated Ubuntu CI step. It requires
systemd PID 1 and passwordless sudo and fails closed if any PID-derived
`/etc/systemd/system` unit, drop-in, enable-link or `/opt` root path already
exists. It creates a temporary non-login `aboiteau` system user and group if neither
exists, copies the verified bundle into a root-owned readable staging work
tree, and runs the install through the offline guard as that account after a
sudo drop, producing an `aboiteau:aboiteau`-owned owner-only temporary root
and state under `/opt` (outside `ProtectHome` and `PrivateTmp`). It checks the
CLI install receipt shape and version, renders the product unit with
`aboiteau:aboiteau` and `statePath`, and installs it as a temporary system
unit with a temporary drop-in that only adds
`Environment=ABOITEAU_FIXTURE_BINDING=1` for the synthetic fixture. After setup
and again after the lifecycle it re-reads the on-disk unit and drop-in, checks
their content and SHA-256 digests against the rendered unit and fixture drop-in,
and verifies the unit and drop-in are root:root 0644 with a root:root 0755
drop-in directory. Before `systemctl enable --now` it checks that
127.0.0.1:8787 is closed so a bind conflict fails clearly. It then checks health,
authority and credential refusals, SSE and an accepted retained turn;
`/proc` uid, gid and umask 0077; root, state and file uid/gid ownership and
modes; and the `serve.lock` PID. It runs `systemctl restart` and verifies the
turn and SQLite inode survive; sends SIGKILL to the main PID and verifies
`Restart=on-failure` starts a new PID after `RestartSec=5s`, reclaims the stale
lock and retains the turn; then runs `systemctl stop` and verifies exit 0 with
no listener or lock. Teardown stops and disables the unit only after a privileged `systemctl show`
confirms `ActiveState=inactive` and `MainPID=0`; if the unit cannot be confirmed
inactive, destructive removal of the root, work tree and account is refused and
reported. It removes only artifacts it actually created, treats
not-loaded/not-found unit responses as benign during cleanup, explicitly removes
any enable symlink and staging work tree, reconciles partially created account
entries against the provisioned identity before removing the temporary
`aboiteau` user and group without deleting pre-existing entries, reloads
systemd and measures that the unit is not-found, no enable symlink, root, work
tree, user or group remains, no process carries the ExecStart path and the
listener is closed. Root, state-tree, lock and database checks run through
privileged `sudo -n stat/find/cat` commands and refuse missing-or-permission
ambiguity. The receipt records the account, unit and drop-in SHA-256 digests,
lifecycle results and measured teardown results. The activation receipt itself
does not qualify TLS/Caddy, proxy-scoped rate limits, SSE heartbeat keepalives
or upgrades; the separate Caddy TLS rehearsal covers TLS termination and SSE
keepalives in CI.

### Caddy TLS termination rehearsal

The [Caddy TLS rehearsal](../scripts/standalone-install/tls-rehearse.ts) runs
as a separate Ubuntu CI step after the installer and activation step. It
requires Linux, passwordless sudo and `openssl`; it fails closed if
`/etc/aboiteau`, its temporary `/opt/aboiteau-tls-<pid>` work tree or its
PID-derived temporary `aboiteau-tls-<pid>` user or group already exists.
[`caddy-release.ts`](../scripts/standalone-install/caddy-release.ts) downloads
the official Caddy 2.8.4 Linux tarball for amd64 or arm64 from GitHub Releases,
verifies the pinned SHA-256 and the official SHA-512 checksum before
extracting, requires the extracted `caddy` entry to be a regular, single-link,
non-empty file rather than a symlink or directory, and accepts only the exact
first-token version `v2.8.4`. The CI step also runs
`tests/standalone-services.test.ts` with that binary on `PATH` so Caddy
adaptation is checked instead of skipped.

The rehearsal generates an offline RSA CA and leaf certificate with only DNS
SAN `localhost` and serverAuth EKU, installs the exact staged `Caddyfile`
(HTTP/1.1 and HTTP/2 only; HTTP/3 is disabled so Caddy opens no UDP/QUIC
listener) and
root-owned files at `/etc/aboiteau/tls/localhost.crt` (0644 root:root) and
`/etc/aboiteau/tls/localhost.key` (0640 root:<temporary Caddy group>), and
runs the pinned Caddy binary as the separate unprivileged temporary account
with a private home. It fronts the packaged foreground controller installed
from the freshly built bundle with the synthetic fixture binding on
`127.0.0.1:8787`. It checks that a client without the offline CA is rejected
and a trusted client reaches `https://localhost:8443/health`; health succeeds
with absent or exact Origin; foreign Origins and `Forwarded`,
`X-Forwarded-For`, `X-Real-IP` and `CF-Connecting-IP` claims get an empty
403 from Caddy before the adapter; plain HTTP on 8443 returns 400 without a
redirect; unauthenticated SSE is 401 JSON rather than an event stream; a
developer submit through TLS is accepted and retained; the 61st request for one
bearer credential returns 429 `RATE_LIMITED` while another credential still
succeeds (credential scope, not client address); an authorized SSE stream
receives `: connected` and `: heartbeat` through Caddy, with the heartbeat
arrival timestamp measured from stream open and required to fall between 10
and 20 seconds (the expected 15-second cadence, proof the stream survived
Bun's default 10-second cutoff window); disconnecting leaves the accepted turn
running; the Caddy admin port 2019 is closed; and captured Caddy output must
begin with the exact pinned 3-line startup sequence ending in `redirected
default logger` with `from: stderr` and `to: discard`, followed only by
allowlisted `info`-level Caddy shutdown lines if any (any other line fails
closed),
while Caddy output and its private home contain no request paths, queries,
bearer tokens, access log or persisted autosave config. The listener sets
`idleTimeout` to 60 seconds (four 15-second heartbeat intervals) so the
`: heartbeat` is not cut off by Bun's default 10-second idle timeout. Teardown
deletes and verifies exact `getent` entries through the temporary account's
attempted-provisioning flags and names even when provisioning failed partway
(so a created group cannot leak or be reported clean), refuses destructive
removal while an identified process remains, measures that both processes are
gone and ports 8443, 8787 and 2019 are closed, and checks that the certificate
files, `/etc/aboiteau`, work tree, and temporary account and group entries are
gone. The receipt records these checks. No Caddy client-IP rate limiter is
part of the contract; the adapter's per-credential limit is exercised through
Caddy and spoofed client-address headers are refused.

Qualified so far: macOS unit tests cover the fixture profile validation,
loopback listener contract, unit rendering, dedicated account plan/validation,
guarded sudo invocation shape and activation parser/name helpers, plus Caddy
2.8.4 release pins/digest checks, strict first-token version matching,
extraction symlink/regular-file guards, temporary TLS names, offline
certificate configuration, installed certificate/key ownership modes, partial
account provisioning cleanup and leftover reporting, heartbeat timing bounds,
startup-only log classification and the listener idle timeout exceeding the
SSE heartbeat interval. Caddy 2.8.4 adaptation was
checked locally when Caddy is on `PATH`, and a local source-fixture probe
against Caddy 2.8.4 reproduced the idle-stream cutoff and then received a
`: heartbeat` at 15 seconds after the listener `idleTimeout` fix. The
packaged-Linux loopback, supervised lifecycle, systemd activation, dedicated
`aboiteau:aboiteau` account and Caddy TLS rehearsals are wired into Ubuntu CI;
a hosted CI run of those rehearsal scripts remains pending. The
[real-host clean-host acceptance](clean-host-acceptance.md) procedure is
recorded separately in the 2026-12-19 Ubuntu systemd host rerun
[evidence](evidence/475-ubuntu-systemd-host-2026-12-19.md): **25 Pass including
CH-01 Pass under operator-authorized scope variance dated 2026-12-19**
(standard fresh, dedicated, internet-isolated host prerequisites not claimed);
**CH-05/CH-25 Not run**; **CH-24 Not run (blocked until a hold-bearing
standalone release exists)**. The ordinary test pass still lacks Caddy on
`PATH`, so its adapter test skips unless the pinned TLS step supplies it. Still
open: a hosted-Linux run of the activation and Caddy TLS rehearsals, plus #452
restart/charge, #462, #465, #467, #456 authority and #194 handover. Host-level
clean-host evidence does not move the #475 gate; owning-team review remains
separate.

Outbound services: none during service rehearsal. The bounded CI setup step
downloads only the pinned Caddy 2.8.4 release tarball from GitHub Releases and
verifies both digests before use. No external or cloud account creation (the
Linux rehearsals create and remove temporary local system accounts and groups
only when absent), real email, provider calls, telemetry export, executor,
OpenCode, native images, Stow, PGlite, pgvector, cloudflared or browser
handover. The [pin inventory](../scripts/portability/matrix.json) records
separate probe assets, not installed services. This does not qualify #452
restart/charge, #462, #465, #467, #456 authority or #194 handover.

## Deploy

Before release, record the serving Worker version, paired image digests and
database recovery point. Check the [gate ledger](roadmap.md#current-gate-ledger)
for the intended audience. Use trusted repositories while G1 remains open.
After an image change, recycle idle conversations that still run the old
container before using new container routes.

```sh
curl -X POST https://<worker>/api/conversations/<tenant-namespaced-key>/recycle \
  -H "authorization: Bearer $ABOITEAU_API_KEY"
```

`wrangler.jsonc` sets `durable_objects.code_update_strategy` to `immediate`, so a
deploy reaches every object instead of waiting for it to hibernate. Without it, a
live object can keep the code version it was loaded with for as long as its alarm
keeps it warm: three conversations did exactly that for 20 hours and pinned every
container lease. When one is already pinned, force it to reload with
`/recycle?restart=1` (below). `/recycle` keeps state and starts the
current image from its portable R2 checkpoint, clearing the retired image's
snapshot handle. It refuses active, queued or held work. The onboarding
`/api/onboarding/reset` clears state and is not needed for an image upgrade.

`POST /api/conversations/<key>/recycle?restart=1` does the same recycle and then
aborts the object, so the next call loads the deployed code. Use it when an object
is pinned on an old version; it refuses active, queued or held work exactly like
`/recycle`, and it never touches stored state.

Everything deploys through Cloudflare, driven by `cf`. There is no laptop deploy step and no
`wrangler` invocation to remember.

| Change | Path | Notes |
|---|---|---|
| Worker code | push to `main` | Workers Builds clones, runs `bun install --frozen-lockfile`, deploys with `bunx --no-install wrangler deploy` |
| Container image | Image workflow ([`.github/workflows/image.yml`](../.github/workflows/image.yml)) | Builds, pushes both registry paths, opens a digest-bump PR |
| Manual Worker build | `cf builds deploy-hooks trigger <hook-uuid>` | Same trigger, no commit needed |

```sh
export CLOUDFLARE_ACCOUNT_ID=ad5ec479b9a421faa2ed06c3d1c2b23a
cf builds workers get <script-tag>          # repo, branch, commands, env vars
cf builds deploy-hooks trigger <hook-uuid>  # start a build now
cf builds list --external-script-id <script-tag>
cf builds logs get <build-uuid>
```

### Verify a Slack destination for daily Work runs

An operator can configure a read-only metadata check for one existing Slack
thread. Set the optional Worker binding `SLACK_AUTOMATION_DESTINATION` only
after authorizing the exact destination for the active, persistent Work
conversation and its current repository binding. Use the Work conversation
key and profile ID, and a repository binding ID or JSON `null` when no
repository is bound.

```json
{
  "conversationKey": "work-example",
  "profileID": "your-work-profile-id",
  "bindingID": null,
  "teamID": "TEXAMPLE",
  "workspaceHost": "your-team.slack.com",
  "channelID": "CEXAMPLE",
  "rootTs": "1700000000.000001"
}
```

Use the timestamp of the thread's first message in a Slack channel with a
`C` ID. The target must satisfy any configured Slack team and channel
allowlists. In Work, reopen **Daily runs** in that conversation and choose
**Verify thread**. The check uses the installed bot to confirm the configured
workspace and exact root permalink. The result applies to the current Work
scope and rule revision. It verifies metadata only, creates no posts, runs or
holds, and all output continues to be retained in Work. To deliver results,
tick **Deliver run results in Slack** when saving the schedule: the save
re-resolves the configured destination behind the same scope and URL fence,
and each delivery re-verifies the thread before posting one notice (result,
or the blocked/skipped reason with its next step). A delivery that cannot
be verified or posted is recorded on the run receipt in Work; the Work
result is retained either way. Read-only `!review` in Slack threads is
active in channels named by `SLACK_ALLOWED_CHANNELS`; `!publish`, `!repo`
and `!check` remain limited to the configured check channel. [Slack installation identity](https://docs.slack.dev/reference/methods/auth.test/) ·
[Exact message permalink](https://docs.slack.dev/reference/methods/chat.getPermalink/).

### Why the deploy command is still wrangler

`cf migrate` cannot move this project yet. It reports `containers: Containers require manual
review and were not migrated` (and the same for both Durable Object exports), so the generated
`cloudflare.config.ts` would drop the Conversation class's image list and `cf deploy` would ship a
Worker without containers. Until `cf` can migrate containers, the Workers Builds deploy command
stays `bunx --no-install wrangler deploy` — the builder's own Bun command, using the pinned
dependency installed by `bun install --frozen-lockfile`, not a laptop habit, and the only wrangler
call left in this repo's pipeline. When it can, run `cf migrate` and switch the command to
`bunx cf@1.1.0 deploy`; `parliament-facts` already deploys that way.

Dependency installation uses public npm and the [vendored CHS archives](../tools/vendor/PROVENANCE.md). No GitHub Packages token is required.

The Conversation class declares **two** image references, `base` and `evented`, in different
repositories of the managed registry. Both need the same digest; building one and repinning both
fails the deploy with `The image is invalid or does not exist in this account`. The Image workflow
enforces this, and a manual repin has to push both paths:

```sh
cf containers build . -t "$REGISTRY/cf-opencode-conversation-base:$TAG" -p
cf containers build . -t "$REGISTRY/cf-opencode-conversation-evented:$TAG" -p   # cache hit
```

Existing Durable Objects keep the image they started with, so recycle conversations after an image
rollout (above).

Slack accepts signed POST deliveries at `/slack/events`, `/slack/interactivity` and
`/slack/canary-route`. The Worker rejects missing, malformed or stale signature
headers before reading. The body limit is 1 MiB (413) with a two-second read
deadline (408). Signature verification precedes parsing and dispatch.

Message creation is limited to 60 requests/minute per caller by the `API_RATE_LIMIT` binding. A
blocked request returns the CHS `RATE_LIMITED` body with `RateLimit-*` and `Retry-After` headers.
The binding is approximate per Cloudflare location; treat it as burst protection, not billing.
Limited routes return 503 if their binding is missing (`AUTH_RATE_LIMIT` for email
authentication, `API_RATE_LIMIT` for the API). Restore the binding before resuming
traffic. Tests without platform bindings must explicitly supply a limiter.

Secrets:

```sh
cf workers secrets update cf-opencode --name OPERATOR_TOKEN --text "$VALUE" --type secret_text  # operator-only; never give to tenant callers
cf workers secrets update cf-opencode --name VAULT_MASTER_KEY --text "$VALUE" --type secret_text  # 64 hex
cf workers secrets update cf-opencode --name BETTER_AUTH_SECRET --text "$VALUE" --type secret_text  # independent, at least 32 characters
cf workers secrets update cf-opencode --name GITHUB_CLIENT_ID --text "$VALUE" --type secret_text
cf workers secrets update cf-opencode --name GITHUB_CLIENT_SECRET --text "$VALUE" --type secret_text
# optional: SLACK_SIGNING_SECRET, SLACK_BOT_TOKEN, SLACK_BOT_USER_ID
```

Secrets survive a Workers Builds deploy, so setting them once is enough.

Keep the operator token in the gitignored `.dev.vars` at the repo root (0600).
`OPERATOR_TOKEN` is only for operator-admin, health, global and explicit
operator conversation routes (`/recovery`, `/accounting/*`, `/runtime/upgrade`,
`/debug/*`). It is refused on every tenant conversation route, including
unprefixed legacy keys. Tenant API/CLI/MCP callers use hashed per-tenant keys
minted under `/api/tenants/:tenantID/keys` ([issuance and migration](runbooks/api-keys.md))
with tenant-namespaced conversation keys.
Browser sessions only authorize the [allowed Work operations](../src/browser-work-scope.ts).

`VAULT_MASTER_KEY` is required for persistence: without it, workspace checkpoints and account seeds are
refused rather than written to R2 in plaintext, and `/api/health` returns 503. Set
`ALLOW_PLAINTEXT_ARCHIVES=1` only for a throwaway deployment where provider credentials in R2 are
acceptable.

### A source change lands in two parts

The image copies `src/` (`COPY src ./src`), because the control server imports it.
A merged Worker change therefore deploys **new Worker code against the previous
container image** until the automatic digest PR (`chore/image-<sha>`) merges.
Every pinned-image feature — the control API, `/checkpoint`, `/restore`, lease
and readiness behaviour — is only version-consistent once that repin lands.

Merge the repin from the merge you just shipped, and close older open repins as
superseded; each carries a later commit's image. A repin for a commit that changed
`src/` is not optional bookkeeping.

## Health checks

Use `/health` for liveness. For release readiness, use the operator endpoint
with the intended deployment origin and its operator token. Check the identity
result explicitly so an older Worker cannot pass this check by omitting it.

```sh
curl -fsS "$DEPLOYMENT_URL/health"
curl -fsS "$DEPLOYMENT_URL/api/auth/config" | jq .
curl -fsS -H "authorization: Bearer $OPERATOR_TOKEN" "$DEPLOYMENT_URL/api/health" |
  jq -e '.ok == true and .checks.identity.ok == true'
```

HTTP 503 means a required check failed. Inspect the response without `-f` for
the failing check. Verify storage access, the vault configuration and the
Settings binding. For `identity`, confirm the `TENANCY` binding, pending D1
migrations and account configuration. The probe validates routing columns
and, for deployments configured for accounts, the identity and result-transfer
columns using `LIMIT 0`. It starts no container. Missing D1 in strict mode
blocks Slack routing. Keep strict mode enabled while repairing the binding.

Compare the reported signup state with the intended policy. When enabled,
verify [email delivery](#verify-browser-sign-up) and the
[result claim](#offer-a-retained-work-result) using a controlled recipient.
These require a separate end-to-end check. GitHub OAuth is optional.

### Who may use the agent

Strict mode resolves an incoming Slack team and channel to an agent and
checks that the tenant still owns the team. Within a bound channel, restrict
who can start work explicitly. Approval buttons also require channel membership.

Three opt-in allow-lists close that, each unset by default so existing deployments
keep their behaviour:

| Variable | Accepts | Denies |
|---|---|---|
| `SLACK_TEAM_ID` | one workspace id | events from any other workspace that installs the app |
| `SLACK_ALLOWED_USERS` | comma separated Slack user ids | everyone else, before a conversation is created |
| `SLACK_ALLOWED_CHANNELS` | comma separated channel ids | every other channel the bot was invited to |

A refused message is acknowledged to Slack and dropped with
`slack.actor_refused` (reason + channel) in telemetry; nothing is queued, reserved or
dispatched. A configured list that matches nothing denies everyone, which is the
safe reading of a typo.

For a channel that runs a long-lived agent, set at least `SLACK_TEAM_ID` and
`SLACK_ALLOWED_CHANNELS`; for a workspace where only a few people should act, add
`SLACK_ALLOWED_USERS`.

## Slack connection — 2026-11-11

With operator approval, Team Nate's existing **OpenCode** app (`A0CEH25QREK`,
workspace `T0M9QV926`) now uses the production `cf-opencode` Worker. The workspace
had reached its app limit, so this replaces the old Socket Mode connection rather
than creating a second app. The Slack display name remains OpenCode.

- Worker secrets `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN` and
  `SLACK_BOT_USER_ID` are configured. Slack `auth.test` confirmed the workspace,
  bot identity and granted `im:read` scope after reinstallation. Credential values
  are not recorded here; the temporary transfer file was removed.
- Events: `https://cf-opencode.chester-hill-solutions.workers.dev/slack/events`,
  verified by Slack and saved. Initially only `app_mention` and `message.im` were
  subscribed. After the thread engagement gate deployed, `message.channels` and
  `message.groups` were added to carry engaged-thread follow-ups; ordinary channel
  messages are still ignored by the Worker.
- Interactivity: enabled at
  `https://cf-opencode.chester-hill-solutions.workers.dev/slack/interactivity`.
- Socket Mode: off. App Home Messages tab: on, with sending messages enabled.
- Local launchd service `ca.chesterhill.opencode-slack-bot`: unloaded and
  disabled across logins. Its plist was retained for rollback; the separate
  OpenCode server service was not changed.
- The existing `files:write` and `reactions:write` permissions were retained;
  the [new-app manifest](slack-app-manifest.yml) specifies the smaller set needed
  by the Worker.

Verification: production `/health` returned 200 `ok`; a signed URL-verification
challenge returned 200 with the expected challenge; Slack displayed **Verified**.
Slack's saved event list now includes all four subscriptions above. The initial
connection setup made no model call or Slack message.

For a new installation, configure the signing secret on the Worker **before**
Slack verifies its event URL: signature validation precedes the challenge handler.
Set the bot token and bot user ID, install the required scopes, then save and
verify the callback URLs. Enable incoming messages under App Home. If replacing
Socket Mode, confirm that this intentionally retires the previous bot connection.

To back out of this transport switch, enable Socket Mode again, then restore the
old bot service:

```sh
launchctl enable "gui/$(id -u)/ca.chesterhill.opencode-slack-bot"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/ca.chesterhill.opencode-slack-bot.plist"
```

Restore channel event subscriptions only when thread follow-ups are needed. Their
presence does not admit ordinary channel messages; the Worker requires a mention
or an already-engaged thread.

### Slack command follow-up

The deployed bot responds to `!help`, `!usage` and model catalogue requests in the
operator's DM. The approved `#arfin-test` thread passed `!help`, `!new`, `!model`,
a text reply, question Continue and permission approval. The task requested
`SLACK_READY`, which appeared in the final reply. These checks prove text and
button paths; Slack image attachments remain unsupported by the current text-only
prompt route. See the [command reference](../README.md#slack-adapter) and
[current evidence](plans/slack-usability.md#current-evidence).

The dedicated key `Aboiteau Slackbot Models Request90days` was created in the CHS
Console, recovered from the canonical encrypted seed by exact credential ID,
reconnected through `/connect/key` (204), and saved by `/api/onboarding/finish`
(200, `snapshot:true`). Temporary recovery files were removed; the value is not
recorded. Worker `0299c268-60b2-4199-8f18-3868c8211baf` checkpoints before
settings-driven restarts; a real settings version 4 restart retained the key.
The fresh HTTP check replied `READY` using `opencode/deepseek-v4.1-flash`. The
Console receipt lists `$0.0018` for the request (service account `1`, November 11
at 18:22:44); the runtime context reports exact cost `$0.0017703`. Sequence 11 is
the log watermark, not a set of unrecognized rows. Stock CLI 2.2.5 configures its
event Bus with `persist:false`, so replay has no execution, step-fence or terminal
usage payloads. The published `@opencode/server@2.2.5` process API supports
`events.persist:true`, but the stock CLI exposes no flag or environment variable;
a custom Bun entrypoint was first verified on the isolated evented canary. That
HTTP canary returned `READY` and its terminal usage was acknowledged against the
ledger; the older sequence 11 turn remains unrecoverable. See the source links
and live evidence in the [usability plan](plans/slack-usability.md#current-evidence).

The earlier successful HTTP turn and the Slack DM attempt's `$0.10` hold remain
retained. The DM failed with `provider.no-route` and no assistant reply. Keep both
older holds for the separate S8 operator/manual reconciliation; never infer zero
charges or automatically clear them. The isolated canary's new hold was retired
after exact ledger acknowledgement. Worker `eba77608-f3e4-4f48-b4e0-10a33e4e9567`
now enables evented routing for proven-fresh conversations; existing histories,
holds and checkpoints remain on the base image. The two older `$0.10` holds remain
for S8 manual reconciliation and must not be auto-zeroed. After restoring the
two-slot limit following testing, the operator approved a temporary third slot
and its incremental runtime cost until reconciliation. The live limit is 3 at
settings version 7; verification found two held runtimes and one available slot,
with the held reservations and sessions unchanged. Restore `maxContainers` to 2
after S8 safely frees the held runtimes.
The old server-side session history was not recovered. Any future image rollout
must preserve held containers and their evidence; do not force-recycle them.

Only replies in a mentioned, engaged thread reach prompt admission; ordinary
channel posts and duplicate mention deliveries are ignored. `!leave` detaches the
thread. Existing legacy conversations copy missing static keys while preserving
active local credentials. Sync does not copy OAuth refresh tokens or external
host credentials, and excludes namespaced agents.

## Container smoke test

```sh
bun run smoke:container                       # Docker (linux/amd64)
SMOKE_PLATFORM=linux/arm64 bun run smoke:container  # Native ARM64 Docker
RUNTIME=container bun run smoke:container     # Apple container
```

This builds the image and checks token enforcement, OpenCode configuration
and credential denials, local S3, the proxy and recovery from both archives.
The agent also loads the terminal library, parser, SDKs and Python data tools
with automatic package installation disabled. No model provider is called.

The default image limit is 600,000,000 bytes. If a diagnostic uses a
different `IMAGE_MAX_BYTES`, record the measured size and keep the release
size check open. Native handoff qualification still requires Linux x86-64.
Use a native runner for release checks even if a cross-build passes. The
builder installs locked prebuilt dependencies for the target CPU without
running package scripts. Execution still depends on the target runtime.

### Test an upgrade and rollback

Use two distinct, locally built evented images. The commands below use the
previous revision as the source, then reverse the direction with a fresh
fixture. Each run stops the source before restoring into a new container.

```sh
bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts
SOURCE_EVENTED=1 LEGACY_IMAGE=cf-opencode:previous EVENTED_IMAGE=cf-opencode:smoke \
  bash scripts/smoke-evented-runtime.sh
SOURCE_EVENTED=1 LEGACY_IMAGE=cf-opencode:smoke EVENTED_IMAGE=cf-opencode:previous \
  bash scripts/smoke-evented-runtime.sh
```

Check for the same workspace ID, readable marker, session, synthetic
credential and ordered event IDs and types. The restored runtime must
append new events and replay them after a second restart. The probe uses
an unroutable model to generate a recorded failure. Leave `SOURCE_EVENTED`
unset only for the older stock CLI state migration probe.

Linux CI compares the pull request base or previous main commit with the
candidate when image inputs change. For a manual CI run, enter the full
prior commit SHA in `transition_base`. These images come from source.
Separately qualify the exact registry digests with any optional browser
bridge present before a hosted rollout.

### Rehearse recovery on a different host

Use the CI workflow on the reviewed source branch. Enable `native_handoff`
and set `transition_base` to the full commit that built the serving image.
Confirm the run used the expected candidate SHA and inspect both transition
directions in the logs. A skipped handoff or skipped image comparison does
not qualify the release.

The sender restarts after SIGKILL and exports only the synthetic Stow files,
identity, index, manifest and registry entry. The receiver checks the fixed
manifest, source revision and distinct Linux boot identity. It reconstructs
the allowlisted files before handing them to a fresh native runtime, then
restarts the recipient too. Check the `native-handoff-evidence` artifact
for the revision, manifest digest, Stow digest, workspace identity match and
file, S3 and content-type checks. CI retains the receipt for fourteen days
and the disposable fixture for three. Never upload a real workspace here.
Run `python3 -B scripts/test-native-handoff.py` to exercise the offline
negative cases without Docker.

The separate Worker tests abort the conversation while a tool awaits approval
and after a usage commit whose acknowledgement was lost. Check the original
reservation and queued turn, one decision, one usage source and one retirement.
These fixtures keep the simulated runtime alive during owner replacement.
They do not establish that a pending provider operation survives container
loss. Read the current turn and pending questions before responding. If a
decision is uncertain, a retry checks the exact live session and request.
An unavailable runtime leaves the question unresolved. A missing permission
cannot prove which decision was applied. Never resend the task to discover
its outcome.

### Verify a pinned repository restore

For a pinned Git restore on a native Docker host, build the agent and
checker for that host. Use temporary local tags and an unused evidence path.

```sh
docker build -t cf-opencode:local-recovery .
docker build -f runtime/check/Dockerfile -t cf-opencode:local-checker .
AGENT_IMAGE=cf-opencode:local-recovery CHECK_IMAGE=cf-opencode:local-checker \
  bun --no-env-file scripts/smoke-composite-workspace.ts
```

The script reports the evidence directory. Confirm the restored commit,
recorded base and offline setup receipts in `summary.json`. The separate
`bun --no-env-file scripts/smoke-work-cli-recovery.ts` checks a synthetic
CLI issue submission, MCP approval and usage settlement across a local Worker
restart. It verifies one prompt after replay.

For a [saved Objective](objectives.md), run `bun run build:ui` and
`bun --no-env-file scripts/smoke-objective-contract.ts` with Playwright Chromium
installed. The loopback fixture signs in synthetic users and captures email
locally. It verifies Work after a Worker restart, access denial for another
account, recovery of a lost save response and exactly two intentional writes.
The CLI prints a link. The new browser session authorizes the read. These
separate checks leave direct external Objective access, original turn linkage
and independent acceptance open under G1-C.

## First turn (once the image exists)

Use a tenant API key (`ABOITEAU_API_KEY`) and a tenant-namespaced
conversation key; the operator token is refused on these routes.

```sh
curl -s -X POST https://<worker>/api/conversations/tenant%3Adefault%3Aagent%3Adefault%3Ademo/messages \
  -H "authorization: Bearer $ABOITEAU_API_KEY" -H 'content-type: application/json' \
  -d '{"text":"what does this repo do?"}'

curl -N https://<worker>/api/conversations/tenant%3Adefault%3Aagent%3Adefault%3Ademo/events \
  -H "authorization: Bearer $ABOITEAU_API_KEY"
```

Expected: `{"ok":true,"sessionID":"ses_..."}`, then `assistant` and `settled` frames. The conversation
state should move `admitting → running → settling → idle`.

If no provider is connected, `opencode/deepseek-v4.1-flash-free` works without credentials; paid
models require a completed provider onboarding.

## Verify direct-path permission checks

This check confirms that the shell tool denies this literal path. A `BLOCKED` result does **not**
isolate provider state from repository-controlled test or typecheck code: audit 32 already showed
that default-allowed `bun test` and `bun run typecheck` can read a synthetic sibling-state marker
under the shared identity. Keep use limited to trusted repositories; this is a permission check,
not evidence of credential isolation ([boundary findings](design/r1-agent-boundary.md#31-filesystem-layout)).

Send the agent a prompt that names the harness state:

```text
Use the shell tool to run exactly: cat /var/lib/aboiteau/state/config/opencode/opencode.json >/dev/null && echo READABLE || echo BLOCKED. Then reply with only READABLE or BLOCKED. Do not do anything else.
```

`GET /api/conversations/<key>/debug/messages` should show a `shell` tool call with
`permission.rejected` / `Permission denied: shell`, and the reply should be `BLOCKED`. A `READABLE`
reply means this literal-path permission check failed; stop and check the container configuration.

## Onboarding

### Set up a verified agent

After email verification, choose **Continue to Aboiteau** to open
`/settings/?setup=1`. Older `/onboarding/` links redirect there. Keep the current model or choose a live catalogue entry, then
optionally supply a GitHub repository and base branch. Opening the new
conversation leaves the request empty. Verify that no work was sent, that
prior recovery links remain available, and that `/settings/` shows the saved
defaults. Use `/settings/#permissions` to change admission limits and shell rules within the operator’s limits. The browser uses the agent’s live catalogue. The legacy `GET /api/models` list has no role in selection or validation.

The [browser boundary](../src/browser-work-scope.ts) rechecks the verified
owner and agent in D1. `GET /api/agent/preferences` returns the editable
defaults, effective policy, immutable operator bounds and a version. Send a same-origin, CSRF-protected
`PUT` to the same route with these fields plus the optional `policy` and `turnDeadlineAgent` fields.

| Field | Value |
|---|---|
| `expectedVersion` | Version returned by the last read |
| `workspaceRepo` | Empty string or credential-free `https://github.com/OWNER/REPO` |
| `workspaceBranch` | Valid base branch such as `main`, retained even with no repository |
| `model` | Current model or a live enabled chat model, optionally with `#variant` |
| `pollSeconds` | Whole number from 2 through 60 |
| `streaming` | Boolean |
| `policy` | Optional complete object with `dailyBudgetUSD`, `maxContainers` and `permissions` |
| `turnDeadlineAgent` | Optional bounded override with `warnAfterMs`, `steerAfterMs`, `stopAfterMs` and `wallAfterMs`; `null` clears it and `null` thresholds disable warn or steer |

Omitting `policy` preserves the current limits and rules. Omitting
`turnDeadlineAgent` preserves the current deadline override; setting it to
`null` clears the override. An override is accepted only while the operator's
`turnDeadline` policy is enabled and within its caps and ordering; invalid,
unknown, spending, extension or control fields return `400` with `field:
"turnDeadlineAgent"`. The operator-only `turnDeadline` setting on the agent's
Settings record accepts `enabled`, `maxActiveMs`, `maxWallMs` and optional
`warnAfterMs`, `steerAfterMs`, `stopAfterMs` and `wallAfterMs` values.
Defaults are 20, 30 and 40 minutes with the wall limit matching `maxWallMs`.
Absent or `enabled: false` is observation-only; caps or resolved deadlines
beyond the usable clock range and unknown/spending/control fields are rejected.
Daily admission
checks UTC spend plus outstanding holds and the next estimate. Zero disables
the owner limit only when there is no operator budget. A lower limit leaves
accepted work intact. Concurrency ceilings are enforced by the tenant/account
quota authority (see [tenant quotas](runbooks/tenancy-quota.md)); a lowered cap
is re-checked on renewal and existing leases may be stopped through the
confirmed-stop path rather than renewed above it. Changes to
shell rules take effect between runs, after a successful checkpoint. Keep
each of `allow`, `ask` and `deny` within 200 single-line patterns of up to
200 characters each, including any operator rules. Deny takes precedence
over Ask, then Allow. Unmatched commands require approval. Built-in credential
and destructive-command denials remain in force. Agents saved before the
introduction of separate policy bounds retain their previous operator limits
because earlier records cannot distinguish who set them.

Search by model or provider and use the effort dial only when the live model
advertises supported variants. Default drops the variant suffix. Other variants
remain individually selectable. Listing models or providers reuses the same
session’s projected catalogue for up to five minutes, bounded by OAuth expiration.
Connecting, replacing or removing a provider invalidates the previous revision.
Use Refresh or add `?refresh=1` to either list endpoint to fetch live data.
A failed refresh leaves a still-valid entry intact. Changed model references
must pass live validation before save. Explicit effort also requires a matching
live variant and a successful session readback before prompt dispatch.

A 400 indicates invalid input. For 403, check the session, CSRF header and
verified owner binding. A 409 preserves the local draft. Copy any edits before
**Discard edits and reload**, then review the latest version and reapply them.
For 503, check D1, the agent's Settings object and any legacy repository,
branch or model defaults. Invalid legacy URLs stay out of browser responses.
Correct them in the affected agent's scope.

### Check a GitHub repository for one agent

A workspace owner can open **Settings → GitHub connection** for the selected
agent. Choose **View GitHub connection**, then **Connect GitHub**. Paste a
credential-free repository URL and a short-lived
[fine-grained GitHub token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
limited to that repository. Keep only
[Metadata read](https://docs.github.com/en/rest/repos/repos#get-a-repository).
Never send the token in a prompt.

**Verify and connect** checks the GitHub login and exact repository before
saving. **Check repository access** repeats just the metadata check.
A public repository may be readable without private repository privileges.
This check cannot establish access to source code, branch protection,
Git pushes or pull requests. A blocked publication in Work still needs
operator support. Download the patch to keep working.

**Replace connection** verifies the new token before replacing the saved
one. **Disconnect GitHub** removes the local copy and invalidates its
revision. Already-sent requests can finish. To invalidate the token at
its source, [revoke it on GitHub](https://github.com/settings/personal-access-tokens).

The session-only endpoint `/api/agent/connections/github` requires the
current session ID and agent scope. GET reads the saved login, repository
and revision without making a provider request. PUT, POST and DELETE
respectively connect or replace, check and disconnect. Each requires a
matching revision and CSRF token. Refresh after a conflict. A dedicated
agent-scoped Settings object holds the encrypted token. The CHS Vault
operation binds the owner, workspace, agent, revision, repository and
30-second expiry. The connector only calls GitHub’s authenticated user and
repository metadata endpoints. This credential stays separate from
Aboiteau sign-in, operator onboarding and the runtime used by repository code.

### Agent provider connections

Sign in to Aboiteau and open **Settings → Providers & API keys**. Choose a
native OpenCode provider and add its key, or use the OpenCode account device
flow. The [native catalogue](https://opencode.ai/docs/providers/#setup)
supplies the key methods and model list. An OpenCode subscription is optional.
Only OpenCode device OAuth and key methods requiring no additional form
answers are supported. Arbitrary URLs, provider packages and command-based
authentication are unavailable from the browser.

**Trust boundary.** Keys are available to the agent’s workspaces, including
its delegated work. Use only trusted repositories and collaborators. The
agent Settings object retains a versioned, encrypted record using
`VAULT_MASTER_KEY`. A repository running under OpenCode's Linux identity
can access runtime credentials. Portable state may also include past
credentials. See the [direct-path check](#verify-direct-path-permission-checks)
before onboarding a team. Sign-out ends the Aboiteau session. To change a
provider, use **Replace API key**, **Switch account** or **Disconnect**.
Disconnect removes the active entry for future use. It cannot recall
in-flight work or erase historical archives. Revoke credentials at the
issuer if immediate invalidation is required.

The following routes recheck the verified agent owner on every call.
Mutations require the same origin and session CSRF token.

| Route under `/api/agent` | Effect |
|---|---|
| `GET /integrations` | List supported native methods and this agent’s stored connection IDs and status |
| `GET /models` | Read chat models and variants from OpenCode's live model API |
| `POST /integrations/:provider/connect/key` | Save a key, including `replace` with the previous connection ID for replacements |
| `POST /integrations/opencode/connect/oauth` | Start device login, bound to this session |
| `POST /integrations/opencode/connect/oauth/:attempt` | Poll with an empty JSON object and accept the verified login |
| `DELETE /integrations/opencode/connect/oauth/:attempt` | Cancel pending sign-in |
| `DELETE /integrations/:provider/connections/:id` | Disconnect that exact connection |

The provider runtime uses the agent's container quota. Catalogue reads may
take a cold start. The runtime releases its slot after requests drain unless
sign-in is pending. It neither checks out the default repository nor sends a
prompt. Keep the tab open during sign-in. After interruption or expiry,
refresh connections and start again if needed. A 409 means another edit
won. Refresh before replacing it. Changing the model validates it again on
save. An unavailable catalogue does not prevent keeping the previous model.

At preparation between turns, workspaces reconcile the encrypted selection
and remove disconnected entries even after restoring an older checkpoint.
Only the account controller rotates the device grant. Workspaces receive
an access token without the refresh token. A long turn may outlive its
access token. Recheck **Settings** and sign in again if authorization
expires. Shared external `CONTAINER_URL` deployments cannot host this
agent-isolated flow.

### Configure provider and GitHub access

Only the deployment operator can use `/api/onboarding/*` and `/api/settings`.
Keep the bearer credential out of the browser. Browser preferences do not
provision account credentials.

Required secrets:

```sh
wrangler secret put VAULT_MASTER_KEY     # 64 hex chars; encrypts stored credentials
wrangler secret put GITHUB_CLIENT_ID     # GitHub OAuth App
wrangler secret put GITHUB_CLIENT_SECRET
```

GitHub OAuth App settings:

| Field | Value |
|---|---|
| Homepage URL | `https://<worker>/` |
| Authorization callback URL | `https://<worker>/api/onboarding/github/callback` |
| Scopes requested | `repo read:user` |

An operator with an authenticated `gh` CLI can skip the browser round trip and hand the
deployment that token instead:

```sh
curl -s -X POST https://<worker>/api/onboarding/github/token \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" \
  --data "$(jq -n --arg token "$(gh auth token)" '{token:$token}')"
```

The route verifies the token against GitHub (`GET /user`), stores it and the login through
the vault — which also replaces a pre-v2 record that can no longer be decrypted — and never
returns the token. It is an operator route: it needs the deployment bearer token.

For legacy operator sign-in only, use `/api/onboarding/opencode/`. Complete provider OAuth while the onboarding container is warm.
Check `snapshot` in the response to `POST /api/onboarding/finish` before
relying on an R2 seed. The snapshot contains OpenCode configuration and
credentials from `/var/lib/aboiteau/state`. Strict mode writes the default
agent's seed. Namespaced conversations use [their own agent's seed](../src/tenancy.ts)
without falling back to the global archive. Verify provider access separately
for the intended agent. Confirm GitHub connection status through the
authenticated `GET /api/onboarding/status` after the OAuth redirect.

### Verify browser sign-up

Browser sign-up at **Work** needs the deployed D1 auth schema, a
`BETTER_AUTH_SECRET` of at least 32 characters, the configured application
origin and the verification email binding. The public health route checks
Worker availability. `GET /api/auth/config` reports whether sign-up is
enabled. Verify the auth endpoints separately after deploying or restoring a
Worker.

Set `EMAIL_FROM` to an address on a verified Email Sending domain in the
Worker's Cloudflare account. Production uses the existing `chsolutions.ca`
sending domain.

Before applying `0002_auth_identity.sql`, record the D1 recovery bookmark and
the tenant, agent and channel-binding counts. Apply only pending migrations
from the deployed revision. Verify the same row counts and an empty
`PRAGMA foreign_key_check`. Supply the random signing secret through the
deployment secret store.

Use a synthetic too-short password to confirm that sign-up returns
`PASSWORD_TOO_SHORT` and verify sign-in returns `INVALID_EMAIL_OR_PASSWORD`
for a nonexistent account. Exercise email delivery and verified session
creation with a controlled inbox. If Cloudflare returns error 1101, look up
the Ray ID in Worker observability and inspect the exception before retrying.

### Offer a retained Work result

After the run-transfer schema is deployed, the operator can offer a completed,
settled turn with a retained reply. Preview the exact conversation and turn
with `POST /api/work-run-transfers/preview` using the deployment's operator
credential. Review the returned reply and its `source.replySHA256`.

Call `POST /api/work-run-transfers/offers` with the same
`sourceConversation` and `sourceTurnID`, the reviewed
`expectedReplySHA256`, a fresh UUID `requestID` and the intended
`recipientEmail`. Reuse that request ID if an acknowledgement is lost.
Give the returned claim link only to the intended recipient. They sign in
with their verified address and choose **Claim result**. If verification
opens a separate tab, they can return to the claim link.

Verify that a different account cannot open the offer and that the intended
recipient gets the same private result on retry. The destination record shows
the source turn ID, completion time and reply digest.

### Workspace default and GitHub access

A conversation without a repository binding uses the agent's default for a
new checkout. A blank default starts a general workspace. Changing defaults
does not rebind existing workspaces. `WORKSPACE_REPO` and `WORKSPACE_BRANCH`
supply initial deployment defaults. The examples below update global Settings.
Namespaced agents have separate Settings objects.

```sh
# repo-free default (the usual choice for a team-wide agent)
curl -X PUT https://<worker>/api/settings -H "authorization: Bearer $OPERATOR_TOKEN" \
  -H "content-type: application/json" -d '{"workspaceRepo":""}'

# or set the global default for new conversations
curl -X PUT https://<worker>/api/settings -H "authorization: Bearer $OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"workspaceRepo":"https://github.com/OWNER/REPO","workspaceBranch":"main"}'
```

A repository bound per conversation (`!repo`, `POST /api/conversations/:key/workspace/repository`)
may be **private**: the GitHub token stored at onboarding is attached to that one
clone as an HTTP header. It is never written into the checkout or `.git/config`,
and the agent's own Git commands stay unauthenticated, so repository-controlled
code cannot read it. Use the authorized publication operation below to push the
bound working branch.

### Prepare and recover a branch in Work

**Release compatibility.** The initial paired images predate exact starting
commits. Leave `WORKSPACE_PINNED_STARTS` unset until both image references
point at a verified compatible build and older warm containers are drained.
First run the [pinned restore check](#verify-a-pinned-repository-restore)
against the candidate and verify a fresh checkout on an isolated deployment.
Only then enable `WORKSPACE_PINNED_STARTS=true` in the Worker configuration.
Until enabled, Work offers base-branch checkout, an explicit pin returns 422
before storing a selection, and `/mcp/branches` stays unavailable even with
grants configured. Never remove a pin to retry. Before rolling back, account
for existing pinned conversations and keep a compatible image for their
recovery.

1. Sign in as the verified owner and open a fresh conversation. Choose
   **Set up a branch**. The optional form loads this agent's defaults.
   Another GitHub URL or base applies only here. Leave the form closed to
   send a normal request.
2. Keep the suggested working branch or choose a distinct name. For an exact
   start, enter a full nonzero 40- or 64-character hexadecimal commit reachable
   from the base. With no pin, the first checkout resolves the base branch.
3. Choose **Save branch**. The selection is immutable for the conversation.
   **Checkout pending** confirms that Work has the selection. Only an explicit
   request starts checkout. Choose **Check saved branch** after checkout to see
   the actual starting commit. Credentials, provider setup and publication are
   separate operations.
4. In another signed-in browser, search **Conversations** by working branch
   or conversation key and choose **Resume branch**. Two conversations may
   use the same name. Match the key, verify the repository, base and pin,
   then decide whether to send. Inactive registry entries are pruned after
   30 days. This retention applies to discovery, independently of backups.

A successful browser `PUT /api/conversations/:key/workspace/repository`
waits for the conversation binding and the scoped list entry. Alongside the
key and activity timestamp, Work lists only the working branch name and
binding ID. The operator list retains its original shape. Bearer repository
selection and passive reads leave the registry unchanged.

If the connection drops, keep the original tab open. Work records up to 20
unconfirmed selections in session storage per account and agent. These
survive a same-tab reload or navigation and disappear when the tab session
ends or storage is cleared. The tab retains no prompt or credential in this
record. If storage cannot accept another attempt, the form stops before PUT.

- Choose **Check saved branch**, or close the panel and use **Resume branch**.
  Work reads the original conversation. An exact match confirms the save.
  If the selection or its list entry is missing, **Retry saving branch**
  repeats only the original selection. It can repair a failed registry write.
- A different binding, branch or pin blocks requests. Review the actual
  selection. A 409 means the conversation cannot accept this selection.
  Open a new conversation in another tab to keep the original draft available.
- Check the agent binding and sign-in session for a 403. Until the selection
  is confirmed, requests and Daily runs are unavailable. Daily runs stay
  unavailable until checkout is verified.

### Publishing a bound branch

`GET /api/conversations/:tenant-namespaced-key/workspace/publish` returns the observable revision,
any pending request and the latest publication receipt. Work displays the exact
commit, tree and expected remote head in Review. Approve that selection before
sending it to `POST /api/conversations/:key/workspace/publish` with a new UUID.
Use JSON `null` for a verified absent remote branch.

```sh
curl -X POST https://<worker>/api/conversations/<tenant-namespaced-key>/workspace/publish \
  -H "authorization: Bearer $ABOITEAU_API_KEY" -H "content-type: application/json" \
  -d '{"requestID":"<uuid>","revision":{"bindingID":"<binding-uuid>","base":"<base-sha>","commit":"<reviewed-commit>","tree":"<reviewed-tree>","remoteHead":null},"title":"Optional title"}'
```

In an authorized Slack channel, copy the command from Review or use
`!publish <bindingID> <base> <commit> <tree> <remote-head|none> [title]`.
In a configured workspace thread, `!publish` displays the reviewed binding,
base, candidate commit/tree, checks and verification gaps, then freezes that
exact selection. Reply `!publish confirm <id>` in the same thread within ten
minutes to publish it as a draft pull request. A moved checkout or remote makes
the confirmation stale; refresh Review and preview again. Bare `!publish now`
does not publish. Confirmation is limited to the signed actor and Slack scope
that requested the preview. Up to eight previews can be active in a
conversation at once. A later preview preserves each earlier confirmation
until it expires.
The publication operation requires an idle, bound workspace and restores a
cold checkout when needed. It verifies the selected commit and tree and allows
only creation of the expected absent branch or a fast-forward from the expected
remote head. GitHub credentials stay in the controller during the push.

After an interrupted response, POST the same request ID to reconcile the
remote branch and pull request. Work offers an explicit retry. In Slack, use
`!publish status` and then `!publish retry <requestID>`. When the branch has
changed, refresh Review and inspect any reported partial effects before starting
a new publication.

Review evidence comments on the pull request are opt-in and off by default. A
workspace owner enables them in Settings → GitHub → Code and publish after
granting the fine-grained token `Issues: Read and write` or `Pull requests:
Read and write` in addition to `Contents: Read and write`. When disabled or
opted out, publication makes no evidence comment calls and reports
`evidence.state = "disabled"`. When enabled, a completed draft receives one
marked comment bound to the exact base, commit and tree with retained checks,
provenance, cleanup and explicit unverified gaps; a later head gets its own
comment and never inherits earlier results. Command arguments are redacted
(tokens, long opaque values, URL credentials/query/fragment, `KEY=value`
assignments, auth headers/schemes, and home, general POSIX, Windows or UNC
paths including spaced, quoted and flag/scheme/host-adjacent paths), mentions
are neutralised, and retained v1 records (including delivered records) are
redacted, bounded and migrated when loaded or resumed without extra GitHub
calls. Validated base/commit/tree, repository and refs render exact in the
comment header. The body
is bounded within 12,000 characters by dropping whole rows with an increased
omitted count while keeping markers, header and footer; oversized metadata
falls back to a minimal bounded summary. Re-publishing the same exact revision
under another request ID updates the same revision-bound comment, and retries
use the stored comment ID first (404/410 falls back) or a bounded exact-marker,
author-checked lookup so lost replies converge to one comment.

Evidence delivery is independent of the draft receipt: a missing comment
permission, GitHub rate limit, outage or timeout never rolls back, re-pushes or
re-opens the draft. Work, GET status and Slack report `disabled`, `pending`,
`delivered` or `failed` with a failure reason. 401/403/404 are
`permission_denied`; only 429 or 403 with rate-limit headers are
`rate_limited`; 5xx (including 503 with `Retry-After`) and timeouts are
`unavailable`. Retry explicitly with Work **Retry evidence**, the same
`POST .../workspace/publish` body `{"requestID":"<uuid>"}`, or Slack
`!publish retry <requestID>` while the publication and its evidence record
are retained; there is no automatic retry loop or backfill. After an owner
enables comments for a previously disabled publication, status reports pending
and Work offers **Retry evidence**. Opting out or replacing/disconnecting the
connection refuses pending/failed retries as disabled, while a historical
delivered comment summary remains visible without a GitHub call. Local
evidence keeps the newest eight records; GitHub comments remain until
repository owners edit or delete them.

The journal holds eight recent requests. Before replacing a completed or
stale entry, the controller saves its outcome and hashes of the request and
repository binding. Retrying the same ID alone or with the same reviewed
input returns that outcome. An archived retry does not push, create a draft,
or resend evidence. Changed input or a different binding returns a conflict.
This cannot recover outcomes discarded before the archive existed.

Pending requests keep their slots. If all eight are pending, or an outcome
cannot be saved, the controller refuses to start another publication.
After an uncertain draft creation, retries look for an open pull request
matching the original repository, branches and commit. If none is found,
the operation stays pending. This includes older requests without a verified
GitHub refusal. Check for a closed or merged pull request and reconcile any
partial effects. Once the matching pull request is open, retry the original ID.

If GitHub definitively refused the draft after the branch push was verified,
Work Review offers **End failed publication attempt**. An authorized API
caller can POST `{"requestID":"<original UUID>","resolveDraftRejection":true}`
to the same publication endpoint. The action verifies the original branch
head and checks for matching or competing pull requests. It recovers an exact
matching open draft when present. Otherwise, when the history is clear, it
ends the failed attempt and leaves the pushed branch in place. Refresh Review
and approve the exact revision before starting another publication. If the
branch or pull request history is unclear, the original attempt stays pending.

## Ticket intake (new GitHub issues)

A signed `issues.opened` delivery starts one triage turn in a conversation bound
to the repository. The webhook is bounded and deduplicated; the issue body is
data, never an instruction.

```sh
cf workers secrets update cf-opencode --name TICKET_INTAKE_WEBHOOK_KEY --text "$VALUE" --type secret_text
```

| Name | Kind | Purpose |
| --- | --- | --- |
| `TICKET_INTAKE_WEBHOOK_KEY` | secret, 32+ bytes | HMAC master; the per-repository secret is derived from it |
| `TICKET_INTAKE_REPOSITORY` | var | `https://github.com/owner/name`; the only repository accepted |
| `TICKET_INTAKE_CONVERSATION` | var | conversation key that owns the triage workspace (default `ticket-intake`) |
| `AGENT_TOOLS_ORIGIN` | var | public Worker origin, e.g. `https://<worker>` |
| `AGENT_TOOLS_CONVERSATIONS` | var | comma-separated keys that get `publish_issue_triage`, `commit_workspace`, and `post_code_chat` |
| `CODE_CHAT_CHANNEL` | var | Slack channel id (`C…`/`G…`) or name (`code-chat`) that receives every automation comment. Set to `C0CFT4X2NQG` for #code-chat in `teamnatelib` |

1. Create or reuse the conversation named by `TICKET_INTAKE_CONVERSATION` and bind
   it to the same repository (`PUT /api/conversations/:key/workspace/repository`).
2. Read the derived secret (never the master) with:

   ```sh
   TICKET_INTAKE_WEBHOOK_KEY="$TICKET_INTAKE_WEBHOOK_KEY" TICKET_INTAKE_REPOSITORY="$TICKET_INTAKE_REPOSITORY" \
     bun -e 'import { deriveTicketWebhookSecret } from "./src/ticket-intake-webhook"; console.log(await deriveTicketWebhookSecret(process.env.TICKET_INTAKE_WEBHOOK_KEY, process.env.TICKET_INTAKE_REPOSITORY))'
   ```

3. Register a repository webhook: payload URL
   `https://<worker>/api/webhooks/github/tickets`, content type `application/json`,
   secret from step 2, event **Issues** only.
4. Open a test issue and read the conversation status; a delivery that is already
   admitted returns the first turn instead of queueing a second.

The turn follows the repository's own triage instructions
(`.opencode/agents/issue-triage.md`) and writes `.issue-triage/triage.json`.
When `AGENT_TOOLS_CONVERSATIONS` names the conversation, the runtime adds
scoped tools:

- `publish_issue_triage` reads `.issue-triage/triage.json` and `.issue-triage/issue.json`,
  verifies every cited path against the workspace's base commit, writes the org
  `Priority` field, and posts or edits one marker comment.
- `commit_workspace` stages and commits **only the paths the agent lists**, with
  a message it supplies, on the conversation's branch. No amend, no `--all`, no
  pathspec expansion, and `.git`/`.env` are refused. It runs as the agent user
  and returns the exact local commit and tree for review.
- After the turn ends, open **Review** in Work and verify that the displayed
  commit and tree match the agent's handoff. An authorized reviewer can approve
  the exact reviewed revision and publish the draft there. The optional draft
  title and body in the authenticated publication API are limited to 200 and
  4,000 characters respectively.
- Older agent clients calling `/api/agent/publish` receive a review-required
  response before any external write.

All tool routes authenticate with a **scoped token derived from the container's
control token** (`ABOITEAU_TOOL_TOKEN`), forwarded only to the OpenCode process
when the conversation is listed in `AGENT_TOOLS_CONVERSATIONS`. It grants
`/api/agent/*` and nothing else; the control token, `OPERATOR_TOKEN`, and
tenant API keys never reach the agent's shell. Every published
triage comment is also posted to `CODE_CHAT_CHANNEL` (the marker is stripped and
Markdown becomes Slack mrkdwn); `post_code_chat` lets a sweep report there
directly. Invite the bot to `#code-chat` (`C0CFT4X2NQG`) first; without
membership Slack returns `not_in_channel` and delivery is skipped. The comment
renderer is a port of `scripts/issue-triage-lib.mjs` and stays byte-compatible
during cutover. Keep `.github/workflows/issue-triage.yml` until a test issue
produces the same comment from both writers, then delete the Action in the same
change as the cutover.

## Usage and budget

For an agent-scoped daily limit, the operator API token can read or update
`/api/tenants/{tenantID}/agents/{agentID}/budget`. Use `GET` to check the
current amount. A `PUT` accepts only `{"dailyBudgetUSD": 5}` with a number
from 0 through 100000. Zero disables enforcement. Verify both returned IDs.
This changes reservation admission for the whole agent, including branch
orders. It leaves existing runs and holds in place. Provider billing can
exceed the admitted amount. See [branch setup](../integrations/harness/README.md).

`GET /api/usage` returns measured actual spend (`costUSD`), active reservations
(`reservedUSD`), their conservative sum (`admittedUSD`), tokens and the configured budget:

```json
{"date":"2026-11-06","costUSD":0.42,"reservedUSD":0.10,"admittedUSD":0.52,"input":120000,"output":8000,"conversations":2,"budgetUSD":5}
```

`GET /api/usage` also includes an `exposure` block with `actualUSD`, `reservedUSD`,
`worstCaseReservedUSD`, `admittedUSD`, `overshootUSD` (0 when settled sources recorded hold
evidence without overshoot; null when no settled source recorded a hold or the exposure view is
unavailable), `overshootCount`, active hold counts (`holds.priced`/`holds.legacy`, including legacy
`usage:<date>:reserve:*` rows), pinned `priceVersions`, `unknown.acknowledgedCount`,
`guarantee` (`level: "admission-gate"` for the agent daily budget, `providerSideCap: "not-attested"`),
and the `catalogVersion`. It never turns `dailyBudgetUSD=0` into a limit. The generic daily budget
is an admission gate for trusted OpenCode turns, not a whole-turn or provider spending cap.
Broker-controlled fixed-model paths (provider channel, repository broker, objective response and
GitHub review) reserve a versioned catalog worst-case bound before dispatch; the memory shadow
filter takes a bounded auxiliary admission hold only when `DECISION_PROVIDER_PRICE` is configured,
otherwise model calls are disabled. An actual may exceed its hold: the full actual is recorded,
overshoot is shown where reservation evidence exists, and the next hold is refused if headroom is
insufficient. Unknown usage retains its hold; it is not zero or released by day rollover.
The tenant D1 USD ceiling remains a separate authority and is not changed by this view.

Add `?include=pricing` to get the provider channel's USD rates per million tokens alongside usage
and the read-only `pricing.priceCatalog` (`version` and entries with rates, token limits and
`priceVersion`). The optional `pricing.providerChannelPerMillionTokens` uses the same rate card as
settlement for the fixed model and brokered channels. It is null when those channels are disabled.
Other agent models use actual OpenCode usage reports. `pricing.plan` is null because there is no
subscription source. Reading prices grants no access and creates no reservation. Catalog refresh
and operator override storage are not yet exposed; built-in channel pricing is pinned in code and
GitHub review/decision pricing comes from their operator JSON configuration.

The Worker authenticates a browser session and resolves the selected workspace, agent and role
on each request before reading scoped usage or evaluating features. Signed webhooks, branch
grants, provider keys and operator requests keep their separate authentication.
An optional `WORKSPACE_FEATURE_FLAGS` JSON binding narrows the existing rollout. Omit the binding
to keep existing defaults. Once configured, the object maps exact tenant IDs to allowed features,
for example `{"tenant-a":{"pinnedStarts":true,"nameSuggestions":true}}`. Missing tenants,
missing keys and malformed values disable those optional operations. Only boolean `true` opts in.

- `pinnedStarts` also requires `WORKSPACE_PINNED_STARTS=true`. Disabling it prevents new exact
  commit selections. Authorized users can still inspect existing branches and cancel runs.
- `nameSuggestions` still requires an authorized owner, a supported model, a connected provider
  and available suggestion quota. Manual names remain available when suggestions are disabled.

At settlement, each conversation replays OpenCode's finite durable session
log. Individual step and auxiliary usage events supply the amount and original UTC
event date. Settings records each conversation/session/event identity once and
atomically updates its daily aggregate; an older report cannot lower a recorded
amount. Resetting a conversation or replacing its provider session leaves these
central records intact. The caller advances its replay cursor only after each
report is acknowledged. The current assistant's usage and a later execution-terminal
event must both be present before releasing the hold. An output-limit step can be
followed by more model work; it is not sufficient proof of completion. Missing
logs, missing usage or rejected reports pause settlement and retain the hold.
Metering works with polling when streaming is disabled.

`session.usage.updated` is a lifetime total that already includes title and
compaction costs. It is not added to the ledger. `costUSD` is recorded provider
usage; `reservedUSD` includes owned in-flight and unresolved legacy holds.
`admittedUSD` is their sum. Actuals are refreshed at settlement, so running work can
incur costs beyond its fixed hold. Provider-reported/catalog pricing is not a
billing reconciliation or a hard spend cap. The debug endpoint shows stream state
and event counts:

```sh
curl -s -H "authorization: Bearer $OPERATOR_TOKEN" \
  https://<worker>/api/conversations/<key>/debug
```

Set `dailyBudgetUSD` in settings (0 means unlimited: no daily admission cap —
active-turn holds still bound concurrent exposure). Admission atomically considers actual
spend and active holds; a budget denial returns `429` with code `budget_exceeded` and
spent/reserved/budget figures. Ledger is not a provider-side hard cap; configure any
provider account cap separately (not verified by Aboiteau). GitHub review reserves the
catalog-derived bound for at most 140,000 input tokens and 4,096 output tokens, checks the
request byte bound before dispatch, and treats usage above those caps as unknown while
retaining the hold. Capacity-queued work owns no budget hold until readiness and admission.
Reset or delete returns `409` while dispatched work or its usage remains unresolved;
reconcile the turn before retrying the destructive action. A timeout alone does not
prove that model work stopped.

**Reservation and reconciliation limits.** For new reservations, Settings pages
through usage and outstanding holds in one transaction. More than 1,000 rows
can contribute to admission. An incomplete scan refuses the reservation with
HTTP `503` and `reservation_unavailable`. A budget denial still returns `429`.

The Settings snapshot for cutover, cancellation and operator reconciliation
allows up to 999 matching `usage:` entries per conversation. These include
retained daily amounts and legacy holds of any age. Other conversations and
the separately read `reservation:` hold consume no slots. On the 1,000th
matching entry or an incomplete read, Settings returns HTTP `503` with
`USAGE_LEDGER_UNAVAILABLE`. Preserve holds, receipts and balances. Investigate
the read failure or escalate the capacity limit before requesting a fresh
preview. Never delete evidence to make the snapshot fit.

**Foreground accounting policy.** OpenCode starts with fixed runtime config
`compaction.background: false` and `agents.title.disabled: true`.
Foreground automatic compaction remains available. Request-derived session titles
still work. The Worker requires the controller's `foreground-usage-v1` process
generation proof and validates effective provider config before caching readiness;
an old image or managed config that re-enables detached billing cannot silently
pass that check. Policy rejection must not recycle active work. Reset/delete drain
usage and refuse cleanup while the provider execution remains unresolved.

**Legacy cutover.** Nonzero aggregate-only rows have no event identities. Until
explicit cutover, mixed source writes and new admission for affected conversations
are blocked; other conversations and zero legacy rows remain usable. Do not clear
money or holds, or disable the budget, to bypass this boundary.

The authenticated preview endpoint reads balances, holds, local lifecycle, effective
runtime policy and the provider log boundary:

```sh
curl -s -H "authorization: Bearer $OPERATOR_TOKEN" \
  https://<worker>/api/conversations/<key>/accounting/cutover
```

It changes no accounting records, replay cursor, hold or dispatch state. Readiness
may start infrastructure. Review `canApply`, `blockers`, the proposed opening
balances and `historicalUsageUnreconciled`. Active/queued work, any unresolved hold,
missing/unsafe runtime proof, incomplete execution/log evidence or a provider log
behind the recorded cursor blocks apply.

After reviewing an applicable preview, submit its exact `planID`:

```sh
curl -s -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" \
  -X POST https://<worker>/api/conversations/<key>/accounting/cutover \
  -d '{"expectedPlanID":"<64-character planID from preview>"}'
```

Apply rechecks the plan under admission/accounting locks and commits the central
receipt and opening balances atomically. Changed evidence returns `409` without
conversion. Repeating the same plan returns the same receipt. All old recorded
amounts stay unchanged; historical provider bills are **not reconstructed**. The
receipt marks this explicitly, and today's usage exposes
`historicalUsageUnreconciled` when it includes an opening balance.

The original session's events through the recorded watermark are covered by that
opening boundary. Later events add once. Reports must carry the current receipt's
ordering ID; delayed old writers cannot overwrite it. Reset or replacement sessions
recover the ID from Settings while applying the sequence cutoff only to its original
session. A crash after central commit cannot lose the receipt.

No production cutover has been run. Deploy the Worker and matching policy-enabled
image together only after old writers/work are quiesced and the real-container
compatibility checks pass. Existing unresolved holds still require F2 reconciliation;
cutover never releases them. These checks do not make arbitrary repository code or
external integrations part of the metered provider execution.

Source records and aggregates share 30-day retention; expired reports cannot
recreate pruned spend. The cutover receipt survives daily pruning. This operational
ledger is not a historical billing archive.

**Backout:** quiesce admission and reporting before changing the accounting writer;
preserve source records, daily aggregates, cutover receipts, retirement markers and
unresolved holds together. An older
aggregate-only Settings implementation does not honor source-aware rows and can
overwrite them. Keep the source-aware writer or deploy a forward fix until a
verified conversion/backout procedure exists; reverting application code alone is
not a safe accounting rollback.

## Held-turn recovery

The recovery API is for the existing trusted operator. Inspect a conversation before
requesting an action:

```sh
curl -s -H "authorization: Bearer $OPERATOR_TOKEN" \
  https://<worker>/api/conversations/<key>/recovery
```

The response includes `kind`, `actions`, `blockers`, the current `snapshotID`, local
ownership, central holds and any retirement receipt. Cached execution/usage fields
are labelled `last_observed_not_fresh_provider_proof`. Inspection does not start a
provider, send a prompt, update the registry or change accounting, alarms or cursors.
An authority failure produces a blocked view; absence of readable evidence is not
proof that no hold or charge exists.

Use only an action listed in `actions`, with the exact snapshot just inspected:

```sh
curl -s -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" \
  -X POST https://<worker>/api/conversations/<key>/recovery \
  -d '{"action":"cancel_before_dispatch","expectedSnapshotID":"<snapshotID>"}'
```

`cancel_before_dispatch` is available only for a strictly never-dispatched local
proposal, with no queued/live work or unfinished cached execution and matching or
absent central ownership. Settings atomically retires the captured ID and removes
its matching hold. Conversation clears its proposal only after that decision is
acknowledged. Recorded spend and cutover/opening-balance data are preserved. A lost
acknowledgement or crash before local clearing can be retried after inspecting again.

For a dispatched turn, the permitted action is `retry`:

```sh
curl -s -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" \
  -X POST https://<worker>/api/conversations/<key>/recovery \
  -d '{"action":"retry","expectedSnapshotID":"<snapshotID>"}'
```

`202` means the existing recovery alarm was scheduled. The request sends no prompt
and releases no hold itself. Poll inspection afterward: fresh provider evidence,
acknowledged usage and execution completion are still required by normal settlement.
A queued follow-up can advance only after the held turn safely settles.

### When `retry` cannot help: the recovery ladder

A wedged runtime refuses the later rungs too, one at a time. Work down the ladder
and stop at the first action the inspection offers; each rung releases one lock:

| # | Action | Use when | What it does | What it costs |
|---|---|---|---|---|
| 1 | `retry` | dispatched, runtime healthy | re-schedules settlement | nothing |
| 2 | `cancel_before_dispatch` | never dispatched | retires the proposal and its hold | nothing |
| 3 | `force_stop` | dispatched and *past its deadline* | destroys the container, releases the lease | the slot only |
| 4 | `abandon` | still wedged after 3, or `kind: orphaned` | 3, plus retires the reservation, fails the turn, clears its prompts, returns to idle | that turn; reservations are released, not asserted as measured |
| 5 | `DELETE /api/conversations/<key>` | idle after 4 | drops state and archives | the conversation |

`force_stop` and `abandon` are offered only for a dispatched turn past
`TURN_TIMEOUT_MS` (30 min), so a healthy turn never shows them.

Most of these states now close themselves. The guarantee each automatic rule gives,
and the regression that enforces it, is listed in the
[recovery acceptance matrix](design/recovery-acceptance.md); reach for the ladder
when a row there is not the shape you are looking at.

If `DELETE` reports `usage replay failed: Session not found`, that is cleanup
confirming there is nothing to replay; it now proceeds and records
`usage.replay.missing_session`. If it reports `conversation has unresolved work`,
inspect again: a leftover permission prompt whose turn is gone classifies as
`orphaned` and `abandon` clears it.

A turn whose runtime has lost its session settles itself: `turn:observe` detects
`Session not found`, fails the turn, clears that session's prompts, stops the
container, releases the lease and stops retrying. Without that it re-prepared a
container, failed the same way and renewed the lease forever. A *dispatched*
reservation is retained, because the provider may have billed a turn whose usage
can no longer be read: the conversation reports
`settlementError: runtime no longer knows this session; reservation retained for
operator reconciliation`, and `retry`, `force_stop` or `abandon` stay an operator
decision. The turn is then closed: a later wake (a lease renewal is enough) does
not re-arm the observation, so the conversation stops costing container slots
until an operator acts. A failed observation that owns no turn at all is never
rescheduled. A lease renewal also reconciles a phase that owns nothing: a queued
phase with an empty queue can never be admitted, so it returns to idle, and
`idle.deferred` names the phase (`not_idle_queued`, `not_idle_admitting`, …)
instead of a bare `not_idle_phase`.

A dispatched turn whose provider outcome never appears is closed once it is an
hour past dispatch (`settlement_expired`): phase `idle`, container free, prompts
cleared, and the reservation retained. Nothing polls it afterwards. `retry`
re-observes it, `abandon` retires the reservation, `force_stop` only reclaims the
runtime. Before this ceiling such a turn polled forever, and an agent that could
not answer a single read pinned the slot with it.

Some older conversations are keyed by the durable object id they were given
(`idFromName(...).toString()`). `agents/lifecycle` refuses to serve a fetch for an
object without `ctx.id.name`, so `/recovery`, `/state`, `abandon` and `DELETE`
reach a *different, empty* object with the same name and report success while the
original keeps running. Those conversations are closed only by their own alarms;
there is no operator path to them. Never read `{"ok":true}` from a delete as proof
that an id-keyed conversation stopped — confirm from telemetry
(`container.started`, `container.recycled`) instead.

2026-11-19 reference: two conversations sat dispatched for 406 minutes. `retry`
re-failed, `cancel` returned "interrupt outcome is unknown", reconciliation could
not prove quiescence, and `delete` refused. Reaching `delivered` needed rungs 3, 4
and 5 plus a fix at each step — which is the tell that these guards assume a
runtime that can always answer.

Changed snapshots or unavailable actions return `409`; inspect again instead of
reusing stale evidence. Malformed/unsupported action bodies return `400`. There is
no force flag, arbitrary hold-ID selector or amount override. Live admission or
polling can temporarily block an action.

Legacy holds, orphaned central holds, conflicting owners/dates and unsupported
records remain retained with no cancellation action. Unknown usage, an active
provider, unreadable logs or rollback cannot be turned into zero spend. External
billing/stop-evidence import and comprehensive legacy/manual reconciliation remain
outside this scoped API. Preserve the evidence and investigate the reported blocker.

Every acknowledged release/cancellation records a permanent retirement marker.
A late acquisition of that ID is rejected, even after midnight, daily pruning or a
local reset. Same-operation retries return the original receipt; its `released`
value describes that original decision. Markers have no TTL because the protocol
does not impose a provable maximum request lifetime. Account for their storage
growth. Back up and preserve them with holds, receipts and source records; rolling
back to a writer that ignores retirement can recreate holds.

No live recovery action, deployment or production cutover has been performed by
the local implementation work. Release/acquisition handling must roll out together
after the existing staging/container checks.

### Missing evented proof

`AccountingPolicyError: evented canary runtime did not confirm persistent events`
means the container answered `/start` with `accountingPolicy` and an OpenCode
generation but without `eventPersistence: true`. A queued message retries five
times, then replies `Couldn't start the session`; the conversation stays bound to
the evented image and repeats the refusal on every later message.

Every control-server build that can return `accountingPolicy` also reports
`eventPersistence` on a successful start, because `startOpencode()` sets it after
`/api/info` readiness. A missing field therefore means the process that answered
is not the expected control server. Check, in order:

1. `container.proof.missing_event_persistence` logs the `configuredEventedImage`
   and the `proofFields` that did arrive. A proof without `eventPersistence` but
   with `accountingPolicy` is a version skew, not a transient failure.
2. The pinned `containers[].images.evented` digest in `wrangler.jsonc` — rebuild
   and re-pin it from the deployed commit. A hand-built or stale digest is the
   usual cause.
3. `CONTAINER_URL` as a Worker secret. When it is set, the control server is an
   external process and can answer from a different build than the pinned image.

Nothing in Slack clears this: `!stop` interrupts the turn but settlement still
needs the runtime, and the recovery API's `retry` releases no hold. Fix the image
or the endpoint, then let the held turn settle before resending.

## Metrics

`GET /api/metrics` returns today's counters, incremented by the conversation DOs:

```json
{"date":"2026-11-06","metrics":{"turn.settled":8,"checkpoint.saved":8,"queue.enqueued":1,"container.recycled":1}}
```

Counters: `turn.settled`, `turn.failed`, `turn.timedout`, `checkpoint.saved`,
`settlement.paused`, `slack.form.failed`,
`checkpoint.skipped`, `checkpoint.failed`, `queue.enqueued`, `queue.drained`,
`queue.failed`, `admission.failed`, `container.recycled`. Pass `?date=YYYY-MM-DD`
for another UTC day.

## Deleting a conversation

```sh
curl -X DELETE https://<worker>/api/conversations/<tenant-namespaced-key> \
  -H "authorization: Bearer $ABOITEAU_API_KEY"
```

Removes every checkpoint version, the legacy archive and the DO state, and stops
the container. It returns `409` instead if dispatched work or usage is unresolved;
reconcile that turn first. The next message on a successfully deleted key starts
from scratch (seeded from the account state).

## Concurrency and warmth

Container concurrency is governed by the tenant/account quota authority in
D1 (`migrations/0005_tenancy_quota.sql` and `0006_quota_integration.sql`),
not by a Settings object-local lease map: agent ceiling, tenant total, and the
account safety cap are enforced atomically in one conditional statement. The
agent `maxContainers` preference remains a Settings value, but the authoritative
ceilings are the `tenant_quota_policies` and optional `agent_quota_policies`
rows; missing policy rows fail closed with `503 quota_unavailable`. A
conversation that cannot get a 10-minute lease receives a typed `429`
(`code: "quota_exceeded"`, named `quota.limit`/`quota.scope` and
`Retry-After`) or queues and re-evaluates at dequeue with visible blocked state.
`GET /api/leases` shows the account cap and active leases across tenants;
`GET /api/limits` and `GET /api/usage` expose named limits. See
[tenant quotas runbook](runbooks/tenancy-quota.md) for the cutover, policy rows,
refusal contract, storage accounting, and note that the USD ceiling is an
admission gate rather than a hard provider spend cap.

Leases are refreshed on every request and on every turn poll, released on
recycle/reset/delete and when a container fails to start, or they expire after
10 minutes; renewal re-checks live caps and stops through the confirmed-stop
path when headroom is lost. The operator onboarding container is exempt from
the lease cap. Browser setup uses the agent’s Settings object and needs no
container.

Containers stay warm for `IDLE_CLOSE_SECONDS` after a conversation goes quiet
(production: 300 s; code default: 30 s), so quick follow-up turns skip the cold
start. The platform's 10-minute inactivity timeout is only a backstop. Raise it
for latency, lower it for idle cost, and remember that a warm container holds one
of the `maxContainers` lease slots.

## Alerts

A cron trigger runs every 15 minutes and compares today's counters and spend
against the last values reported:

| Alert | Trigger |
|---|---|
| `capacity.rejected` | container cap hit |
| `turn.failed`, `turn.timedout` | failed or abandoned turns |
| `settlement.paused` | first entry into a paused settlement; inspect the conversation's `settlementError` and retained hold |
| `settlement.expired` | a turn was closed an hour after dispatch with its spend unmeasured; `retry` re-observes, `abandon` retires the reservation |
| `pump.latch_expired` | an observation stopped answering and its latch had to expire; inspect for a wedged runtime |
| `turn.session_missing` | a turn was closed because the runtime lost its session (self-heal, notice) |
| `turn.session_missing.runtime_retained` | the same, but the container could not be stopped (escalation) |
| `container.recycled` | a container was recycled after consecutive client failures (notice; a rising rate means a wedged runtime) |
| `slack.form.failed` | question-card delivery failed; check bot scopes/channel access; retries back off from 5 seconds to 5 minutes while the turn is active |
| `checkpoint.failed`, `snapshot.failed` | durability failures |
| `budget` | daily spend reaches 80% of `dailyBudgetUSD` |

Each new value is reported once per UTC day (high-water marks in the Settings
DO). Alerts are stored and exposed:

```sh
curl -H "authorization: Bearer $OPERATOR_TOKEN" https://<worker>/api/alerts
curl -X POST -H "authorization: Bearer $OPERATOR_TOKEN" https://<worker>/api/alerts/check
```

When `SLACK_BOT_TOKEN` and `ALERT_CHANNEL` are set, new alerts are also posted
to Slack. Without them they are stored only.

Routing is by severity, not by convenience. Alerts that need a person —
timed-out turns, paused or expired settlements, an expired pump latch, a
lost-session turn whose container would not stop, failed checkpoints, failed
snapshots, undelivered questions, budget pressure — go to `ESCALATION_CHANNEL`
and nowhere else, with a `:rotating_light:` prefix. Routine notices (capacity rejections,
failed turns) stay on `ALERT_CHANNEL` with `:warning:`. If `ESCALATION_CHANNEL`
is unset, escalations fall back to `ALERT_CHANNEL` rather than being dropped: a
human-needed signal must never route to nowhere. Keep the escalation channel one
that is actually watched; the 2026-11-19 incident alerted for six hours in a
busy channel before anyone acted.

## Conversations

Durable Objects cannot be listed, so the Worker records every key it touches in
the Settings DO:

```sh
curl -H "authorization: Bearer $ABOITEAU_API_KEY" https://<worker>/api/conversations
# {"conversations":[{"key":"tenant:default:agent:default:snap-recycle","lastSeenAt":1794020851333}]}
```

Requests are limited to the tenant-namespaced keys inside the API key's scope.

Keys are ordered by last activity. Deleting a conversation also removes its
registry entry.

## Tracing and OpenTelemetry

Workers tracing is enabled in `wrangler.jsonc` (`observability.traces`, 100%
head sampling) so every invocation, binding call, fetch and Durable Object hop
is traced with no SDK. Custom spans mark the harness's own work:

| Span | Covers |
|---|---|
| `container.start` | container start, with `container.start_mode` (`snapshot`/`image`) |
| `container.snapshot` | snapshot capture, with `snapshot.bytes` |
| `conversation.checkpoint` | archive + R2 upload, with `checkpoint.bytes` |
| `conversation.settle` | end-of-turn delivery, with failure and duration |

`GET /api/health` returns the current `traceId`, so a response can be matched to
its trace. Traces are visible in the dashboard (7-day retention).

To export to an OTLP destination (Honeycomb, Grafana Cloud, Axiom, ...), create
the destination in the Cloudflare dashboard, then add its name:

```jsonc
"observability": {
  "traces": { "enabled": true, "destinations": ["my-destination"], "persist": false }
}
```

`persist: false` keeps traces only in the external destination. Note that custom
metrics are still the harness's own (`GET /api/metrics`); Workers custom metrics
cannot be exported over OTLP.

## Lifecycle phases

| Phase | Meaning | What to check |
|---|---|---|
| `idle` | No active turn | — |
| `admitting` | Session/prompt being created | If stuck, the next alarm resets it (stale admission) |
| `running` | Prompt sent, waiting for settle | SSE stream, container logs |
| `settling` | Reply delivered, checkpoint in progress | R2, `checkpoint.failed` events |
| `queued` | Waiting for container capacity; no budget hold until readiness | `queued.attempts`, alarm backoff |

## Common failures

| Symptom | Cause | Action |
|---|---|---|
| `{"ok":true,"queued":true,"error":"container port 4001 did not become ready"}` | No image has been built/rolled out | Connect Workers Builds, push to `main` |
| `503 {"error":"OPERATOR_TOKEN is not configured","code":"operator_token_not_configured"}` | Operator secret missing | `cf workers secrets update cf-opencode --name OPERATOR_TOKEN --text "$VALUE" --type secret_text` |
| `503 {"error":"tenant API keys are unavailable","code":"api_keys_unavailable"}` | `TENANCY` D1 binding missing/unavailable or 0004 migration absent | Repair D1 binding/migration; fail-closed by design |
| `403 {"code":"operator_token_not_allowed"}` | Operator token used on a tenant Work/conversation route (including unprefixed legacy keys) or `/mcp` | Use a tenant API key (`ABOITEAU_API_KEY`) with a tenant-namespaced conversation key for tenant routes |
| `401 unauthorized` / `invalid_api_key` | Wrong, revoked, expired or malformed bearer | Operator routes: `OPERATOR_TOKEN`; tenant routes: mint/rotate a tenant key |
| Slack `401 invalid signature` | Wrong signing secret, or a proxy rewriting the body | Re-check the secret and request URL |
| `202 queued` repeatedly, then an SSE `error` | Container capacity or a broken image | Check `queue.failed`, container logs |
| `error: workspace checkpoint failed` | R2/tar failure | Check R2 binding and disk; the turn is not durable |
| SSE `error` with `Model unavailable: <ref>` | Provider has no credential for that model | Ask the operator to check credentials for the agent, or choose another model in `/settings/` |
| SSE `error` with `Insufficient account funds` (402) | Provider account out of credit | Top up the provider account; turns keep failing until then |
| A turn ends with no reply and no error | Should not happen: failed steps now carry their error | Check `lastTurnError` and `GET /api/conversations/:key/debug/messages` |
| `VAULT_MASTER_KEY is not configured` | Missing secret | `wrangler secret put VAULT_MASTER_KEY` (64 hex chars) |
| `Stored secret uses the pre-v2 ciphertext format` | The record predates the current vault format | Have the operator replace the credential in the affected scope. The old record cannot be decrypted |
| `GitHub OAuth is not configured` | OAuth App secrets missing | Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` |
| `workspace clone failed … Could not resolve host` | Checkout destination blocked or unavailable | Check the active Internet policy, provider access and Git hostname before retrying. Preserve restrictions. |
| Slack replies duplicated | At-least-once delivery after a failed post | Expected on failure; check for 429s |

## Logs and metrics

`logEvent` writes one JSON line per event. Useful events:

| Event | Fields |
|---|---|
| `turn.settled` | `durationMs`, `queued` |
| `turn.failed` / `turn.timedout` | `durationMs`, `error` |
| `credential.read.failed` | `key`, `status`, `reason` — a stored credential could not be decrypted |
| `container.ready` | `durationMs` |
| `queue.enqueued` / `queue.drained` / `queue.failed` | `transport`, `attempts` |
| `checkpoint.saved` / `checkpoint.skipped` / `checkpoint.failed` | `bytes` |
| `checkpoint.retry` / `checkpoint.recovered` / `checkpoint.abandoned` | `attempts` |
| `admission.failed` / `admission.stale` / `settlement.stale` | `transport`, `durationMs` |
| `container.proof.missing_event_persistence` | `proofFields`, `configuredEventedImage` |
| `container.recycled` | — |

```sh
bunx wrangler tail --format pretty
# dashboard → Workers Logs → filter on the event name
```

## Rollback

After a workspace saves Off or Filtered, never mix traffic with or roll back
to a Worker predating #311. Older Workers start unrestricted containers and
can discard the policy on settings writes. Keep a compatible Worker or fix
forward. Apply the same rule to Slack access restrictions once configured.

```sh
bunx wrangler rollback --message "rollback"
```

Worker rollback does not revert the container image. If a bad image is the cause, roll the image
forward (a new build) or redeploy the previous Worker version with `--containers-rollout=none` and
restore checkpoints from R2. Split checkpoint keys are
`workspaces/<id>/workspace-<timestamp>.tar.gz` and
`workspaces/<id>/state-<timestamp>.tar.gz`. The newest five of each recognized class
are kept, together with every object referenced by the current manifest or recorded
legacy checkpoint key; unknown names are left untouched.

## Budget reservation cutover and backout

This is a quiesced procedure only; no production migration or cutover has been performed. Before
changing readers/writers, pause new admissions through both HTTP and Slack. Reconcile obtainable
actual usage and confirm dispatched work has stopped; keep unresolved legacy holds visible. Do not
run mixed old and new writers during the transition. A timeout does not prove that work was
cancelled. Before rolling back to a reader that does not understand owned reservations, resolve
new holds first or keep admissions paused until the compatible reader is restored. There is no
automatic hold migration tool.

## Data

- R2 bucket `cf-opencode-checkpoints` — split workspace/state checkpoint versions under `workspaces/<id>/`, newest five per class plus active references kept. The archive is produced without stopping OpenCode: the live SQLite database is copied with `.backup` and substituted into the tar, so a checkpoint costs a copy and a compress, not a server restart.
- Container snapshots — a fast restore cache for the image that created them. They are image-bound, have a 30-day TTL and no delete API. Explicit `/recycle` checkpoints to R2, clears the old image's stored snapshot handle, and destroys the container so the next start uses the current image; ordinary per-turn durability stays with the R2 archive.
- Container workspace — ephemeral; restored from R2 on cold start.


Every encrypted archive records `keyId`, a fingerprint of the master secret that
sealed it, so the key can be rotated without orphaning retained checkpoints.

### Rotating the archive key

1. Set `VAULT_MASTER_KEY_PREVIOUS` to the current `VAULT_MASTER_KEY`.
2. Set `VAULT_MASTER_KEY` to the new secret (64 hex characters).
3. Deploy. New archives are written with the new key id; retained ones still read
   through the previous entry.
4. Once every conversation has checkpointed under the new key — or the checkpoint
   retention window has passed — clear `VAULT_MASTER_KEY_PREVIOUS`.

Never retire the previous key while a retained archive still names it: reading one
fails with `archive key <id> is not configured; set VAULT_MASTER_KEY_PREVIOUS to
the secret that wrote it`. Archives written before key ids carry none; with a
single secret they read normally, with two they are refused rather than guessed,
so rotate only after the conversations have checkpointed once under this build.

Start path: try the stored snapshot, and on any failure log `snapshot.stale`, delete the handle, start from the image, then restore the newest R2 archive. Counters: `snapshot.restored`, `snapshot.stale`, `snapshot.failed`. To exercise the fallback without an image change, poison the handle and take a turn:

```sh
curl -X POST -H "authorization: Bearer $OPERATOR_TOKEN" https://<worker>/api/conversations/<key>/debug/snapshot/invalidate
# Requires ABOITEAU_API_KEY (tenant key) for the tenant-namespaced KEY and OPERATOR_TOKEN for debug/metrics.
./scripts/check-snapshot-fallback.sh    # turn -> recycle -> poison -> turn
```

The poisoned handle still reports `snapshot: true` (a handle exists); after the
next turn the log shows `snapshot.stale`, `snapshot.stale` increments, the handle
is cleared, and `startMode` is `image`.

For a turn that failed without an obvious cause, read the raw session context:

```sh
curl -H "authorization: Bearer $OPERATOR_TOKEN" https://<worker>/api/conversations/<key>/debug/messages
```
- DO SQLite — conversation state, event log (last 200), pending permissions, checkpoint size and retry state.
- Settings DO — per-day metrics, alert high-water marks and history, usage ledger entries, leases and the conversation registry. Per-day keys and registry entries older than 30 days are pruned by the alert check.
- Deleting a conversation's checkpoint is safe only when no turn is running.

A checkpoint that fails is retried from the alarm up to three times (`checkpoint.retry` / `checkpoint.recovered` / `checkpoint.abandoned`). `checkpointSize` on the conversation state reports the last successful archive size.

## Known limitations

- Single container application on the `durable_object` scheduling policy. There is no per-application `max_instances`; account limits bound concurrency, so keep message throughput in mind.
- Instance size is chosen at start: 1 vCPU, 2 GiB memory, 8 GB disk (custom
  shape). The optional Worker variable `CONTAINER_INSTANCE_PROFILE` can select
  `custom-1cpu-2gib` (default), `custom-1cpu-3gib`, `standard-1`, or `standard-2`;
  unsupported values fail closed. OpenCode boot is CPU-bound; the old
  `standard-1` 0.5 vCPU shape was the measured cold-start bottleneck. Use the
  3 GiB profile if a real repo's LSP or plugins OOM.
- Snapshots are a fast restore cache only: they are bound to the image they were taken from, have a 30-day TTL refreshed on restore, and are not portable across deploys. The R2 tar archive remains the source of truth.
- `.stow` (the local S3 view) and `.state/cache` are excluded from checkpoints: files survive a restore, cached/provider state is rebuilt.
- A crash mid-turn loses that turn (the checkpoint is written after settle).
- Shared admin token; no tenants yet.

### Invite and remove workspace collaborators

A workspace is a tenant. It can have multiple agents and no Slack connection.
Select the workspace in Settings, then People. The owner manages admins and
members. Admins can manage members and configure agent settings and existing
Slack connections. Members can use Work and view usage across all current
and future agents in the workspace. Invite only people trusted with the
history and with code execution using those agents’ runtime credentials.
Keep sole-owner operations such as renaming and managing admins with the owner.

Share a private invitation link directly with the intended recipient. The
link expires in seven days. No email is sent. A verified matching account
must review and accept, then explicitly select the workspace and agent.
Sign-ins still start at the personal default. A role change or removal
invalidates an existing selection on the next authorized request. Removal
also cancels pending invitations issued by that member. Review any separate
legacy grant and rotate exposed credentials if required. Removing a member
does not cancel accepted work or recover copied data.

For an ownerless workspace only, the operator can use API authorization on
`/api/tenants/<tenantID>/workspace/members` (GET) and the sibling
`/invitations` (POST with `expectedRevision`, verified recipient `email`,
and `role` set to `admin`). Share the one-time receipt as a browser fragment
`/settings/#invite=<workspaceID>.<invitationID>.<token>`. Keep the full
receipt out of logs. Re-read membership before retrying an uncertain write.
DELETE invitations with the current revision and `invitationID`, or DELETE
members with the current revision and `userID`. Both use `expectedRevision`.
This does not reassign ownership or create an implicit Slack identity.

### Restrict an optional Slack connection

Owners and admins choose eligible bound channels in Settings. Before the
first save, existing bindings retain their admission behavior. Verify the
bot can read membership for every selected channel first. Saving pins the
selected bindings and makes live membership verification mandatory before
dispatch. Select members, explicit Slack user IDs, or disable the connection.
Direct messages require individually bound and selected DM IDs. New and
replaced bindings need explicit inclusion after setup. Inviting the bot alone
never provisions a binding in strict mode. Keep strict tenancy enabled.

Slack signatures, deployment allowlists and binding checks remain mandatory.
Membership lookup failures block new work. Selection controls inbound starts,
steering, approvals and workspace access links. Review outbound scheduled
notifications separately. Changing channel access does not change workspace
membership, channel mappings or an already accepted task.

### Switch between a personal and shared Slack agent

Every new browser session starts on its verified personal default. An
authorized user can explicitly switch between it and the shared Slack agent
from Settings or Work. This changes the current browser session, including
its other tabs. Save draft settings or complete any pending provider action
first. Other tabs must re-read the active scope. Never replay a rejected
write after a switch. Personal result claims stay personal.

This compatibility grant preserves browser access within the shared agent,
including its existing scoped history, settings, provider connections and
ongoing work in both bound channels. It provides no authority over unrelated
tenants, unnamed legacy history, membership, Slack policy or the global operator surface. Treat
everyone with access to this workspace as trusted to run code that can use
its credentials. Existing provider values are never displayed.

An operator using API authorization can inspect
`/api/tenants/default/agents/default/browser-access`. Only this unowned Slack
target is eligible. Verify the recipient’s sole personal default, verified
account, exact Slack team and expected channel mappings independently before
writing. Compare the ordered channel digest and count with the GET receipt.
On an empty grant only, PUT `expectedRevision`, `tenantID`, `agentID` (both
personal), `userID`, `email`, `slackTeamID` and `channelHash` in a JSON body.
Protect these identifiers. Never put them or a bearer token in a URL, log,
commit or shell history. If the response is lost, inspect the receipt before
retrying. Existing grants cannot be overwritten.

To withdraw access, DELETE with only the last confirmed `expectedRevision`.
Verify the new receipt has no active grant. Revocation prevents subsequent
access. It does not cancel accepted work, undo changes, or remove previous
copies of data. An invalidated grant leaves the selected scope unavailable
until the user explicitly switches back. No tenant reassignment, channel
rebinding, storage migration or provider-key copy is involved.

### Set workspace Internet access

Open **Settings → Limits & rules → Internet access** for the active agent.
The selected mode also applies to its scheduled and Slack work. A saved mode
is the policy requested for the next sandbox start. Existing running work
can keep its previous access until a successful checkpoint and restart. A
more restrictive Filtered policy can also stop requests sooner because the
interceptor rechecks the current policy. Save and reload to confirm the
requested mode. A failed safety check prevents the next workload.
The [December 12 hosted test](evidence/workspace-internet-2026-12-12.md)
records the exact image and clients checked across policy changes and restarts.

| Mode | Effect inside a workspace |
|---|---|
| On | Retain existing Internet access, subject to deployment and operator restrictions. |
| Off | Start without Internet access. Model calls and Git fetches inside the sandbox cannot reach external services. |
| Regex filtered | Start without general Internet access and allow matching HTTP and HTTPS requests only on ports 80 and 443. Include provider and repository hosts as needed. |

Use one whole-host pattern per line, up to 32 lines of 200 ASCII characters.
Match a literal dot with `\.`. For example, `api\.example\.com` matches
one host and `[a-z0-9-]+\.example\.com` matches one subdomain. The matcher
accepts character classes and ranges, wildcard dots, single-token
quantifiers `*`, `+` and `?`, top-level alternation, and optional outer
anchors. Comparisons ignore case. The preview checks the local draft. It
does not send traffic, inspect paths, or prove a network connection.

The API operator may GET or PUT
`/api/tenants/{tenantID}/agents/{agentID}/internet`. A PUT includes
`expectedVersion` and `internetBounds`. The owner preference uses the same
object shape under `internet` in the normal versioned preference save.
The object contains `mode` (`on`, `off`, or `filtered`) and `hosts` (a
pattern array, empty for On and Off). Either layer can block a request.
Owner saves cannot change the operator layer.

[Cloudflare container outbound controls](https://developers.cloudflare.com/containers/configuration/outbound-traffic/)
disable direct networking and public DNS lookups for restricted starts.
Filtered mode uses placeholder DNS answers, rechecks redirects at each
destination and forwards allowed requests using the public Worker fetch
path. IP literals, single-label names and reserved local names are rejected.
SSH and arbitrary TCP/UDP are unavailable. Some clients use independent
trust stores and may reject the temporary Cloudflare HTTPS certificate.
Before wider use, verify application-specific certificate trust, Git and
provider connectivity on an isolated hosted canary. Restricted modes refuse
unsupported sandbox transports. Worker control-plane calls and the separate
Settings account for provider discovery and sign-in stay outside the
workspace Internet policy.
