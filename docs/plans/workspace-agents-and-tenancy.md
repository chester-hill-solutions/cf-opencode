# Workspace, agents and multitenancy

Status: proposed, 2026-11-18; reconciled with roadmap R1-5/R1-7 and the
credentials decision on 2026-11-19.

This maps the product from one global configuration to tenants, workspaces and
agents. It builds on the dormant naming layer already in `src/tenancy.ts` and
`migrations/0001_tenancy.sql`; it does not replace them.

## 1. Product model

- **Tenant** — the trust and billing boundary. One Slack team (or one paying
  organisation), one set of credentials, one budget, one default policy.
- **Workspace** — the tenant-level configuration surface: access to providers,
  source control, MCP, models, channels and limits. One workspace per tenant.
- **Agent** — a named, bound configuration inside a tenant: model, rules,
  access, repository scope, channel bindings. Work happens under exactly one
  agent.
- **Conversation** — a durable unit of work under one agent. It never moves
  between agents.

Naming warning: the product "agent" is not OpenCode's `agents` map. One product
agent owns one OpenCode runtime, and that runtime may define OpenCode subagents
(`agents` in `opencode.json`). Keep the UI vocabulary separate: "Agent" for the
tenant-bound thing, "Subagent" only inside an agent's runtime.

```
tenant ── workspace (config) ── agents ── conversations
   │                              │
   ├─ providers / MCP / skills    ├─ model, rules, access
   ├─ Slack team + channels       ├─ channel bindings
   ├─ budget, max containers      ├─ repo defaults
   └─ members + API tokens        └─ usage
```

## 2. What exists

| Piece | State |
|---|---|
| `src/tenancy.ts` | Tenant → agent → channel, conversation-key namespacing (`tenant:<t>:agent:<a>:<legacy>`), per-agent account seed key, D1 resolver. Dormant without `TENANCY` or a channel row. |
| `migrations/0001_tenancy.sql` | `tenants`, `agents` (name, repo, branch, model), `channel_bindings`. |
| `migrations/0002_agents.sql` | Agent identity columns (`description`, `enabled`, `is_default`, `updated_at`), one-default-per-tenant partial index, tenant/name index. Legacy repo/model columns stay but are no longer configuration. |
| `src/agents-api.ts` / `src/agent-records.ts` | `GET/POST /api/agents`, `GET/PUT/DELETE /api/agents/:agent`, and the existing `/settings` route. Identity is D1; model/rules/repository stay in the Settings DO. |
| `src/agent-channels.ts` | `GET/PUT/DELETE /api/agents/:agent/channels`. One agent per channel; reassignment is explicit (`?move=1`) and keeps `createdAt`; delete is scoped to the owning agent. |
| Settings | One global Durable Object: every call is `SETTINGS.getByName("global")`. Holds `workspaceRepo`, `model`, `permissions`, budget, containers, usage and vault secrets. |
| Auth | One `API_TOKEN` bearer for the whole deployment; MCP optionally falls back to it. |
| Vault | `workspaceID(env) = WORKSPACE_ID ?? "default"`; records are `vault:<workspaceId>:<key>`. |
| `src/secret-read-policy.ts` | Explicit allowlist of credential names the Settings DO will decrypt; everything else is `not-readable`, not an arbitrary key lookup. |
| `src/provider-egress*.ts` | Conversation-scoped `prx_` grant, credential injected outside the sandbox, one fixed upstream. This is the only working credential boundary; it is a spike, not a general proxy. |
| `src/tenancy.ts` (new) | `classifyConversationKey` returns `legacy | agent | invalid`; `isInvalidTenantConversationKey` is the shared rule every key boundary applies. `parseConversationKey` is a wrapper over the classifier. |
| `src/agent-settings.ts` | `GET/PUT /api/agents/:agent/settings`: D1 resolves tenant when bound, `default → global` while unbound, every other agent is 503 without tenancy. |
| `src/slack-ingress.ts` | With `TENANCY` bound, an unbound channel or resolver failure refuses and posts why; it never falls through to the legacy key. |
| `src/workspace-credentials.ts` | Pure credentials contract: scoped names, host/auth validation, policy grants, bounded probe enrichment, access projection. No storage or delivery yet. |
| `src/credential-store.ts` | Settings DO routes for credential metadata (`credential:<name>`), vault value (same key, unreadable by name), and grants (`credential-policy`). Put/rotate/delete/verify and policy CAS. |
| `src/credential-probes.ts` | Connector registry (`CredentialProbe`); empty until a real service probe is added, so `verify` reports `probed: false`. |
| `src/credentials-api.ts` | Public operator API: `/api/credentials`, `/api/policy` (D1-validated, version CAS), `/api/agents/:agent/access`. Secrets are never echoed. |
| `src/api-json.ts` | Shared operator-API shapes: bearer refusal, JSON object parsing, `{ error, code }`, 405. One copy, used by agents, channels and credentials. |
| Account seed | `accountStateKey()` exists, but `src/index.ts` still writes the legacy `account/state.tar.gz`; only the readiness path reads the namespaced key. |
| R2 checkpoints | `workspaces/<conversation-uuid>/` — the UUID does not carry tenant/agent. |
| UI | One settings page (Connection, Workspace, Model & runtime, Permissions); `/workspace/` is a usage dashboard; no agent entity anywhere. |

## 3. Target

### Storage and identity

- **Settings DO per scope**: the workspace is `SETTINGS.getByName("tenant:<t>")`
  and an agent is `SETTINGS.getByName("tenant:<t>:agent:<a>")`. The implemented
  `src/tenancy.ts` naming wins over this document's earlier `agent:<id>` sketch.
  The legacy `global` DO splits during migration: workspace-level fields
  (credentials, policy, members, limits, default agent) move to `tenant:<t>`;
  agent fields (model, permissions, repository, runtime cadence) move to
  `tenant:<t>:agent:default`. Retain `global` read-only until the cutover is
  verified, then delete it.
- **A workspace DO must exist before any `tenant:` conversation key is
  reachable.** Settings, vault and budget move in the same vertical as agent
  routing; the roadmap forbids leaving `tenant:` keys live while those stay
  global.
- **D1 owns identity**, not configuration: tenants, agents, bindings, API
  tokens, audit. Configuration stays in the agent's Settings DO so a save keeps
  the existing `version`/restart semantics. Agent identity is
  `id, tenant, name, description, enabled, default`; model, rules and repository
  are configuration and never columns.
- **First-run tenant bootstrap.** Until scoped tokens exist, `POST /api/agents`
  derives the tenant from `WORKSPACE_ID` (default `default`) and inserts the
  tenant with `slack_team_id = 'local:<id>'`. That sentinel is promoted to the
  real team id when a Slack install arrives. It is the only implicit tenant and
  R1-6 replaces it with the token's tenant.
- **Deleting an agent removes identity and channel bindings only.** Its Settings
  DO, conversations and checkpoints are retained and reported as such; purge is
  the later export/delete flow, not a side effect of `DELETE /api/agents/:id`.
- **Vault namespaces**: workspace credentials live under `vault:<tenant>:…`;
  provider, GitHub, MCP and skill credentials stay agent-scoped under
  `vault:<tenant>:<agent>:…`. Remove the env fallback once tenancy is on; fail
  closed instead of reading `default`.
- **R2 keys**: `tenants/<t>/agents/<a>/workspaces/<conversation>/...`,
  `.../account/state.tar.gz`. Keep the legacy `account/` and `workspaces/`
  prefixes readable until the backfill ships.
- **Conversation keys** stay namespaced by the existing helper. A conversation's
  agent is derived from the key, never from ambient request state.

### Access

- API tokens are stored hashed in D1 with `tenant_id` and a role
  (`workspace-admin`, `agent-operator`, `agent-readonly`). One token maps to one
  tenant; it cannot address another tenant's agents.
- Slack: the team binding is the tenant; each channel binding is an agent. One
  channel maps to exactly one agent; reassigning is an explicit `?move=1`, never
  a silent steal. Binding does not require the tenant's `slack_team_id` to match
  the requested team: the sentinel exists until an install promotes it, and the
  binding row is what routing reads.
- If `TENANCY` is bound, a channel with no binding or an unavailable resolver is
  refused with an explicit message instead of falling back to `default`. The
  same rule applies to interaction buttons: once tenancy is bound, an action
  whose key is not a valid agent key is refused rather than dispatched.
- **Direct messages need a team-level default agent.** A DM has no channel
  binding to resolve, so strict mode has nothing to look up. Migration `0002`
  adds `agents.default`; until it exists, strict mode refuses DMs with the same
  guidance instead of falling back to global settings.
- A conversation key that begins with `tenant:` but does not classify as a
  valid tenant/agent/legacy tuple is **invalid**, never legacy. Every key
  boundary (API, MCP, collector, Slack) refuses it.
- **Credentials are workspace-level; access is granted per agent.** A key is
  stored once with a scoped, immutable name (`callcaster.live`), never on an
  agent. The workspace policy records which agents may use which credential.
  An agent editor cannot widen its own access; only a `workspace-admin` write to
  the policy can. There is no fallback from an agent grant to a workspace-wide
  or legacy credential.
- **A credential value never enters the sandbox.** Delivery is the egress proxy
  contract (`src/provider-egress*.ts` pattern): the sandbox receives the
  credential's name, base URL and env-free capability record; the proxy resolves
  the value, checks the destination against the credential's host allowlist and
  injects it. Until that generalisation lands (R1-7), a stored credential is
  granted but `delivery: "unavailable"`; the agent is told so instead of being
  given a key or a false success.
- The non-removable deny floor (deny commands, state root, secrets) stays
  global. An agent's rules may add or narrow; they may not remove it.

### Config mapping

| Product field | OpenCode config |
|---|---|
| Agent model | `model` (provider/model[#variant]) |
| Agent rules | `permissions` (ordered rules; global denies appended last) |
| Tool/provider/MCP/skill access | `policies` (`tool.use`, `provider.use`, `mcp.use`, `skill.use`, …) |
| Subagents | `agents.<id>` (`model`, `permissions`, `system`, `mode`, `steps`) |
| Default agent | `default_agent` |
| Workspace defaults | `WORKSPACE_REPO`/`WORKSPACE_BRANCH` removal; per-conversation selection |

`writeOpencodeConfig()` currently writes only `{ model, permissions }`. It needs
the agent record and the policy set; the container contract already receives
settings through `/configure`.

### Credentials, enrichment and grants

A credential is a workspace record, not a secret on an agent:

```json
{ "name": "callcaster.live", "service": "callcaster",
  "baseUrl": "https://callcaster.ca", "hosts": ["callcaster.ca"],
  "auth": { "scheme": "bearer" },
  "enrichment": { "status": "verified", "handle": "chester-hill-solutions",
    "scope": { "workspace": "269bb842-…", "environment": "live" },
    "capabilities": ["campaigns:read", "campaigns:send"],
    "notices": [{ "text": "results require a user session; a workspace key gets 403",
                  "source": "probe", "at": 1795000000000 }],
    "verifiedAt": 1795000000000 },
  "createdAt": 1795000000000, "updatedAt": 1795000000000, "version": 1 }
```

- `name` is the scope: `^[a-z][a-z0-9-]{0,31}(\.[a-z][a-z0-9-]{0,31}){0,2}$`,
  immutable. Two keys of one service coexist (`callcaster.live`,
  `callcaster.test.readonly`) without a second resource.
- `service` selects the connector and its probe. It is not derived from the
  vendor's key format.
- Enrichment is filled by calling the service, not by asking the operator for a
  label. A probe is bounded (timeout, no redirects, size cap) and may return only
  `handle`, `scope`, `capabilities` and `notices`. Observed notices are advisory,
  labelled untrusted in the model projection, and never affect a grant.
- The value lives in the vault and is write-only. No read route, log, event or
  model projection returns it; `decideSecretRead` stays unchanged.
- A one-time browser link is the human path: `POST /api/credentials/link`
  returns `https://<origin>/connect/<token>`; the token is 32 random bytes,
  stored hashed with a 10-minute TTL, single use, and never contains the secret.
  Completing the form stores the credential and adds the grant. This is what
  replaces pasting a key into Slack. `peek` shows the service without consuming;
  expired links are swept when the next link is created, so an unopened link
  does not accumulate.
- Storage: metadata at `credential:<name>` in the workspace Settings DO, the
  value at vault key `credential:<name>`, and grants in `credential-policy`. A rotate
  replaces only the value and bumps `version`. `verify` reports
  `probed: false` until a service probe is registered, so an unverified key is
  never presented as checked.

The policy is agent-centric because that is the runtime question:

```json
{ "version": 4, "agents": { "research": { "credentials": ["callcaster.live"] } } }
```

`GET /api/agents/:agent/access` projects the grant with enrichment and a
`delivery` flag. That projection, not the vault, is what `/configure` consumes.
Unknown references fail validation; deleting a credential that is referenced is a
409 unless the caller cascades. A grant change bumps the affected agents' config
version; revocation applies at the next configure, or immediately with
`drain: true`.

## 4. Screens

### Workspace (tenant)

- **Access**: Slack installation, GitHub account, provider credentials and live
  model catalogue, MCP servers, skills/plugins, and **workspace credentials**:
  name, service, enrichment, status, and which agents hold a grant. Credential
  entry is a link flow, never a field that echoes the value back.
- **Defaults**: default agent, default model, optional default repository and
  branch.
- **Limits**: tenant daily budget, max concurrent containers, polling and
  streaming.
- **People and tokens**: members, roles, API tokens (create/revoke, last used).
- **Usage**: today's reported spend, reservations, unknown-cost receipts
  (moved from the old `/workspace/` dashboard).

### Agents (tenant)

- **List**: name, model, bound channels, today's spend, last activity, enabled.
- **Editor**:
  - Identity: name, description, enabled, default-agent marker.
  - Model: provider/model/variant, subagent defaults.
  - Rules: presets (`read-only`, `coding`, `research` from
    `docs/plans/agent-permissions-and-transcripts.md`) plus per-agent
    allow/ask/deny patterns.
  - Access: read-only projection of the workspace grants. Editing access is a
    policy change, not an agent-settings change.
  - Channels: Slack bindings for this agent.
  - Usage: spend, reservations, conversations.
  - Danger: disable, rotate credentials, delete (after its conversations are
    archived).

### Settings and onboarding

- `/settings/` keeps deployment mechanics (API token to the Worker) and can
  redirect into Workspace once tenancy is on.
- Onboarding becomes per tenant: create the tenant, connect access, create the
  first agent, finish. The existing four steps map onto the same data.

## 5. Routes

| Route | Purpose |
|---|---|
| `/workspace/` | Tenant configuration (replaces today's usage dashboard) |
| `/workspace/usage/` | Usage and reservations |
| `/agents/` | Agent list |
| `/agents/<id>/` | Agent editor |
| `/onboarding/` | Per-tenant first run |
| `GET/POST /api/tenants` | Tenant metadata and members |
| `GET/POST /api/agents` | Agent registry |
| `GET/PUT/DELETE /api/agents/<id>` | Agent identity; delete retains settings, conversations and checkpoints |
| `GET/PUT /api/agents/<id>/settings` | Agent configuration (agent Settings DO) |
| `GET/PUT/DELETE /api/agents/<id>/channels` | Slack bindings |
| `GET/POST /api/credentials` | Workspace credential metadata; create is write-only |
| `GET/PUT/DELETE /api/credentials/<name>` | Read metadata, rotate, delete (409 while granted) |
| `POST /api/credentials/<name>/verify` | Re-probe and refresh enrichment |
| `POST /api/credentials/link` | One-time browser link that stores a value and grants it |
| `GET/PUT /api/policy` | Workspace grants, administrator only |
| `GET /api/agents/<id>/access` | Effective grant projection for one agent |
| `POST /api/tenants/<id>/tokens` | Issue a scoped token |

## 6. Migration phases

0. **Now** — repo-optional settings/onboarding. No tenancy behaviour changes.
1. **R1-5 vertical (one cutover, not two).** D1 binding + `0002` (agent
   columns, tokens, audit); workspace DO `tenant:<t>` and agent DO
   `tenant:<t>:agent:<default>` split from `global`; per-agent account seed;
   per-agent vault namespace; `writeOpencodeConfig` takes the agent record;
   strict channel resolution fails closed when `TENANCY` is bound. No `tenant:`
   conversation key is exposed until every item here is done.
2. **Credentials and policy.** Workspace credential records, scoped names, the
   probe interface and enrichment, the policy document and grant projection.
   Storage and API only: `delivery` reports `unavailable` until step 3.
3. **Proxy delivery (R1-7).** Generalise the `ProviderEgress` pattern to
   workspace credentials: name-addressed route, host allowlist from the record,
   per-conversation token, no fallback to direct egress. This is the only step
   that lets an agent use a key.
4. **Auth and onboarding** — hashed tenant tokens, OAuth state carrying the
   tenant, first-run creates the workspace and default agent.
5. **Screens** — Workspace and Agents, built against the new API. Keep the old
   settings UI as a redirect until parity.
6. **Slack** — channel-binding admin, fail-closed unbound channels, `!connect`
   link flow, per-agent Slack credentials if the app limit allows it.
7. **Isolation hardening** — R2 key backfill, legacy seed removal, per-tenant
   usage rollups, audit coverage, delete/export flows.

## 7. Invariants

- A conversation belongs to one agent for life. A cross-namespace resume is a
  bug, not a feature.
- Credentials belong to the workspace; grants belong to the policy. An agent
  cannot create, read or widen a credential.
- No credential fallback across agents or from agent to legacy.
- No credential value reaches the sandbox, its environment, argv, files or
  logs; delivery is proxy-only.
- Enrichment is data. Probe-sourced facts may be shown to a model; observed
  notices are labelled untrusted and never change a grant.
- The deny floor is not configurable per agent, only extendable.
- Every storage key, R2 key and vault record carries tenant and agent.
- Tenancy-off keeps working: the `default` agent is just another agent.
- Every credential read, binding change and token issue is logged without the
  secret.

## 8. Open decisions

Resolved by the 2026-11-19 credentials reconciliation:

- **Repository scope (was 2):** per conversation, with an optional workspace
  default. This is what the code already does; it is not reopened.
- **Settings split (was 7):** split `global` online into `tenant:<t>` and
  `tenant:<t>:agent:default`, retain `global` read-only until the cutover is
  verified, then delete it. No export/import.
- **Budget (was 3):** one tenant-level cap with per-agent settings beneath it.
  Usage and holds carry tenant + agent identity from the start; R1-8 may add
  per-agent sub-caps without changing keys. The cap itself stays a tenant
  promise, so no agent can exhaust the account.

Still open:

1. Is a tenant exactly one Slack team, or can one team own several tenants?
2. Per-agent Slack apps vs one app with channel bindings (workspace app limit).
3. Do members exist now, or is a tenant one operator with several tokens? R1-6
   owns scoped tokens; until then the single bearer is an operator token.
4. Final route naming: `/workspace/` config + `/workspace/usage/`, or keep
   `/workspace/` for usage and put config under `/settings/`?
5. Which services get a probe first? The connector interface is generic, but the
   first probe needs a real service; `callcaster` is the transcript's case.
