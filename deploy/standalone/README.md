# Private Linux service contract (#475)

The [Linux installer](../../scripts/standalone-install/build.ts) packages a
private **rehearsal** profile. It can install, reopen SQLite state, upgrade
and roll back without a Cloudflare account or service. The default profile
supports health, maintenance and a synthetic rate-limit check. The loopback
rehearsal adds a synthetic conversation for authenticated HTTP, event streams
and restart checks. It has no live tenants, model provider or executor.

In loopback mode the installed process admits one keyed turn through Settings.
Between processes the rehearsal checks its unresolved hold, indexed observation
and mock prompt count. It replays the request after restart and on a private
copy of the stopped SQLite database with fresh fixture credentials. The harness
refuses to launch a replay on inconsistent evidence. Only the synthetic binding
records mock deliveries; no prompt text is stored in that counter.

Two further copies exercise startup with due work. One counts a context read,
checks the renewed observation and rejects duplicate and stale tokens without
another read. The admission fallback is separate. The other drops the
acknowledgement after Settings commits a synthetic report, then restarts and
replays the identical report. The source and aggregate may refresh timestamps;
the amounts, original day and owner must match, with one retirement and no
prompt resend. The harness advances deadlines only on stopped copies.

This minimal fixture excludes Stow and the [planned standard browser
component](../../docs/roadmap.md#agent-browser). This is a same-host, clean-stop test. It does not qualify machine loss,
independent custody, production accounting recovery or CH-24.

Use the [offline rehearsal](../../docs/runbook.md#private-offline-installation-rehearsal-475)
for the packaged commands and [clean-host checklist](../../docs/clean-host-acceptance.md)
for a separate host assessment. The [exit map](../../docs/sovereignty-exit-map.md)
tracks the remaining Cloudflare dependencies. Keep production activation
on hold pending [standalone qualification](../../docs/roadmap.md#hybrid-execution).

## Service requirements

- `/opt/aboiteau/current/bin/aboiteau`, no arguments, foreground, no shell,
  downloads, automatic `.env` loading or external services. Resolve state from
  the systemd `STATE_DIRECTORY` (`/var/lib/aboiteau`, also the working
  directory). Use only locally provisioned bindings and Settings. No credentials
  in argv, unit text or logs. Empty bindings support health only.
- Bind HTTP **only** on `127.0.0.1:8787`. Require that exact Host and call
  `openStandaloneFetch` with `origin: "http://127.0.0.1:8787"`. Pass the
  original request through its preflight, including on `GET /health` (200
  `ok`). Never derive the origin or principal from proxy metadata. Preserve
  bearer auth, SSE streaming and cancellation. Fail startup with nonzero
  status on errors; on SIGTERM stop accepting, end streams and await `close()`
  within 30 seconds. Emit only sanitized local diagnostics.
- Supply a dedicated non-login `aboiteau:aboiteau` account and root-controlled
  release tree, selector and unit. Use a fresh dedicated state tree (0700,
  files 0600), never shared with Caddy. `StateDirectory` grants the writable
  exception to `ProtectSystem=strict`. Require systemd 249+ with cgroup BPF
  enforcement; the bind rule limits port and family, **not** local address.
  Verify the actual listener separately. Bun JIT needs executable mappings.

Use the Caddyfile as a complete stock Caddy configuration under a separate
unprivileged account. Pre-stage an offline certificate chain for DNS SAN
`localhost` and matching key at the paths shown, root-controlled, key 0640
readable only by root and Caddy's dedicated group. Provision client trust
offline and rotate manually. No automatic issuance, HTTP redirect listener,
OCSP fetch, admin endpoint, access log or remote collector. Runtime proxy
logs are discarded to exclude paths, query strings and credentials.

Use `https://localhost:8443` over IPv4 loopback. Caddy refuses address claims
and any supplied Origin other than that exact TLS origin. Only that value is
translated to the internal origin; absent Origin stays absent. Caddy removes
its own forwarding headers too. Direct local callers can bypass TLS, so the
adapter must still reject foreign origins and address claims and enforce its
own per-credential limits. No client IP is trusted.

Offline check: `bun test tests/standalone-services.test.ts` (include Caddy on
PATH for adapter validation). Before release, independently verify Linux unit
loading, permissions, restart, TLS trust, health with and without Origin,
403 for spoofed headers and foreign Origin, and authenticated SSE through
the packaged listener. Configuration checks alone cannot establish those.

## Container/PaaS profile

For a run-anywhere container profile distinct from the systemd host layout, see
[deploy/standalone/container/](container/) and
[container-profile-acceptance.md](../../docs/container-profile-acceptance.md).
It runs the packaged offline fixture as unprivileged uid/gid 10001 PID 1 with
owner-only state on a persistent volume mounted at `/data`, an ephemeral
synthetic profile generated inside the volume, and loopback `127.0.0.1:8787`
only (no public ingress or Caddy TLS). The container profile is rehearsal-only
and does not claim the systemd checklist, #456 physical storage-loss durability
or #455 independent custody.
