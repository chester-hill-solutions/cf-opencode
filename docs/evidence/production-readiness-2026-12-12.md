# December 12 production readiness

**Keep execution limited to trusted repositories and teams.** This
review covers the Cloudflare Worker, D1 identity, Work result claims,
[agent setup](#browser-onboarding-and-agent-settings),
[provider connections](#agent-provider-settings) and
[branch preparation](#branch-preparation-in-work).
The [release gates](../roadmap.md#current-gate-ledger) remain open.

The deployment walk-through, image measurements, recovery exercises and
first release checks below predate the browser changes. The browser sections
record separate local checks of each candidate.

## Serving deployment

On December 12, `wrangler deployments status --json` reported version
`0969aaac-e209-472c-a889-2264cafa2ece` at 100%. All live checks were read-only.

- `GET /health`, `GET /workspace/`, `GET /api/auth/config` and authenticated
  `GET /api/health` returned HTTP 200. The existing readiness check reported
  the API token, vault, GitHub, checkpoints and Settings healthy. It predates
  the identity check in this change.
- `wrangler versions view` and `wrangler secret list` confirmed strict tenancy,
  the auth limiter, the D1 and mail bindings and the required secret names.
  Email signup was enabled. Slack OAuth sign-in was disabled.
- `wrangler d1 execute TENANCY --remote` showed migrations 0001–0003 in
  `d1_migrations`. `PRAGMA foreign_key_check` returned no violations. Both
  Slack channel bindings matched their tenant's team. The two schema queries
  in [identity health](../../src/identity-health.ts) succeeded with zero rows
  read or written. An existence check found no completed result claim.
- The public `/assets/workspace.js` and the local build shared SHA-256
  `cefb6b289f0f21267d1b9cb139953ae54db248ef603ff8679f2751693aff18cb`.
  This establishes client parity only.

## Candidate changes

The candidate is the local working tree based on `445bc0161c29608b0d4a1975de56ef31c360a1db`.
No new migration is required.

| Finding | Location | Failure sequence and fix | Regression |
|---|---|---|---|
| Strict routing lost its tenant boundary | [tenancy.ts](../../src/tenancy.ts#L111) | Missing D1 previously selected legacy routing. Strict mode now reports unavailable. The resolver checks the Slack team against the current tenant before routing a bound channel. | [Missing binding](../../test/tenancy-boundaries.test.ts), [stale team](../../test/tenancy-d1.test.ts) |
| A damaged reply consumed a private offer | [transfer store](../../src/work-run-transfer-store.ts#L129) | A claim could write ownership before returning 404 on a digest mismatch. The Worker now verifies the reply first and the conditional update matches the same snapshot. | [Failed claim, stale write and successful retry](../../test/auth-signup.test.ts) |
| Provisioning retries could return a database error | [tenancy admin](../../src/tenancy-admin.ts#L287) | Two requests could both observe an empty slot. D1 now chooses one insert. Equivalent retries receive the existing record and conflicting requests receive 409. Email-only tenants cannot bind a Slack channel. | [Concurrent retries](../../test/tenancy-admin.test.ts) |
| Signup could accept an address without a configured sender | [auth.ts](../../src/auth.ts#L151) | The form and password signup now require both mail transport and sender. A missing binding leaves the user table unchanged. | [Account creation](../../test/auth-signup.test.ts), [public flags](../../tests/ui-auth.test.ts) |
| Readiness missed broken identity storage | [identity health](../../src/identity-health.ts), [config comparison](../../scripts/config-test-boundary.ts) | A healthy Settings object and R2 could hide missing D1 migrations. The operator probe now returns 503 for unavailable identity dependencies. CI also checks D1, email and Durable Object wiring. | [Readiness](../../test/identity-health.test.ts), [config](../../tests/config-test-boundary.test.ts) |

## Branch delegation

The [private connector](../../integrations/harness/README.md) is off by
default. A temporary Codex profile registered its Streamable HTTP endpoint
with a bearer environment variable. A separate MCP SDK client connected
to the packaged Worker in Miniflare with outbound Worker traffic disabled.
It validated the five tool schemas, listed one granted slot, queued an order,
cancelled it, recovered its status and retried the order with the same turn
ID. Reading the cancelled turn returned no reply.

[Worker tests](../../test/branch-mcp.test.ts) also covered concurrent
starts, object restart, token rotation, isolation between siblings, and
refusal after pruning. A synthetic allowlist test verified that scoped
branches receive no shared browser, feedback or agent tool credentials.
The operator [budget test](../../test/tenancy-admin.test.ts) allowed one
of two concurrent $0.10 holds under a $0.10 limit and confirmed that a
sibling agent could still acquire a hold. The limit controls admission,
not the eventual cost of a running request.

[Git fixtures](../../tests/workspace-repository-control.test.ts) checked out
the pinned base after a fast-forward, verified it after a cold restart and
refused an unrelated replacement history before copying files. The
[offline patch review](../../tests/branch-review.test.ts) reproduced the
same combined tree in both orders. It rejected overlapping changes, a
foreign repository, a different base and altered patch contents.
The packaged MCP exercise stopped at the queue. No paid parallel sessions ran.

## Recovery evidence

- The previous ARM64 build measured 653,255,651 bytes and needed a diagnostic
  size allowance. The new [build](../../Dockerfile) runs Bun's frozen
  dependency install on the builder CPU, selects the target prebuilds and
  removes unused files. Both builds below used the default 600,000,000-byte
  limit. Neither included the optional private browser bridge.

  | Target | Local Docker image ID | Bytes | Result |
  |---|---|---:|---|
  | Linux ARM64 | `sha256:b74e43a4056017a273fb90aabc7a89f0937fbca8db6f527a3e4ad1081efd4f75` | 597,474,086 | Native smoke passed, including the non-root tool checks |
  | Linux AMD64 | `sha256:3ed64b6c9db992894c9aadabe483ca556b02a3534349f6747f70bcb5cc6f6b62` | 579,132,685 | Build and size passed. Bun crashed under QEMU before control readiness |

  The AMD64 build previously stopped during dependency installation. The
  final image contained the four inspected x86-64 native binaries. Local
  emulation reported missing AVX support and signal 11. Native AMD64
  execution remains unverified for this candidate.
- The [native Linux ARM64 restore](branch-recovery-arm64-2026-12-12.json)
  seeded a synthetic pinned binding. The checker verified the restored
  commit and recorded base without moving the working head. A conflicting
  file blocked reconciliation. The retry restored the committed symlink.
  Offline setup passed with networking and lifecycle hooks disabled.
- The separate ARM64 control-plane smoke removed the original container,
  then restored workspace identity and S3 data from both archives in a fresh
  container. The account seed produced a distinct identity.
- The [two-way transition test](../runbook.md#test-an-upgrade-and-rollback)
  used a local ARM64 build of `445bc01`
  (`sha256:90e48ceeb836fd004a57d82af84423d281c2fe088a5b47fb9b2d21a9df8ff550`)
  and the ARM64 candidate above. A state-only restore initially returned
  409. After pairing the workspace and state archives, both directions
  restored the workspace ID, agent-readable marker, session, synthetic
  credential and six ordered event IDs and types. A new deliberately
  failed execution on each destination extended the log to ten rows.
  All ten replayed in order after a second restore. Each direction used a
  separate fixture. Registry digests still need verification.
- `bun --no-env-file scripts/smoke-work-cli-recovery.ts` passed with a
  synthetic runtime. A second client recovered the exact turn across a Worker
  restart. The fixture recorded one prompt, one approval and settled usage.
  These separate tests leave hosted upgrade, rollback and recovery under
  concurrent model execution open.

## Earlier pilot release checks

`bun run ci:local` passed on macOS arm64 with Bun 1.4.4. It ran 1,220
core and qualification tests, 47 OpenCode runtime tests and 1,008 Worker
tests across 140 Worker files. Config, type, quality, UI, client bundle and
offline provider-egress checks passed without increasing any baseline.
The full simulator run logged four uncaught `Network connection lost`
messages, form-body warnings and a cancelled alarm. Vitest reported no failed
tests. Eight focused Worker suites passed separately without those
diagnostics (74 tests) after the final change to omit unavailable branch
feedback from preflight.
Their absence in that run does not establish the cause.

`bunx --no-install wrangler deploy --dry-run` packaged the Worker at
1,468.46 KiB gzip. `wrangler check startup` measured 80.5 ms active time
in one local CPU profile. Hosted startup remains unmeasured for this build.

The upstream [Linux CI run](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/48840023394)
passed the control-plane image smoke, restored-commit checker and offline
project setup. Cross-host handoff was skipped. Those results apply to the base
commit. The local changes still need their own native Linux AMD64 run.
After the image and replay changes, runtime typechecking, all 47 runtime
tests, `check:config` and `check:quality` passed locally. The new CI step
uses the same two-way test exercised locally on ARM64. The workflow itself
has yet to run on GitHub.

All 16 rendered cases passed with installed Chrome and synthetic services.
Run with `PLAYWRIGHT_CHANNEL=chrome` when the Playwright browser is unavailable.

```sh
bun scripts/smoke-work-run-claim.ts
bun scripts/smoke-work-publish.ts
bun scripts/smoke-work-setup-evidence.ts
bun scripts/smoke-work-github-ci.ts
```

## Browser onboarding and agent settings

This section records the earlier branch pilot. The [provider update](#agent-provider-settings)
below supersedes its separate onboarding screen and catalogue behavior.

**Brief.** A verified owner can open an empty conversation with the existing
model, optionally choose a GitHub repository and branch, and edit agent
preferences later. Keep outstanding requests recoverable. Preserve operator
control of provider credentials, permissions, budgets and capacity.

**Owners and review.**

- The engineering manager integrated the [browser boundary](../../src/browser-work-scope.ts),
  [serialized settings update](../../src/agent-preferences-route.ts),
  [shared form](../../web/settings/preferences.tsx) and
  [Work handoff](../../web/workspace/app.tsx). The Worker checks the owner in
  D1 and rejects stale writes. The browser consumes the fresh-conversation
  intent once. Direct turn and result links take priority. Opening Work
  neither submits a request nor starts a checkout.
- Product review prioritized one action with a blank repository and found
  misleading copy after a successful GitHub save. Work now distinguishes a
  conversation override from the agent default. The browser test saves a
  repository and branch, opens Work and checks both values in Settings.
- UX exercised sign-in, account switching, keyboard focus, validation,
  retry, conflicts and recovery. A long recovery identifier pushed controls
  off screen at 375 px. UI wrapped the label and fixed a narrow header.
  UI checked Settings and setup at 24 widths from 320 to 1,440 px with long
  agent IDs, email addresses and rules. The final menus and controls fit.

**Combined local checks.** On macOS arm64, `bun run ci:local` passed 1,222 core
and qualification tests, 47 runtime tests and 1,012 Worker tests across 140
Worker files. Config, types, UI build, offline provider preflight, quality and
client bundle checks passed. The lint ratchet removed 20 obsolete identities.
The simulator again printed four network exceptions, form-body warnings and
one cancelled alarm. A focused rerun passed 51 tests across the
[owner and preference](../../test/auth-foundation.test.ts), signup, settings
atomicity, restart and secret suites without those diagnostics. Their cause
remains open. Wrangler's local dry run packaged the Worker at 1,469.84 KiB
gzip. No deployment followed.

The [browser walkthrough](../../scripts/smoke-agent-preferences.ts) passed in
Chrome at 320, 375 and 1,280 px with synthetic services, including no global
settings or onboarding calls, catalogue failure, a stale save, an unavailable
binding, fresh composer focus and agent-specific recovery. All 16 Work cases
listed above also passed on the updated build. The [CI workflow](../../.github/workflows/ci.yml)
runs the walkthrough and retains screenshots with the Work checks.

```sh
bun run ci:local
PLAYWRIGHT_CHANNEL=chrome bun scripts/smoke-agent-preferences.ts
bunx --no-install wrangler deploy --dry-run
```

**Next owner.** The release operator should repeat the [setup walkthrough](../runbook.md#onboarding)
on an isolated deployment with a verified inbox, an authorized model and a
private test repository. Confirm access for that agent, read back the branch,
send one approved request, and recover its receipt after reconnecting. Verify
the final images and hosted behavior before extending the pilot.

## Branch preparation in Work

**Brief.** A verified owner can prepare an isolated branch and reopen the
exact conversation before sending a prompt, even on a second device. Preserve
normal chat and pending request recovery. Never queue work, install software,
connect a provider or publish as a side effect of setup or recovery.

**Decision and ownership.** Engineering kept the existing
[repository binding](../../src/conversation/workspace-repository-route.ts)
as the authority. A successful browser save now waits for a
[registry entry](../../src/conversation-registry.ts). The
[verified owner’s list](../../src/browser-work-scope.ts) adds the working
branch and binding ID. The operator API keeps its original response shape.
Passive reads and bearer selections leave the registry unchanged. The
activity list is pruned after 30 days of inactivity.

[Tab recovery](../../web/workspace/branch-recovery.ts) writes the canonical
selection and conversation key before PUT. It holds up to 20 unconfirmed
attempts per account and agent until the tab session ends or storage is
cleared. It stores no draft or credential. Work compares the binding ID
when listed, repository, base, working branch and optional pin. An absent
selection or missing list entry permits an explicit retry of the identical
PUT. A mismatch blocks submission.

- Product review found that Daily runs could bypass an unresolved choice
  and that a refused save could lead to repeated retries. The
  [panel](../../web/workspace/work-panel.tsx) now keeps workspace actions
  inert until checkout is confirmed. A saved, pending branch permits the
  explicit first request. A definitive 409 offers a fresh conversation
  in a new tab and preserves the current draft.
- UX exercised the [browser flow](../../scripts/smoke-work-branch.ts)
  with the keyboard at 320, 375 and 1,280 px. The walkthrough covers a
  lost reply before and after persistence, a missing list entry, duplicate
  branch names on distinct conversations, a conflicting pin, changed agents
  and a clean signed-in browser. UI reviewed the [form](../../web/workspace/work-branch-form.tsx),
  wrapped long identifiers and separated focus outlines from readiness.
- The engineering manager verified [owner isolation and retries](../../test/auth-foundation.test.ts)
  and [tab storage safeguards](../../tests/browser-branch-recovery.test.ts).
  The Settings file-size allowance decreased by 19 lines after the registry
  extraction. No allowance increased.

**Local evidence.** `bun run ci:local` passed 1,226 core and qualification
tests, 47 runtime tests and 1,014 Worker tests in 140 Worker files. The full
simulator printed four network exceptions and 28 form-body warnings. A
focused rerun passed 42 Worker tests without those diagnostics. After product
review, typecheck, quality, client bundle and 93 focused browser-state and
repository tests passed. The Worker packaged at 1,470.36 KiB gzip in a local
Wrangler dry run. One simultaneous browser run missed the stylesheet while
Wrangler rebuilt assets. All 22 synthetic browser cases across six scripts
passed against the finished build. Run the new case after `bun run build:ui`
with `PLAYWRIGHT_CHANNEL=chrome bun scripts/smoke-work-branch.ts`. The
[CI workflow](../../.github/workflows/ci.yml) runs it with Chromium and
retains the screenshots alongside the other Work cases.

**Next owner.** The release operator should rehearse the
[branch recovery procedure](../runbook.md#prepare-and-recover-a-branch-in-work)
against an isolated deployment. Verify a second browser can find the
selection, confirm the exact checkout after an approved first request,
then reconnect and verify its receipt. The browser fixtures used synthetic
services. Hosted checkout, credentials and provider access remain unverified
for this candidate.

## Compatibility at merge

The current paired image digest predates exact starting commits. This
candidate leaves `WORKSPACE_PINNED_STARTS` unset in production. The Worker
requires explicit support before it advertises pins or accepts them at the
shared repository route. The branch connector stays closed even with grants.
The [browser walkthrough](../../scripts/smoke-work-branch.ts) exercises an
enabled synthetic runtime. The [base-branch walkthrough](../../scripts/smoke-work-publish.ts)
exercises an older deployment. The operator should follow the
[compatibility sequence](../runbook.md#prepare-and-recover-a-branch-in-work)
before enabling exact starts.

## Agent provider settings

**Scope.** The new candidate builds on [the branch pilot](https://github.com/chester-hill-solutions/cf-opencode/pull/304).
The integration team owns the scoped account controller, OAuth lifecycle
and model validation. The experience team owns Settings and the browser
walkthrough. Product review called for independent Aboiteau login, optional
OpenCode sign-in, immediate credential controls and one settings surface.
The mobile review found a focused key field could slide behind a fixed
footer. The revised walkthrough checks focus and visibility before and after
Tab at 320, 375 and 1280 pixels.

**Engineering review.** The reviewer found that copying OAuth refresh tokens
would let independent workspaces invalidate each other. Only the account
controller rotates OpenCode device grants. It serializes operations, uses
the [pinned grant contract](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/plugin/provider/opencode.ts#L101-L172)
and a [fixed issuer](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/console-access.ts#L5-L12),
rejects redirects and organization changes, and stores the renewed grant
under the same credential ID. Workspaces receive access-only copies with
[native auto-refresh disabled](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/credential.ts#L30-L31).
Other providers’ OAuth flows need their own verified renewal contract.
No custom hosts or new egress policy. The review also found that leaving a
catalogue runtime warm can occupy the only container slot. The controller
now releases it after pending work drains and keeps it during device login.
Hosted scheduling and network behavior still require qualification.

**Local verification.** The [Worker checks](../../test/auth-foundation.test.ts)
exercise native catalogues, nested models and variants, CSRF, two sessions,
two owners, failed replacement, revocation and cold restart. A legacy flag
on an agent can no longer copy a global credential. [Storage checks](../../test/agent-provider-store.test.ts)
cover isolation, rotation, stale writes and account runtime release.
The [synthetic browser walkthrough](../../scripts/smoke-agent-preferences.ts)
uses test data. No paid turn, real key, OAuth authorization or live tenant data
was used.

`bun run ci:local` passed with 1,228 core and qualification tests, 50 runtime
tests and 1,020 Worker tests. All six local Chrome walks from CI passed,
including Settings, Work branch recovery, publication, setup review, GitHub
Actions review and result claims. The independent review confirmed the
rotation, capacity and CSRF changes in source. No hosted success is inferred.

### Package outcomes and upstream candidates

- The local [evented runtime package](../../runtime/opencode/provider-catalog.ts)
  owns reusable model and sign-in metadata projection and bounded discovery
  reads. [Contract tests](../../runtime/opencode/provider-catalog.test.ts)
  check nested references, variants, partial catalogues and credential
  redaction. Aboiteau keeps identity, secret custody, method policy and CSRF.
- The local [UI package](../../packages/ui/src/components/secret-input.tsx)
  owns private input behavior shared by Settings and Work. The CHS auth,
  credential catalogue and Vault dependencies are pinned archives in this
  checkout. A future Vault change could expose a compare-and-set operation
  that writes a sealed value and revision in one storage transaction.
  A reproduction should race two replacements against the same revision,
  require one success and one conflict, and inspect the backend for plaintext.
- **OpenCode 2.4.2 cold catalogue reproduction.** Start the pinned evented
  server in an empty temporary home with models fetching disabled. Immediately
  call SDK `integration.list` and `model.list` for an empty location. The first
  calls returned zero entries despite HTTP 200. The bounded retry read
  observed 0, 326 and finally 332 integrations, including 326 key methods.
  The local server initially exposed 37 enabled chat options. Adding a
  synthetic Anthropic key enabled 110 Anthropic options including variants,
  removal returned zero Anthropic options and restoring it returned 110.
  Network fetch in the test server was disabled. These are local discovery
  counts, not authentication or billing evidence. Upstream could await
  plugin initialization on the first catalogue read or return an explicit
  initializing status. A regression test should compare the first successful
  read with the settled set for the same profile.
- A second upstream SDK improvement would be a public grant renewal operation
  independent of model requests and local credential database ownership.
  Two cloned runtimes with one rotating grant demonstrate the issue. Only
  one rotation may advance a revision, and the second caller should observe
  that revision without using the old grant. No dependency source was edited
  or published outside this repository.

See [agent provider operations](../runbook.md#agent-provider-connections)
for error recovery and the trust boundary. Provider keys and access tokens
are exposed to trusted runtime code. Keep untrusted repositories out of the
pilot.

## Catalogue, agent policy and image qualification

The Settings team exercised the searchable model picker, effort dial, policy
edit, save, reload, conflict recovery and invalid input at 1280, 375 and 320
pixels with synthetic browser sessions. An isolated OpenCode 2.4.2 server
exposed none, minimal, low, medium, high, xhigh and max variants. Switching a
session to high and then to the unqualified model returned high and default
respectively. No prompt was sent. Worker fixtures check the active model
when a synthetic prompt arrives, the settings revision, per-agent admission
and lease limits, retained operator rules, and public catalogue caching.

[PR 307 qualification](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49009067116)
passed the Worker gate, native AMD64 container smoke, both image transitions
and native handoff using the PR head `eb3d9e9` and previous image source
`166432d`. This rebuild checks source. An authenticated pull of the published
registry manifest was unavailable. Both deployed pins on the reviewed
Worker `1fc6f11b` remained `86d9b9d`. The proposed matching pair `7771a50`
was held for separate release approval. Keep pinned branch starts disabled
until both images are compatible and older warm containers have drained.
Avoid rolling back to a Worker that ignores provider removals. Keep the
[release checks](../runbook.md) in place for superseding images.

## Before widening access

1. Confirm the candidate's Linux checks and paired image digests. On an isolated
   deployment, verify [operator readiness](../runbook.md#health-checks),
   exercise upgrade and rollback, and check restored work and accounting.
2. Verify actual delivery to a controlled inbox, session creation and one
   [recipient claim](../runbook.md#offer-a-retained-work-result). Confirm the
   same result after reconnect. No email, Slack post, paid task or publication
   was sent in this review.
3. Complete tenant-scoped keys, quotas, cross-tenant isolation and native
   credential and egress enforcement. Browser sessions can edit their
   own agent preferences and provider connections. Keep deployment
   administration and the legacy onboarding proxy restricted to operators.
4. Complete hosted approval, cancellation, recovery, task cost and latency
   evidence under G0 and G1-C. Hosted repository publication remains on hold.

## Session-scoped shared access

The identity team preserved the personal Better Auth binding and added an
explicit, revocable choice for one unowned Slack agent. Each switch rotates
the current session scope and CSRF token. Personal claims cannot be consumed
in the shared agent. The choice does not migrate conversation keys, change
Slack routing, or copy credentials. See the [operator checks](../runbook.md#switch-between-a-personal-and-shared-slack-agent).

Synthetic Worker tests used an unowned Slack agent, an authenticated personal
agent and two sessions. They cover stale choices, invalid CSRF, revoked
access, isolated limits and denial of unrelated or legacy Work keys.
Desktop and mobile Chrome exercised explicit switching in both directions,
cross-tab changes, dirty draft guards and unavailable choices. A live grant
requires a separate operator action after the exact deployed version and
both mappings have been verified. No recipient identifiers are stored here.

## Workspace Internet access

The [network policy](../runbook.md#set-workspace-internet-access) uses
Cloudflare container startup controls and a typed Worker entrypoint. Tests
cover restrictive startup options for new and restored containers, failed
registration, stale handlers, unsupported transports, changed warm policy,
private destinations, manual redirects, independent operator constraints and
a loopback denied request in Miniflare. The matcher evaluates a bounded
regular language without passing untrusted patterns to JavaScript RegExp.
Chrome exercised all three modes, the offline destination preview and
agent switching at 1280, 375 and 320 pixels.

These are synthetic boundary checks. Live enforcement and client trust of
the temporary CA require a separate native Cloudflare canary. Existing
agents keep the original On default. No existing account's Internet mode,
image pin or deployment network configuration was changed by these tests.
