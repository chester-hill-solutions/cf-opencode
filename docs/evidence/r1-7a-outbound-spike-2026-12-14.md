# R1-7a outbound-boundary spike and proof plan (2026-12-14)

**Grade: spike / evidence only. G1 stays OPEN. No default-deny or isolation claim.**

Base: merged `main` `96dc008`. Spike script: `scripts/r1-7a-outbound-spike.ts`
(prints JSON; no container, no network, no credentials).

## What the code has today

- `src/conversation/internet.ts` installs `interceptAllOutboundHttp` and
  `interceptOutboundHttps("*")` on the Container binding when a workspace has a
  restricting Internet policy, and sets `enableInternet: false` with a CA-bundle
  entrypoint. The broker path installs `interceptOutboundHttp("provider.aboiteau")`
  and `enableInternet: false`.
- `src/workspace-egress.ts` rebuilds the upstream request from the URL, strips
  routing headers, and blocks non-HTTP(S), userinfo, non-default ports,
  `CONNECT/TRACE/TRACK`, metadata IPs and unlisted hosts; a missing or mismatched
  policy hash returns 403 and a settings failure returns 502.
- Provider path: `BrokerEgress` (`src/provider-channel/broker-egress.ts`) reads
  the per-agent credential through `modelCredential(env, agent)` from the agent's
  Settings DO + vault, and is scoped by a one-time proxy grant. `ProviderEgress`
  (`src/provider-egress-entrypoint.ts`) and `GitHubReviewAutomation`
  (`src/conversation/github-review-automation.ts`) still read the
  deployment-wide `PROVIDER_PROXY_API_KEY`; that is the remaining shared-credential
  path to remove.
- Git path: clone/fetch still uses the `GIT_CONFIG_COUNT/KEY/VALUE` stopgap from
  `106727a`; there is no per-agent git credential in the egress proxy yet.

## Fake-upstream spike result

`bun scripts/r1-7a-outbound-spike.ts` drives the real `workspaceStartupOptions`
and `interceptWorkspaceRequest` against a fake Container binding and a fake
upstream that records hits.

| Vector (HTTPS) | Status | Upstream hit | Outcome |
|---|---|---|---|
| GET/POST `api.example.org` (allowlisted) | 200 | yes | matches |
| `evil.example.com` | 403 | no | matches |
| `api.example.org.evil.example.com` | 403 | no | matches |
| `169.254.169.254` | 403 | no | matches |
| userinfo in URL | 403 | no | matches |
| `api.example.org:8443` | 403 | no | matches |
| `CONNECT api.example.org` | 403 | no | matches |

Startup under the spike: `enableInternet: false`, both HTTP and HTTPS
interceptors registered, entrypoint uses the Cloudflare CA bundle.

**Proven at the Worker boundary:** with the policy installed, the HTTP(S)
interceptors enforce the allowlist and fail closed for the vectors above.

**Not proven, and not provable locally:** whether the real Cloudflare
Containers outbound boundary sees or blocks every socket. The binding exposes
only `interceptAllOutboundHttp` / `interceptOutboundHttp` / `interceptOutboundHttps`;
there is no callback for raw TCP, UDP/DNS, ssh, or upgraded streams, and
`enableInternet: false` containment for those is a platform property. The local
workerd tests also use fake container bindings.

## Native proof plan (next, requires a Cloudflare Containers run)

1. Deploy a disposable probe container (synthetic credentials only) with
   `enableInternet: false`, both HTTP(S) interceptors installed, a Worker that
   records every intercepted destination, and a fake upstream that counts hits.
2. As uid 1001 and as root, attempt: HTTP/HTTPS to an allowlisted host, an
   unlisted host, a raw TCP connect to a listening fake upstream, a DNS lookup,
   `git clone` over https and ssh, a WebSocket upgrade, and a child process
   (`bun -e`) doing the same. On each attempt, record: handler invocation (yes/no),
   fake-upstream hit (yes/no), process exit status.
3. Fail the proof if any unlisted destination produces an upstream hit or if any
   handler-eligible request bypasses the interceptor. Treat "no handler and no
   hit" for raw TCP/DNS as acceptable only if the platform documents the block;
   otherwise default-deny egress is unproven.
4. Repeat with the provider broker scope and a synthetic per-agent vault key:
   provider requests to `provider.aboiteau` only, no key visible in env, files,
   argv, `/proc` or clone args.

## Next code slice (R1-7a)

- Remove `PROVIDER_PROXY_API_KEY` from `ProviderEgress` and the GitHub review
  automation; both should resolve the agent credential from the agent Settings DO
  + vault like `BrokerEgress`.
- Add a git egress path (proxy destination class + per-agent vault credential)
  and retire the clone env stopgap.
- Only after the native matrix passes: wire default-deny for untrusted
  repositories and record the evidence. G1 remains OPEN until then.