# R2-9 hosted GitHub consent pause and containment — local evidence (2026-12-20)

**Scope:** Close the operational backout gap identified after #930: explicit
operator pause/containment for the hosted GitHub repository inspection pilot,
safe owner review/revoke during pause, denial of the competing generic GitHub
credential-use path, and a resume path that cannot silently revive prior
approvals.

**Branch/worktree:** `em/vault-pause-containment` in fresh worktree
`cf-vault-pause`, based on current main `dcf6085b` (includes #930
`3c2072cf` and #877/#922).

**Boundary:** Synthetic GitHub, Worker, Durable Objects, D1 auth and browser
fixtures only. No production deployment, staging, live credentials, live GitHub
provider traffic, paid operations, writer activation, multi-use grant or broad
enablement. The pilot remains default off and `VAULT_GITHUB_CONSENT="1"` keeps
its prior meaning.

## Mode contract

`VAULT_GITHUB_CONSENT` now has three explicit values in
`src/github-consent-mode.ts`:

| Value | Mode | Behavior |
| --- | --- | --- |
| `"1"` | active | Existing pilot behavior, including owner review and allow/deny/revoke. |
| `"paused"` | paused | Explicit operator containment. Pilot agent calls and generic GitHub credential use are denied; owner history review and revoke remain available; allow and deny do not grant. |
| absent or any other value | off | Legacy default-off compatibility: pilot routes return 404, generic credential use is unchanged, and connection metadata hides the approvals panel. |

Unknown values (for example `"true"`, `"Paused"` or whitespace variants) remain
off; pausing requires the exact string `"paused"`.

## Enforcement points

- **Worker entry:** `src/agent-tool-route.ts` checks the Worker mode before
  forwarding agent tool traffic to a Conversation DO. With `"paused"` it
  returns `423` with `code: "pilot_paused"` and `cache-control: private,
  no-store` for every `/api/agent/credential-consent` action and for
  `/api/agent/credential-use` requests whose JSON body names
  `provider: "github"`. This covers an already-running container/tool whose
  startup `ABOITEAU_GITHUB_CONSENT=1` opt-in predates the pause. Non-GitHub
  providers still pass through to the existing credential broker.
- **Conversation and owner routes:** `src/agent-credential-consent-route.ts`
  keeps owner GET history and POST revoke available while paused; POST
  allow/deny returns `423 pilot_paused`. The agent route returns `423` before
  reading the stored browser-session binding. Off still returns `404`.
- **Settings credential gate:** `src/settings-credentials.ts` resolves the same
  mode and, before constructing the vault, rejects generic
  `provider: "github"` with `423 pilot_paused` while paused (and
  `403 pilot_consent_required` while active). `settings-do.ts` passes the
  environment mode and defers vault construction behind a thunk so the paused
  denial happens before credential read or provider I/O. Off restores the
  legacy path.
- **GitHub connection DO ledger:** `src/agent-github-consent-broker.ts` records
  containment in the same DO storage as the ledger under
  `github:consent-containment` as `{ epoch, paused }`. Every broker command
  runs a transaction observing the current mode:
  - entering paused bumps the epoch and sets `paused: true`;
  - resuming active clears only `paused`, preserving the epoch;
  - a malformed record fails closed and normalizes to paused epoch 1, so a
    later resume still invalidates older approvals.
  The effective policy revision is `aboiteau/github-inspect/v1` for epoch 0
  and `aboiteau/github-inspect/v1:containment:<epoch>` otherwise. New
  requests bind to the current effective revision. Existing bindings are
  rechecked in the approval/admission transaction, and use authorization plus
  replay require the current revision and `paused: false`, so old bindings
  fail closed with `409 stale` before vault read or provider I/O.
- **Broker method gate during pause:** while the stored containment is paused,
  only `CONSENT_LIST` and `CONSENT_REVOKE` dispatch; request, discover,
  status, use and release return `423 pilot_paused`. Revoking a pending
  request cancels it; revoking an approved active lease releases it.
- **Connection metadata and Settings UI:** `src/agent-github-broker.ts`
  exposes `inspectionApprovals: true` for active and paused modes and adds
  `inspectionPaused: true` only when paused. `web/settings/github-panel.tsx`
  and `github-consent-panel.tsx` show the paused notice, remove allow/deny
  controls, and keep revoke controls for pending and active approvals. A 423
  response maps to paused guidance. Off hides the panel as before.
- **Container startup opt-in:** `src/agent-tool-config.ts` forwards
  `ABOITEAU_GITHUB_CONSENT=1` only in active mode; paused and off new starts
  do not receive the pilot tool opt-in. Already-running containers are covered
  by the Worker gate.
- **Reviewed workflow inventory:** `bench/hybrid/workflows/baseline.json`
  updates only the reviewed routing signatures for the changed route guard
  files `src/agent-tool-route.ts` and
  `src/agent-credential-consent-route.ts`. The #482 inventory remains at the
  same 415 source entries / 52 workflows and the scoped conformance smoke
  passes on both workerd and Bun.

## Operator sequence

1. **Pause (containment):** set `VAULT_GITHUB_CONSENT="paused"` for the Worker
   and Durable Objects and deploy/apply configuration. Immediately, agent calls
   to the pilot and generic GitHub credential use receive `423 pilot_paused`
   before credential read or provider I/O, including calls from already-running
   tools; owner allow/deny decisions are refused; new containers do not receive
   the pilot opt-in.
2. **Review and revoke during pause:** the authenticated workspace owner opens
   Settings > GitHub > Repository inspection approvals (or calls
   `GET /api/agent/credential-consents`) to review history and revoke pending
   or active approvals via `POST /api/agent/credential-consents/decision` with
   `decision: "revoke"`. This request also persists the containment epoch in
   the GitHub connection DO. Allow and deny are unavailable.
3. **Resume safely:** confirm the pause was observed by the GitHub connection
   DO (the owner review GET above, or any broker request while paused), then
   set `VAULT_GITHUB_CONSENT="1"` and redeploy/apply configuration. The first
   broker request after resume clears `paused` and keeps the epoch; old
   approvals remain stale (`409 stale`) across restart, and new requests bind
   to the new revision and can be reviewed/used normally. If no broker request
   occurred while paused, keep the pause for at least the full maximum approval
   lifetime (5 minutes, bounded by `CREDENTIAL_CONSENT_SESSION_TTL_MS`,
   `PILOT_PENDING_TTL_MS` and `PILOT_LEASE_TTL_MS`) before returning to active
   so existing approvals expire naturally.
4. **Plain disablement remains the legacy full-off path:** unsetting
   `VAULT_GITHUB_CONSENT` returns 404 on pilot owner/agent routes, hides the
   approvals panel and restores pre-pilot generic GitHub credential-use
   behavior. If using full-off instead of pause, revoke approvals first and
   ensure no legacy `provider:github` vault credential remains.
5. **Keep history:** retain the GitHub connection DO ledger and receipts;
   inspect unresolved admitted attempts and reconcile with the owner. Never
   restore consumed leases from snapshots or replay provider actions.

## Guarantees and remaining limits

- **Pause containment is fail-closed at Worker entry** and does not depend on a
  valid stored browser session or on a client refreshing its container. The
  tests exercise a real plugin registered while active and calling through the
  paused Worker, plus direct agent-consent and generic credential-use routes,
  with zero provider calls.
- **Safe resume is durable once pause is observed by the connection DO.** The
  epoch and policy revision live in the same DO storage as the ledger and
  survive DO abort/restart. Old pending requests cannot be allowed after resume
  (`409 stale`); old approved leases cannot be used (`409 stale`); new
  requests after resume work and survive another restart.
- **Unobserved flag change caveat:** the Worker cannot detect a
  paused-to-active transition that had zero broker requests in between, because
  no request carried the paused mode to the DO. In that case old approvals are
  not retroactively rewritten, but they remain bounded by the existing
  five-minute lifecycle and expire normally. Operators must either trigger
  owner review/revoke during pause or hold pause for the full maximum expiry
  before resume. Live deployment propagation of environment changes to already
  running DO instances is not exercised here; Worker-entry denial uses the
  current Worker deployment environment, and staging should verify DO env
  refresh when rehearsing pause/resume.
- **In-flight provider work:** a request already admitted before pause may
  still finish its provider call; pause prevents later admissions and future
  tool calls, and the ledger/UI continue to expose unresolved or completed
  outcomes. Revocation likewise cannot recall an already-dispatched request.
- **Scope of the competing path:** pause covers the hosted inspection pilot
  and the generic `POST /api/agent/credential-use` path for
  `provider: "github"`. It does not disable unrelated pre-existing GitHub
  connection management/check routes or the separate code/publish credential
  used by workspace checkout, publication and review automation. Non-GitHub
  generic credential use still reaches the existing broker.
- **No live qualification:** no production, staging, live provider, real
  credential, host rollout or multi-use activation is included. L1/L2 bounded
  sessions remain design-only.

## Local verification

All commands run in `/Users/ladmin/WebProjects/cf-vault-pause`:

| Check | Result |
| --- | --- |
| `bunx vitest run test/auth-foundation.test.ts` | **85 passed** (including 14 hosted consent tests: 12 prior + 2 new pause/resume tests) |
| `bunx vitest run test/auth-foundation.test.ts -t 'hosted GitHub credential consent'` | **14 passed** |
| `bun test tests/agent-credential-consent.test.ts tests/ui-github-consent.test.ts tests/github-consent-mode.test.ts tests/agent-tool-config.test.ts tests/control-env.test.ts tests/work-register.test.ts tests/request-body.test.ts` | **43 passed** across 7 files |
| `bun run --cwd runtime/opencode test` | **64 passed** across 14 files |
| `bun run typecheck` | PASS (root, tests, worker tests, UI, qualification and runtime/opencode) |
| `bun run build:ui` | PASS |
| `bun run check:quality` | PASS: tenancy boundaries, lint ratchet (856 existing, no new debt), graders, strict types (189 existing, no new debt), DRY, telemetry, file size |
| `bun run check:client-bundle` | PASS (7 assets) |
| `bun run check:config` | PASS |
| `bun --no-env-file --no-install bench/hybrid/conformance/run.ts` | PASS: scoped conformance on workerd and Bun |
| `bun --no-env-file bench/hybrid/workflows/check.ts` | PASS: 415 source entries, 52 workflows, 23 check references |
| `bun test tests/portable-workflows.test.ts tests/portable-conformance.test.ts` | **95 passed** across 2 files |
| `PLAYWRIGHT_CHANNEL=chrome bun scripts/smoke-agent-switch.ts` | PASS at 1280/375/320 px (existing owner Settings/switch smoke; system Chrome channel used when cached Chromium revision differs) |
| `git diff --check` | Clean |

### Focused new Worker coverage

`test/helpers/agent-github-consent-pause.ts` (registered beside the existing
#930 helper) covers:

- **Paused denial and owner review/revoke:** active and pending requests exist;
  pause mode hides action controls via `inspectionPaused: true`, blocks the
  real already-running plugin for use/status/request/discover with
  `failed (423) [pilot_paused]`, blocks all agent consent actions, blocks
  generic `provider:"github"` credential use through both Worker and direct
  Settings DO calls, lets `provider:"resend"` reach the broker (409 missing
  credential, not paused), keeps owner list readable,
  refuses allow and deny, and lets the owner revoke pending and active requests
  with zero provider calls and no token in the list.
- **Pause, restart, resume and new approvals:** pause observed through owner
  list writes `{epoch: 1, paused: true}`; both DOs are aborted and the marker
  and history persist; paused use returns 423; resume active clears `paused`
  while keeping epoch 1; old approved use and old pending allow return
  `409 stale` with zero provider calls; a new request/allow/use succeeds,
  survives another DO abort/restart and makes exactly one synthetic provider
  call.
- **Pure mode/UI coverage:** `tests/github-consent-mode.test.ts` verifies
  tri-state parsing, default-off for unknown values, strict containment
  parsing/epoch revision and exact GitHub provider-body matching;
  `tests/ui-github-consent.test.ts` verifies paused actions/revoke and 423
  copy; `tests/control-env.test.ts` verifies paused and unknown values do not
  receive the container opt-in.
