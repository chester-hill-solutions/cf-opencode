# R1-9 cross-tenant isolation matrix — local regression evidence (2026-12-15)

**Grade:** local Worker/Durable-Object/R2 regression evidence only. **G1 remains
OPEN.** This note and the matrix tests are not a deployed multi-tenant receipt
and must not move the gate ledger.

Branch `test/r1-9-isolation-matrix`, based on `origin/main` (`e5ad70a`).
Fixture: [`test/helpers/isolation-matrix.ts`](../../test/helpers/isolation-matrix.ts)
(tenants `iso-a` / `iso-b`, agents `iso-a1` / `iso-a2` / `iso-b1` / `iso-b2`,
bound channels, all three key scopes, reset/seed helpers, D1 fault wrapper,
conversation spy and Better Auth browser-session helper).

## Matrix cases

| Requirement | Matrix test file(s) | Local coverage |
|---|---|---|
| 1. Identity / resolver | `test/tenancy-isolation-identity.test.ts` | Unknown, absent, unbound, invalid and stale-team bindings; deleted agent/binding; absent/malformed/unknown/tampered/revoked/expired/operator/legacy bearer keys; namespace, cross-tenant, cross-agent, cross-channel and capability denials; missing `TENANCY`; D1 error/timeout during header auth, tenant scope resolution, Slack resolution and browser session read/binding/CSRF. Every case asserts typed status, no DO call, and no fallback. |
| 2. State / events / listings | `test/tenancy-isolation-state.test.ts` | Cross-tenant and cross-agent denial before the DO for state, context, debug, turns, reply, events with `Last-Event-ID`, questions, permissions, replay, steer, cancel; identical denial for existing and absent foreign keys; real DO state isolation; registry, usage, preferences and operator settings listings scoped; positive controls. |
| 3. Settings / vault / seeds | `test/tenancy-isolation-storage.test.ts`, `test/tenancy-isolation-state.test.ts` | Per-agent/tenant Settings DOs, encrypted vault secrets at rest, provider connection ciphertext/accounts, preferences/internet policies, account-seed R2 keys and actual container seed injection (own agent only, sibling/B/legacy seeds never delivered), sibling agent isolation. |
| 4. Checkpoints / recovery / workspace | `test/tenancy-isolation-storage.test.ts` | R2 checkpoint objects are listed/deleted/read only under their conversation prefix; foreign manifest, legacy key and source checkpoint metadata are refused before object reads; concurrent A/B workspace repository bindings remain separate; cross-tenant repository read/write, publish, review restore, recovery, source checkpoint and migration routes denied before the DO; owner identity and workspace credential namespaces scoped. |
| 5. Interactions / revocation | `test/tenancy-isolation-interactions.test.ts` | Cross-tenant answer, deny, cancel, steer, interrupt, clear-queue and delete denied before the DO with own-tenant positive controls; key revocation immediately denies all reads/writes/listings/usage/preferences while the running state marker and Settings reservation hold stay truthful; SSE closes with bounded `api_key_revoked` error within 3s and cancels upstream; D1 failure during SSE revalidation closes with `api_keys_unavailable`. |
| 6. Concurrency / quotas | `test/tenancy-isolation-quota.test.ts` | Concurrent A/B lease acquisitions against agent/tenant/account caps; A exhausting tenant caps does not admit B; account safety cap; container-minute metering and USD/storage ceiling hooks scoped per tenant; A/sibling cannot renew/release/steal B's lease; downgraded container and minute limits refuse renewal for A while B remains renewable; missing/corrupt/timeout quota authority returns unavailable/503 and creates no lease. |
| 7. Runtime / OS boundary | Existing R1-7/R1-7a evidence | Deliberately not duplicated here. See [R1-7 traversal matrix](r1-7-traversal-matrix-2026-12-14.md) and [R1-7a native outbound proof](r1-7a-native-outbound-proof-2026-12-15.md). Still requires deployed receipts for G1. |
| 8. Operator / audit | `test/tenancy-isolation-operator.test.ts` | Browser session bound to A denied on B conversations/mutations/preferences/usage/registry/keys/agent switching; CSRF/origin and tenant-mismatch denial; session revocation closes access; tenant keys cannot call operator provisioning, secrets, password reset, internet/budget, reconciliation, migration or cross-tenant key management; key list/edit/revoke and admin logs/errors/MCP tools contain no full token, secret, digest, vault credential or other-tenant marker; concurrent A/B MCP calls keep separate principals; revoked key denied by MCP and HTTP. |

Existing tenant tests continue to provide complementary local coverage
(`tests/tenancy-isolation.test.ts`, `tests/tenancy.test.ts`,
`test/tenancy-d1.test.ts`, `test/tenancy-admin.test.ts`,
`test/tenancy-seed.test.ts`, `test/agent-settings.test.ts`,
`test/api-key-enforcement.test.ts`, `test/tenancy-quota.test.ts`,
`test/workspace-access.test.ts`, `test/mcp.test.ts`,
`test/checkpoint-*.test.ts`).

## Bugs found by the matrix (reported before fixes)

A board note was filed in the primary workspace before changing production
code. Each failing case now has a regression test in the matrix suite.

| # | Failing case | Source before fix | Fix |
|---|---|---|---|
| 1 | Tenant-scoped key + D1 error/timeout during `/api/usage` or `/api/agent/preferences` agent-scope ownership lookup threw from `resolveAgentForScope` instead of returning 503 | `src/api-key-http.ts` `resolveAgentForScope` called `defaultAgentID` / `agentBelongsToTenant` without catching D1 failures | Wrap scope resolution in try/catch and return typed 503 `tenancy_unavailable` |
| 2 | `ConversationCheckpoints.latest()` returned a foreign conversation's R2 object when `checkpointManifest.workspace.key`, `state.key` or legacy `checkpointKey` pointed outside the conversation prefix | `src/conversation/checkpoints.ts` `latest()` fetched manifest keys without a prefix check | Added `assertOwnedKey` for manifest workspace/state and legacy keys before any bucket read |
| 3 | D1 failure during Browser session read (Better Auth `getSession`) threw `APIError: Failed to get session` out of the Worker instead of failing closed | `src/auth-session.ts` `authenticateSession` rethrew non-`AuthConfigError` exceptions from `readBrowserSession` | Catch session-store failures and return 503 `session store is unavailable` (no cookie/bearer fallback) |

## Local vs mocked/deployed boundary

**Real local runtime (workerd/Miniflare in this repo):** Worker route table,
D1 migrations 0001/0002/0004/0005, real Settings and Conversation Durable
Objects, real R2 `CHECKPOINTS` bucket, real API-key hashing/lookup/revocation
and scope predicates, real Better Auth email sign-up/session/CSRF flows, real
Settings vault/provider ciphertext storage and real workspace repository DO
state.

**Simulated or mocked locally:**

- D1 outages/timeouts are injected wrappers around the real binding
  (`faultyTenancy`, `failingD1`); there is no real network D1 outage.
- Container seed injection uses a fake container transport (no container or OS
  process); only the Worker/DO readiness path is exercised.
- MCP conversation responses use a fake `CONVERSATION` binding; MCP
  authentication/scope/concurrency/envelope behavior is real.
- Quota authority tests call the core module directly against real D1; no
  deployed HTTP quota route exists yet (see gaps).
- No real Slack, GitHub, model/provider, browser extension or external network
  calls are made in the matrix; provider credential marker tests are synthetic.

**Requires deployed/staged receipts (G1 remains OPEN):**

- Two tenants running concurrently in separate real containers/workspaces, with
  deployed D1 bindings and real container credential/egress boundaries.
- Every matrix row repeated on the deployed candidate, including
  resolver-outage probes (absent/missing/errored D1, bindings, Slack/team
  state), real key revocation on live API/SSE and live MCP transport.
- R1-8 deployed quota enforcement and lease authority once HTTP/conversation
  route wiring lands; R1-5 deployed verification; R1-6 live revocation;
  R1-7/R1-7a real-container OS/credential/egress proof (existing evidence is
  for the pinned fixture only); R1-3 deployed lifecycle.
- Artifact revision, environment, exact commands and raw results captured as
  receipts before touching the roadmap/G1 ledger.

## Gaps discovered (not closed by this matrix)

1. **Quota route/lease wiring:** `src/tenancy-quota.ts` core is merged and
   tested, but current `origin/main` has no `/api/limits`, `/api/usage`
   limits projection, conversation lease use of the quota authority, or
   operator quota routes. R1-9 quota tests therefore exercise the core
   authority and typed response helpers, not deployed HTTP/lease wiring
   (R1-8b/R1-8 route wiring remains open).
2. **Per-tenant storage ownership/quota ledger:** R2 checkpoint keys are
   conversation-based (now prefix-checked on read/restore); there is no live
   storage bytes/objects ownership ledger over checkpoints, seeds, tenant DOs
   and registry, and no write-path storage quota enforcement. Only
   `evaluateStorageCeiling` pure hook and object-prefix/seed isolation are
   locally verified (R1-8b remains open).
3. **D1 wall-clock timeout bound:** D1 errors and rejected timeout errors fail
   closed, but auth/scope/resolver queries do not wrap D1 calls in their own
   timeout/AbortSignal; a D1 promise that never settles is not locally bounded.
   Deployed behavior depends on D1/runtime timeout behavior and needs a live
   receipt.
4. **SSE revocation latency:** API-key SSE revalidates on a bounded 1s
   interval (max lifetime 15m). A key revoked between ticks can have events
   already in flight delivered until the next tick closes the stream; the
   matrix asserts closure within 3s, terminal `api_key_revoked`/`api_keys_unavailable`
   frame, upstream cancellation and no delivery after closure. Immediate
   zero-window revocation would need a different invalidation mechanism.
5. **Container seed proof** is a local fake-transport probe; actual container
   process/OS filesystem environment checks remain R1-7/R1-7a deployed evidence.
6. Browser Better Auth sign-up/session is local D1; deployed cookie/domain/CSRF
   configuration and session-store outage behavior still require the deployed
   G1 receipt.
