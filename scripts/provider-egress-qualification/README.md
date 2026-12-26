# R1-7a provider-egress qualification

This is a bounded staging fixture for the native outbound-traffic boundary. It
uses the frozen qualification image and profile in
`scripts/native-storage-qualification/artifact.ts` with the explicit
1 vCPU / 2 GiB / 8 GB instance, starts the container with
`enableInternet: false`, and intercepts only HTTP for the fixed host
`provider.aboiteau`. A fixed WorkerEntrypoint returns synthetic
OpenAI-compatible JSON and SSE responses. It never fetches a real provider.

## Credentials and isolation

Use a newly deployed, disposable staging Worker with a fresh isolated DO
namespace in the approved account. Bind no production resources.
Set `OPERATOR_TOKEN` as a Worker secret. Set `PROVIDER_PROXY_API_KEY` as a second
Worker secret to a synthetic value beginning `R1_7A_UPSTREAM_` and containing
at least 32 additional characters. Do not use a real provider key. The upstream
secret remains in WorkerEntrypoint scope and is never placed in the container,
OpenCode config, probe environment, receipts, or logs. The separate per-run
`prx_…` grant token is intentionally confined to the fixture DO and its local
OpenCode config/probe.

The only public operations are authenticated empty-body `POST /prepare`,
`POST /verify`, and `POST /cleanup`. They address the fixed DO name `R1-7A` and
fixed model `r1-7a-probe`; they expose no command, path, host, model, or proxy
controls. `prepare` and `verify` each accept one attempt per fixed DO; replay
returns 409 even after a successful stage. Cleanup is repeatable and retains a
nonsecret attempt tombstone. A failed or ambiguous preparation or verification
should be cleaned up; the rehearsal needs a fresh deployed DO namespace to
retry.

## Rehearsal

1. Copy this JSONC template to a private staging config, set its
   approved Cloudflare account id, set the image to the frozen digest in
   `scripts/native-storage-qualification/artifact.ts`, and bind a fresh
   namespace.
2. Set the two synthetic secrets above. Keep the Worker and its namespace
   isolated from production resources.
3. Call `POST /prepare`, then `POST /verify`, and save only the allowlisted
   response booleans, fixed image/model identifiers, and artifact hashes.
4. Call `POST /cleanup`. Accept cleanup only when the runtime is confirmed
   stopped and the fixture has forgotten its transient grant and control token.
   The 30-minute alarm and five-minute native inactivity timeout are cleanup
   safeguards, not billing ceilings. If cleanup cannot confirm destruction,
   keep the disposable staging resource isolated and force-delete it through
   the provider control plane.

The manual workflow accounts for observed workers.dev edge propagation: it
requires three consecutive unauthenticated `POST /prepare` 401 responses before
stage calls, and each stage retries only edge HTTP 404 `error code: 1042` or a
pre-request connection failure (6 attempts, 30s total backoff). Worker HTTP
statuses, timeouts and application errors are never retried, so one-shot
prepare/verify semantics remain authoritative.

`/verify` creates a fresh OpenCode session and sends a fixed marker prompt using
the SDK with queue delivery. It requires a terminal assistant reply with that
marker, exercises fixed JSON and SSE calls from the agent uid, checks invalid
route/token/model cases, attempts direct HTTP/HTTPS/TCP egress, and scans a
bounded `/state-checkpoint` archive. The archive must contain the scoped proxy
token and provider id, proving the config was captured, while containing
neither the synthetic upstream key nor its marker prefix. Probe and archive
contents are held in Worker memory and discarded.
Only booleans, observed counts, a fixed model/image, and measured hashes
may leave the fixture.

A passing live receipt qualifies the pinned image/runtime's native interception
path and the tested
credential-disclosure boundary for the synthetic case. It does not establish
tenant-isolated R2 behavior, production credential provisioning, production
default internet policy, arbitrary application-code confinement, or a
general-purpose proxy guarantee. It does not repeat the separate native-CI
conversation-state-seed negative case.

## Offline preflight

`bun scripts/provider-egress-qualification/build-probe.ts` compiles the fixed
container probe into ignored `.wrangler/provider-egress-preflight` output.
`bun scripts/provider-egress-qualification/preflight.ts` generates types and
runs Wrangler's local dry-run bundler with an all-zero account id. It does not
create resources or deploy anything.

## Local Docker check on the candidate image

CI runs `bash scripts/smoke-provider-boundary.sh` against the exact Linux image
ID built by the control smoke. To repeat locally, install the pinned
`runtime/opencode` dependencies and point `AGENT_IMAGE` at a local Docker
image ID. The script uses no published ports or host mounts. Both containers
share one network namespace with only loopback. The trusted sidecar generates
the synthetic upstream key and handles only the fixed provider path. Only the
scoped token enters the guest's provider config.

The native control service must accept broker version v1, then the pinned
SDK must return one terminal answer from the synthetic provider. The UID 1001
probe checks readable state including large cache files, its own environment
and other same-UID process environments and command lines (excluding its own
`bun -e` source argument, which necessarily embeds the marker-prefix
constant), a repository Bun test, JSON and streamed calls,
invalid request rejection, direct HTTP/HTTPS/TCP denial and refusal of the
scoped token at control routes. A fourth authenticated request simulates a
provider outage. It must return only a generic error. An account checkpoint
must include the scoped grant and exclude the upstream marker.

The local ARM64 run against `b14fc399548dd5b7db351c66a5646d1ab9c450c4`,
Docker ID `sha256:fe49c2f458d398c06b040cf9c54b6d30dece066306a0c934752c1b2d5f48fe9d`,
covered 877 state files and three same-UID environments. This ID identifies
the local image, with the test broker built separately. CI prints its own
candidate image ID.

Docker supplies the network restriction. This check cannot qualify a hosted
interceptor, provider billing, repository import, Git or package credentials,
cross-tenant storage, or hostile plugins. It leaves the local OpenCode control
socket and its self-approval risks inside the guest trust boundary. The
short-lived token is readable and spendable by the guest. Ordinary Work and
Slack still use trusted credential placement. Keep isolated agent mode off
until the exact hosted pair is qualified separately.
