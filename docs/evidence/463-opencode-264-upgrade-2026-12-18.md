# OpenCode 2.4.2 → 2.6.4 bounded upgrade — #463 P0 slice

**Date:** 2026-12-18
**Branch:** `delivery/463-upgrade-264-p0`
**Base:** `34b1d7cbbac93719d1df798aa8f755e2d617f05b` (merged #825 shared durable event contract and runtime launch guard)
**Scope:** pinned OpenCode package repin and local qualification only. No deployment, image rebuild, paid/live provider call or gate transition.

## Result

The pinned OpenCode set moves from **2.4.2 → 2.6.4** across the root client, runtime packages and hybrid harness, with regenerated lockfiles and matrix digests. The shared durable event contract, provider AI client adaptations, provider catalog cache slot, startup request expectations and event-contract probe were reconciled with observed 2.6.4 behavior. Local unit, runtime, startup, synthetic provider, event-contract, quality and harness checks pass except the environment-blocked storage install and the full-suite tests that require that missing private package. The raw late-`once` cancellation gap remains blocked; the controlled Aboiteau path still records 1/0/0.

## Documentation reconciliation (follow-up)

Active-status references were updated to the current pin: `docs/roadmap.md` R0-24 row (`2.6.4 / 0.20.0`) and the reuse/hybrid section (`OpenCode 2.6.4`, `Psychoscript 0.20.0`), plus `docs/plans/automation-triggers.md` executor link (`v2.6.4`). Dated historical roadmap receipts (November 28 rehearsal, December 2 aligned harness/storage and macOS bounded-program records), the historical 0.2.1→0.3.0 interpreter experiment table, the historical component-upstream 2.4.2/2.5.1 review and the commit-pinned agent-browser runbook note were left untouched. This documentation reconciliation changes no priorities, acceptance criteria or gates.

## Pin, lock and matrix changes

| Graph | Files | Change |
| --- | --- | --- |
| Root | `package.json`, `bun.lock` | `@opencode/client` 2.6.4 (pulls `@opencode/protocol`/`@opencode/schema` 2.6.4) |
| Runtime | `runtime/opencode/package.json`, `runtime/opencode/bun.lock` | `@opencode/plugin`, `schema`, `server`, `sdk`, `util`, dev `client` 2.6.4 |
| Harness | `bench/hybrid/harness/package.json`, `bench/hybrid/harness/bun.lock` | `@opencode/plugin`, `sdk` 2.6.4 |
| Matrix | `scripts/portability/matrix.json` | `@opencode/*` pins 2.6.4 and recomputed lock SHA-256 for the three graphs |

Lock SHA-256 updated in `scripts/portability/matrix.json`:

- root `bun.lock`: `1ff330f3fa57d92e75e03f81cbaece5f001431bbf481f3980582674b764ea7e9`
- `runtime/opencode/bun.lock`: `63809b63fef0b4a4a300ca1f767626425d21d93a7ea7d4ae0146bf447fbf8833`
- `bench/hybrid/harness/bun.lock`: `0f287e78df72593a21e8c51ce55bce5e08d100bb65c6a47451a49e5f1f8e02dc`

Resolved versions observed in frozen installs: `@opencode/ai`, `client`, `codemode`, `core`, `plugin`, `protocol`, `schema`, `sdk`, `server`, `util` **2.6.4**; `@opencode/pty` **0.6.1** (platform packages 0.6.1); `psychoscript` **0.20.0** (via `@opencode/codemode`); `effect` **4.1.0**. Frozen baselines, protocol freezes and historical evidence were not modified.

Lock generation used online `bun install --lockfile-only --ignore-scripts` for each graph after pinning, then frozen installs with `--registry https://registry.npmjs.org`. The root lock changed only for `@opencode/client`, `@opencode/protocol` and `@opencode/schema`; runtime and harness locks also carry transitive updates dictated by 2.6.4.

## Durable event contract — observed 2.6.4 behavior

The prior assessment expected a v2 `session.tool.durable` event. The installed `@opencode/schema@2.6.4` manifest actually defines `session.tool.durable` at **durable version 1** (payload `sessionID`, `assistantMessageID`, `id`, `data`) and keeps the same five v2 types: `session.deleted`, `session.forked`, `session.instructions.updated`, `session.tool.success`, `session.tool.failed`. The shared validator therefore keeps the five-type v2 set, updates its pinned-version comment to 2.6.4, and the contract test now asserts the v1 mapping/payload for `session.tool.durable` and accepts the optional `credentialID` field on `session.step.started`. Adding it to the v2 set would have rejected real 2.6.4 events.

The 2.6.4 runner publishes `session.step.started` lazily when the first provider output/tool activity arrives. The provider-held replay prefix is therefore `log.synced` **4** (ending at `session.inbox.delivered`) instead of 5. The released suffix starts at sequence 5; the full 11-event native shape and the 20-row light stream are unchanged. Probe cursors were updated accordingly (`bench/hybrid/standalone/event-contract.mjs`, `.test.ts`, `.md`).

## Provider AI rewrite and client adaptations

`@opencode/ai` 2.6 removed `@opencode/ai/providers/openai-compatible-responses` and `configure`, removed `.text` from `generate`/`collect` results, and moved fetch injection to `http.fetch`. Adaptations preserve the same synthetic schema/transport assertions:

- `scripts/smoke-provider-clients.ts`: uses `openai-compatible` and `openai-compatible/responses` `model()` exports, passes `http: { fetch: localFetch }`, and reads assistant text from `message.content` text parts. OpenAI SDK chat/responses paths unchanged. 14 synthetic turns still pass.
- `tests/provider-proxy-config.test.ts`: still decodes the proxy config through the installed OpenCode schema, routes the installed provider client through the isolated model/token grant, and extracts assistant text from `message.content`.

Provider catalog cache slot now derives from the existing `EXPECTED_OPENCODE_VERSION` (imported from `src/accounting-policy.ts`, itself derived from `runtime/opencode/package.json`) instead of a hard-coded `2.4.2`. `test/agent-catalog-cache.test.ts` asserts persisted keys are `catalog:2.6.4:v1:{models,integrations}`. A 2.6.4 cache entry cannot be reused under an older catalog slot after rollback to a prior runtime package.

## Startup, Code Mode and harness behavior changes

Observed 2.6.4 changes affecting the startup probe:

- Full Code Mode now offers a built-in `cancel` tool alongside `execute`, `question`, `skill` (ordinary and scoped profiles still offer the same tool lists). `tests/startup-request.test.ts` expects the updated full-Code-Mode list; no product permission rule was changed.
- Muse's upstream system prompt now contains `# Behavior - Truthfulness`, `# Behavior - Verification`, `# Behavior - Preciseness`, `# Tool Use - File Operations` and `# Code Style - Comments` instead of the old Parallelism heading. The test retains the no-delegation assertions with the new retained heading; Trinity keeps `# Tool usage policy` with its delegation line stripped by existing `soloInstructions`.

`node bench/hybrid/harness/verify.mjs` passes with 2.6.4 (reconciled turn, 2 model calls, one continuation, accounting/usage checks).

## SQLite migrations and rollback/upgrade boundary

Comparing `@opencode/core` 2.4.2 with installed 2.6.4 shows **64 → 78** migration files: **14 new forward-only SQLite migrations**:

`20261123115523_space`, `20261125001949_artifact`, `20261125002931_artifact-provider`, `20261130201611_blob_catalog`, `20261201211559_inbox_wake_on_restart`, `20261202041631_blob_hash`, `20261202051500_blob_hash_cleanup`, `20261203211648_session_parent_time_updated`, `20261206024613_codemode_repl`, `20261206082423_codemode_repl_metadata`, `20261209143635_add_env_secret`, `20261209191917_session_media_blobs`, `20261210063519_automation_timeout`, `20261211112203_session_asset`.

The installed migration runner applies unapplied migrations in order inside transactions and has no down migrations. CI already contains `Restore sessions across an image upgrade and rollback` in `.github/workflows/ci.yml` (`container-smoke` job): it builds a previous image from the PR base and the candidate image and runs `scripts/smoke-evented-runtime.sh` in both directions. **Not run locally:** the Docker CLI exists but the daemon cannot be reached (`Cannot connect to the Docker daemon at unix:///Users/ladmin/.docker/run/docker.sock`), no image was rebuilt, and local SQLite upgrade/rollback against real images remains unverified until CI or an authorized Docker run. No production state was touched.

## Event-contract probe observations (local, 2026-12-18)

Native direct host process on macOS arm64, Bun 1.4.4 (`portable-opencode-verify.mjs --event-contract`), exit 0:

- Versions: root `@opencode/client` 2.6.4; runtime and harness client/sdk/server/schema/plugin/util 2.6.4, effect 4.1.0; platform `darwin/arm64`, Bun 1.4.4; linuxImage `not-run`.
- SDK drift: injected `@opencode/sdk` 2.6.5 rejected before startup.
- Replay: cursor **4**, terminal sequence **11** (`session.execution.succeeded`), 11 events, provider acceptances **1** through prompt → post-restart suffix read; full history and suffix identical after restart; gap/version drift/unpriced checks still rejected.
- Raw controls: approval effects 1 (actions accepted, approved, continuation); late `once` after interruption effects **1** (actions accepted, approved; compatibility **blocked**, lateCallback true); rejection effects 0 (accepted).
- Controlled Aboiteau controls: `once` 200 effects 1 (accepted, approved, continuation, cursor 10 suffix through seq 19); late `once` 409 effects **0** (accepted, terminal `session.execution.interrupted` seq 13, cursor 10); late `reject` 200 effects **0** (accepted, terminal `session.execution.interrupted` seq 13, cursor 10). Raw/controlled = **1/1/0** and **1/0/0**.

Light workerd harness (`node bench/hybrid/harness/verify.mjs bench/hybrid/harness --event-contract`), exit 0:

- Dropped prefix at watermark **4** ending `session.inbox.delivered`; post-eviction `after: 4` returns sequences **5–19** plus watermark 19 (16 suffix rows; full stream 20 rows).
- History user + two assistant IDs + idle; usage sources at sequences 12 and 18 (10 input, 1 output, cost 0); persisted counters: 2 model calls (one continuation), 1 tool read. This light path does not execute `server.ts` and therefore does not exercise the runtime launch guard.

`bun --no-env-file --no-install test bench/hybrid/standalone/event-contract.test.ts`: **3 pass / 45 expect**, 48.5s.

## Checks

Local Darwin arm64, Bun 1.4.4, branch worktree with frozen installs.

| Check | Result |
| --- | --- |
| `bun run typecheck` | **pass** (root, tests, worker-tests, ui, probes, g1 and runtime/opencode tsc) |
| Targeted Bun suite (portability-packages, runtime-guard, durable-event-contract, usage, accounting-policy, permissions, provider-proxy-config, settings-reservations) | **pass** — 64 pass, 384 expect |
| `bun run --cwd runtime/opencode test` | **pass** — 54 pass across 13 files, 168 expect (options/provider-catalog/g1c etc.) |
| `bun test tests/startup-request.test.ts tests/repository-broker-runtime.test.ts tests/g1c-synthetic.test.ts tests/startup-context.test.ts tests/git-egress-startup.test.ts` | **pass** — 19 pass, 128 expect |
| `bun --no-env-file --no-install scripts/smoke-provider-clients.ts` | **pass** — 14 synthetic turns |
| `portable-opencode-verify.mjs --event-contract` | **pass** — metrics above |
| `event-contract.test.ts` (native + light contract) | **pass** — 3 pass, 45 expect |
| `node bench/hybrid/harness/verify.mjs` | **pass** |
| `bun run test:workers test/agent-catalog-cache.test.ts test/usage-sources.test.ts test/session-unreplayable.test.ts` | **pass** — 3 files, 16 tests |
| `bun run check:config`, `check:strict-types`, `check:lint-ratchet`, `check:dry`, `check:telemetry`, `check:file-size`, `check:tenancy-boundaries`, portability boundaries, `git diff --check` | **pass** — strict-types 189 existing/no new debt; lint-ratchet 1691 files/865 identities; dry 51/433 + 30/270; telemetry 8 spans/38 events; file-size 4 existing/no growth; tenancy 443 files/14 allowlist/0 violations; boundaries 412/148/23/138/40 files, 0 violations |
| Scoped ESLint on changed TS/JS | **pass** — 0 errors, 1 pre-existing complexity warning in `runtime/opencode/options.ts:146` |
| `scripts/portability/check.ts --install` | **partial** — root, runtime/opencode, harness, pglite and vector graphs pins/bundles and offline vector query pass; **bench/hybrid/storage** fails its frozen install with GitHub Packages **403** fetching private `@chester-hill-solutions/stow-s3@0.4.4` (not caused by the pin; `NODE_AUTH_TOKEN` present but registry rejects). Non-install verification likewise misses that storage node_modules. |
| `bun run test` (full Bun suite) | **blocked by environment** — 2271 pass, 1 skip, 20 fail across 290 files; all 20 failures are in `tests/joined-p0-recovery.test.ts`, `tests/repository-controller-service.test.ts` and `tests/repository-store-map.test.ts` and trace to missing `bench/hybrid/storage/node_modules/@chester-hill-solutions/stow-s3` (ENOENT / controller 500), not changed files. |
| `bun run test:workers` (full) | **pass** — 200 files, 1817 tests (186.7s) |
| Work register | `bun test tests/work-register.test.ts` pass — 5 tests, 2125 assertions |

## Limits and open decisions

- No deployment, hosted CI, Linux/QEMU, Docker/image rebuild, real SQLite upgrade/rollback or live network/provider/inference call. Container/Stow image qualification and the 14 forward-only migrations remain unverified locally; CI upgrade/rollback step (or an authorized Docker environment) must cover them.
- Holds unchanged: **#456/#455/#452** (and current store authoritative). This slice makes no gate, authority or revocation claim. The raw late-`once` cancellation gap is still present on 2.6.4 (observed 1/1/0); only controller-mediated 1/0/0 is observed and its existing limits remain.
- Light workerd does not run `server.ts` launch guard; native/container guard behavior is unchanged (drift test updated to 2.6.4/2.6.5 and passes).
- `@opencode/ai` 2.6 API adaptation is limited to local synthetic transport tests; no live provider proof.
- The prior assessment's v2 `session.tool.durable` expectation was corrected against the installed manifest (it is v1 in 2.6.4); parent should note this discrepancy.
- Open decision for parent: exact-head review and Linux PR CI, including the container upgrade/rollback step; decide whether full-Code-Mode's new `cancel` tool needs an explicit product/approval policy follow-up (currently upstream-only, full-Code-Mode flag path) and whether to schedule R0-24 resume proof now that 2.6.4 core contains CodeMode session restore hooks. Upstream component review remains historical 2.4.2/2.5.1 and was not rerun for 2.6.4.
