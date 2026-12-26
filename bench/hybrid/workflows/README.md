# Workflow coverage and gaps (#482)

Run from the repository root after the frozen Bun install:

```sh
bun bench/hybrid/workflows/check.ts
bun bench/hybrid/workflows/check.ts --json
bun test tests/portable-workflows.test.ts tests/portable-conformance.test.ts
bun test tests/portable-workflows.test.ts -t 'injected registered capability'
bun bench/hybrid/workflows/check.ts --qualify --json
```

The first two commands check the source inventory. The tests change registrations, permissions and evidence in memory. The isolated injection registers `mcp:fixture_without_oracle` and tries both a new workflow without a reviewed oracle and a borrowed settings oracle. Both must fail. The final command **must exit 1** with JSON on stdout and blocked counts on stderr. This checker has no host receipt verifier. It rejects a missing workflow or a self-declared verified result.

## Frozen coverage before optimization

At source base `4a10bf7`, the prior inventory counted 245 entries, 41 workflows and 15 check references. The [reviewed baseline](baseline.json) covers **419 registrations and guards, 54 required workflows, 25 scoped check references and 18 documented method/path pairs**. The 44 current, five proposed and five disabled workflows are all required. Counts are not counts of callable endpoints. Current means registered in source subject to the stated conditions, not enabled on any deployment.

| Profile | Partial synthetic | Missing | Blocked | Evidence still needed |
| --- | ---: | ---: | ---: | --- |
| Current Workers | 14 | 40 | 54 | Per-path positive and negative outcomes, durable effects and recovery under #477 |
| Standalone Bun/PGlite | 4 | 50 | 54 | Same corpus under #477, independent durability under #456 and portable scheduling under #458/#487 where applicable |

A denial-only witness does not earn a positive result. The cleanup fixture proves a 409 preserves state during uncertain accounting. Successful deletion is missing on both hosts. For mixed checks, `operation` identifies the additional assertion or helper call required alongside `assertion`. The [#477 consumer](../conformance/README.md) exercises one edit and inspection pair on local workerd and Bun with a SQLite object fixture. Its lost-reply smoke covers the file workflow only. The separate Fetch profile checks scoped effects on disposable hosts. The memory denial test exercises cold Worker commands with a second or absent actor and checks the original notes after rejected deletion. Identity remapping remains open under #469.

## Read the matrix

Join each `registrations[].workflow` to `workflows[].id`. `file` and `line` locate the discriminator or reviewed source anchor. `mode`, `inputs`, `requiredCapabilities`, `effects`, `budget`, `timeout`, `retry` and `failure` describe the family. A read need not exercise its sibling write. `director`, `authorizer`, `executor`, `reviewer`, `parent` and `record` name required roles and trusted records. Unknown or legacy facts stay unknown. A tenant, conversation or turn ID cannot supply an actor.

`oracle` names the owner and the required success, refusal and data authority. Resolve `current`, `candidate` (standalone) and `denial` through `evidence` to the runnable command, named test and assertion. The source check tests their presence, not runtime success. For browser replay build the UI and provide local Chromium per the smoke instructions. Missing proof means no bound witness here, even if another test exists. `profiles.*.blockers` names the issue for every missing or partial proof, including unverified policies, deadlines, delegated families and platform support. Never copy a test result across registrations or profiles.

`apiKeyCapability` is the operation-level requirement, not an access decision. Check tenant, agent, channel, current grants and the actual ingress separately. The inventory reuses the API-key classifier and workspace role permissions. Operator-only recovery, accounting, debug, runtime upgrade and project setup are not key permissions. Browser checks, scoped grants, signed Slack and GitHub requests, tool peers and collector authority are distinct. Slack workspace changes require the configured check channel; allowlisted review-only access cannot publish.

`GET` and `PUT /api/agent/preferences` have separate ingress checks. `keyPreferences` requires a live scoped key; only PUT needs `settings:write`. The `browser:` operations use `agent.configure` in the selected workspace. A browser permission cannot authorize a key or vice versa.

`providerModels`, `provider` and `providerRetained` are disabled by default (`PROVIDER_CHANNEL_MODES=off`). Their `rollout` maps `model`, `agent`, `both`, `brokered-agent` and `brokered-both`. Brokered settings require an isolated agent key; model keys stay unbrokered. A matching live key is still required. The checker reads the JSONC default and guards the issuing and authorization predicates, including mode and broker selection.

## Recovery and outstanding work

- **Check original request**: #442 shipped creator-only `GET /api/recent-requests` on a fresh sign-in without re-entering a draft. It returns status references, not a prompt or a signed coding result. The Worker fixture checks restart, one dispatch and one settled charge, and refuses disclosure after revocation during a read. Count this separately from exact-input `POST .../messages/replay`, new submission and `POST .../workspace/automation/run?lookup=1`. #449 restored the intercepted browser replay smoke. A missing or uncertain result does not allow another effect. Unresolved holds remain under #459. The #502 fixture cannot establish full attribution.
- **Cleanup**: #450 addressed archived Work orders. Deleting a conversation differs from discarding a disposable workspace or forgetting an explicit note. Deny deletion with uncertain accounting. Memory quality remains #474. Slack image acceptance cannot establish web Chat and Context media (#470).
- **Authority**: [#502 closed after main verification at 1435cf8](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49941050073). Its [current Worker episode](../../../test/portable-authority.test.ts) links retained steering through restart and rollover and refuses invented attribution. The [reference contract](../authority/contract.test.ts) does not establish real directing, authorizing, executing and accepting actors. Keep approval, trigger, review, publication, cancellation and reconciliation refusals separate. #701 verifies offline retained Git source and atomic settlement; trusted production signing and owner-facing private recovery remain #695.
- **Runtime**: #439 owns deadlines, #440 Slack context and #134 delegation. #483 owns the shared execution contract, #484 process control, #485 isolated edits, #486 interactive access and #194 Linux browser handover. Check broker authority under #467. #487 covers portable lifecycle jobs. Branch MCP including its UI resource is disabled by default. Legacy direct agent publication is retired: an authorized request receives 409, not an approved publication.

## What discovery checks

[Discovery](discover.ts) and the [Blood extractor](blood.ts) read supported TypeScript registrations and Blood decision tables, CLI commands, web build outputs, browser allowlists, MCP tools and resources, Slack commands, delivery modes, job handlers and tool manifests. `entry:`, `prefix:`, `forward:`, `boundary:`, `browser:` and `admission:` are guards or forwarding evidence. The README and API-key runbook's explicit method/path pairs must resolve to concrete operations; a prefix or allowlist alone is insufficient.

[Delegated mappings](delegated.ts) enumerate reviewed methods and parameterized paths where several handlers jointly dispatch a request. Their anchors are not a general program analysis. Workspace file tools must register each manifest entry exactly once through `tools.add`, including the read factory. Extra, omitted, dynamic and duplicate names fail. The baseline pins selected TypeScript routing expressions, method guards, path constants, regular expressions and permission declarations by file. For the decision modules and host bindings listed in `decisionFiles`, it hashes the entire source text, including whitespace and comments. Discovery does not run Wasm. Workflow commitments separately pin owner, authority, mode, outcome, negative case, gaps, sorted registrations and any current, standalone and denial bindings. Both use the first 24 hex characters of SHA-256 over source text or serialized JSON and detect drift, not authenticity. Review the source diff and add a mutation before changing a commitment. Inspect `routingSignatures(read)` and `flows.map(row => [row.id, obligationKey(row)])` from the modules here; update only reviewed entries.

New files, unsupported dispatch syntax, provider-managed Better Auth internals, external plugins and undocumented aliases require manual review under #477. No registration scan proves reachability or transport parity. The inventory checks source defaults for pinned starts and tenant rollout narrowing, not live settings.

## Comparison boundary

[Hybrid acceptance](../acceptance.json) remains `not-measured`, `executionEligible: false`. The state-only path needs no inference or new native executor. Scoped edits can contribute to light or mixed episodes; a check can occur in mixed or native work. The hybrid protocol requires zero task starts for light and one each for mixed and native, matched against all-native on equivalent inputs. The #479 compatibility fixture and #480 package checks are inputs, not measurements. #488 owns backend selection. #468 still requires matched Linux repetitions, correctness and fault cases, startup, resource and cost evidence. [Roadmap gates](../../../docs/roadmap.md#hybrid-execution) remain open.

## #468 offline evidence matrix

From the repository root with frozen dependencies installed:

```sh
bun --no-env-file --no-install bench/hybrid/workflows/check.ts --matrix
bun --no-env-file --no-install bench/hybrid/workflows/check.ts --matrix --qualify
```

The first command emits JSON and exits 0 when the inventory and historical
sources check out. The second emits the same JSON and **exits 1**: no matched
Linux run is available. Neither command starts a benchmark. The CLI accepts
no supplied result, host override or qualification switch that can grant a pass.

- `local` reports historical **pass**, **fail** or **blocked** observations.
  Each group links to one pinned repository summary by path and SHA-256.
  Missing files block the group and changed bytes fail integrity; either
  makes the command exit nonzero. The pins detect drift, not authenticity.
  A historical failed checker is retained alongside the corrected check.
  Collector recovery, forced restart and the unsupported active eviction are
  distinct. A settlement label cannot establish one reconciled spend record.
- `inventory.workflows` projects every #482 workflow, including disabled and
  proposed paths, with owners and both profiles' evidence and issue blockers.
  Neither profile identifies a comparison arm. A partial witness cannot fill
  a matched attempt.
- `matched` projects the [acceptance protocol](../acceptance.json) without
  changing its hash. `schedule` expands the minimum obligations across both
  arms: 36 ordinary and 24 fault attempts (fault numbers follow the protocol
  order), plus separate fresh, warm after 60 and 300 seconds, restored cold,
  empty-cache and persistent-storage idle strata. No attempt IDs are invented.
  Zero eligible rows means unknown failures and costs, not zero failures or
  free execution. Local guest runs and #488 immediate reuse do not establish
  a matched host, idle allocation, recovery, upgrade or rollback. An all-native
  comparison arm is distinct from independent native qualification.

The next missing input is an approved, immutable paired Linux manifest and
complete attempt ledger after #464, #466 and #467. A future reader must verify
the protocol and fixture digests, hardware, arm order, every scheduled success
and failure, receipt identity, usage and cost boundaries before applying the
decision rules. The R0-23 reader uses different arms, tasks and faults. This
view neither imports those rows nor authenticates future measurements.
