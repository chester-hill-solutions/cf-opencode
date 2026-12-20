# R2-9 hosted GitHub credential consent — local evidence (2026-12-19)

- **Scope:** H1–H3 hosted delegated `github.repository.inspect` for one owner-approved,
  single-use inspection through the existing agent-scoped GitHub connection DO.
- **Branch/worktree:** `feat/vault-github-consent` in `cf-vault-consent`, based on
  `1731c5a` (reader-first Vault pins and credential broker packages).
- **Pilot flag:** `VAULT_GITHUB_CONSENT === "1"`; absent or any other value keeps the
  browser routes, agent tool and generic GitHub credential use unchanged/default off.
- **Local checks only.** No production rollout or live provider qualification.

## Agent workflow

With the pilot enabled, only a namespaced conversation already allowed by
`AGENT_TOOLS_CONVERSATIONS` receives the runtime opt-in on container startup.
The tool requires the existing agent tool origin and scoped token. Registration
does not probe the host or grant permission. The host checks access on each call.

1. The owner sends a message in the signed-in Work conversation.
2. The agent calls `github_repository_inspection` with action `request` and
   repository `owner/name`. The host creates the request ID.
3. The owner opens Settings → GitHub → View GitHub connection and allows once or denies.
4. The agent checks `status` with the request ID, then calls `use` if approved.
   The request ID is the default idempotency key. Check status after an unknown
   outcome; do not repeat the provider operation. Use `release` to cancel or
   relinquish unused access. The owner can revoke unused approval in Settings.

## Implementation

- **Contract and host boundary:** `src/agent-credential-consent.ts` defines strict
  command/decision/agent-input parsers, safe owner/agent projections (no credential ref
  key, secret or free text) and identity/binding checks.
- **Signed browser-session binding:** the Worker stamps HMAC-SHA256
  `x-aboiteau-consent-session` onto browser conversation messages when the pilot is on.
  The Conversation DO verifies it, binds it to the exact conversation, tenant and agent and
  caps the request and lease at the signed session expiry. It persists the binding for `/agent/credential-consent`; tampering or a wrong agent fails closed.
- **Durable ledger:** the existing GitHub connection DO (`https://settings/github/consent`)
  uses CHS `createKeyValueDelegationStore` over DO storage with
  `agentVaultWorkspace(agent)`, `createDelegationLedger` and
  `createCredentialOperation`. `recheckCurrent` reads `github:metadata` inside the
  approval/admission transaction and verifies the credential revision, canonical
  resource, policy revision, and credential expiry.
- **Fixed inspection:** `inspectGrant` adapts the existing PAT/App check to the CHS
  strict `GitHubInspectOutcome` contract; admission is the final point before dispatch,
  `operationId` deduplicates concurrent/retried uses, and `finish` records
  `succeeded`/`refused`/`uncertain` without refunding the lease. No raw credential is
  returned or logged.
- **Routes:** owner browser `GET /api/agent/credential-consents` and
  `POST /api/agent/credential-consents/decision` (allow/deny/revoke) require
  `github.manage` and agent/session selection; agent tool
  `POST /api/agent/credential-consent` requires the Conversation DO control token plus the
  stored signed owner session; the broker rechecks live D1 session, active workspace
  selection and role before every action. A failed `currentGithubAccess` check denies the
  action.
- **Competing routes:** with the pilot enabled, the generic
  `POST /api/agent/credential-use` path refuses `provider: "github"` before vault read
  with `403 pilot_consent_required`.
- **Settings UI:** `web/settings/github-panel.tsx` includes
  `GithubConsentPanel` for pending/recent approvals, Allow once / Deny / Confirm revoke,
  stale/expired/uncertain messaging and no credential display; disabled or missing pilot
  renders nothing.

## Local verification

The agent-switch smoke initially detected unexpected approval reads on default-off
hosts. Settings now waits for an explicit opt-in from GitHub connection metadata.

[Initial PR CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/50571316973)
stopped at the #482 workflow inventory. Registered the consent tool and agent/owner
routes, added inventory mutations, and verified the scoped edit smoke on both
workerd and Bun locally. The runtime suite passed 62 tests. The workflow,
portability, startup and work register suite passed 121 tests.

| Check | Result |
| --- | --- |
| `bun test tests/work-register.test.ts tests/agent-credential-consent.test.ts tests/ui-github-consent.test.ts tests/request-body.test.ts` | 24 passed (contract parsers/projections, UI helpers, TODO register). |
| `bunx vitest run test/auth-foundation.test.ts --testTimeout=60000` | 77 passed, including the 6 new hosted consent Worker tests (the default targeted 6-test run also passed; the shared host was under heavy load during the full run). |
| Frozen final install | Root `bun install --frozen-lockfile --ignore-scripts` at `1731c5a`; `vault@0.11.0`, `credential-catalog@0.5.2` and `credential-broker@0.1.2` match their archive contents (only Bun's `.bun-tag` metadata differs). Temporary test pins and backup manifest/lock changes were removed before fast-forward. |
| `bun run typecheck` | PASS (root, tests, worker tests, UI and qualification projects; runtime/opencode deps installed frozen without tracked changes). |
| `bun run build:ui` | PASS; settings assets rebuilt. |
| `bun run check:quality` | PASS — tenancy boundaries, lint ratchet (no new debt), graders, strict-types (189 existing, no new), DRY (48/406, 30/270), telemetry and file-size. |
| `bun run check:client-bundle` | PASS (7 assets). |
| `bun run check:config` | PASS. |
| `git diff --check` | Clean. |

### Worker test coverage (synthetic GitHub fixtures)

New `test/helpers/agent-github-consent.ts` (registered through the existing
`registerGithubTests` helper without editing the large auth suite header) covers:

- Default-off: browser list/decision and agent consent tool return 404; generic
  credential use is not blocked by the pilot flag.
- Allow once: pending list view, owner allow, one inspected repository
  `accessible: true`, safe idempotent replay, second operation refused (409 consumed),
  no plaintext token in storage/responses/logs, receipt/status projection.
- Denial, revoke, pending expiry, lease expiry and tampered stored session all fail
  closed with zero provider calls.
- Connection revision staleness, post-approval replacement, missing connection,
  cross-agent request isolation, revoked session and resource mismatch fail before
  provider I/O.
- Concurrent duplicate uses serialise through DO transactions to one provider dispatch;
  Conversation and GitHub DO abort/restart still preserve the signed session and ledger,
  then one inspection succeeds.
- Generic GitHub credential use is refused with `pilot_consent_required`; invited
  administrators are denied browser consent management and agent consent requests.

## Limits / handoff

- Synthetic GitHub fetch and test auth only; no live GitHub provider call, hosted
  deployment, or production flag enablement.
- Owner approval is bound to the requesting owner user; only the owner role receives
  `github.inspect`/`github.manage`. Revoking after admission cannot recall the in-flight
  provider request, matching the durable state machine; the UI only offers revoke for
  active leases and shows uncertain admitted outcomes for reconciliation.
- Independent review, merged CI and hosted qualification remain pending.
