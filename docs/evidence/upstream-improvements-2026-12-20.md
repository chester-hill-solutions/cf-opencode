# Upstream improvements · 2026-12-20

## Disposable qualification · 2026-12-20

The sections below record the initial source review. This section adds runtime results. Both trials used synthetic traffic, fresh local state and separate package graphs. Production pins stayed fixed during qualification.

### OpenCode 2.6.6: hold

The current launcher left **both pending inbox items undelivered**. The database migration succeeded. On the first upgrade, the old `wake_on_restart` flag cleared and `session_v2.doorbell` was set. On downgrade, 2.6.4 left the new wake pending. After re-upgrade, each original inbox ID had one enqueue, zero deliveries and a set doorbell. A fresh positive control delivered once. These are bounded observations; the test seeds wake bits on stopped databases and uses SIGKILL between launches and does not reproduce the upstream path that sets each bit.

The installed server process calls `installRestartContinuity` only when given its optional lifecycle argument. [Our launcher](../../runtime/opencode/server.ts) omits it. In a separate local diagnostic, supplying `{ onListen: () => Effect.succeed(Effect.void) }` only to the candidate delivered the legacy item once on upgrade and the new item once on re-upgrade. The 2.6.4 downgrade still left the new item pending. Enabling this callback also changes startup and shutdown behavior. Review those semantics and define a rollback path for pending work before changing the launcher or pins.

With Agents 0.34.1 and Effect 4.1.0 fixed, each version passed three [event contract tests](../../bench/hybrid/standalone/event-contract.test.ts) on macOS arm64, Bun 1.4.4. The tests include a negative preflight for mixed SDK versions. The two runs agreed:

| Profile | Resume cursor → terminal sequence | Observed result |
| --- | --- | --- |
| Direct native replay | 4 → 11 | Success, one provider acceptance, identical cold suffix |
| Native approval | 10 → 19 | Success, one effect. Live permission pair absent from durable replay |
| Native denial | 10 → 13 | Interrupted, zero effects |
| Native raw cancellation | 10 → 13 | Interrupted, one late effect. Cancellation remains blocked |
| Light workerd | 4 → 19 | Success, two model calls and one tool read |

The native replay, approval, denial and cancellation paths recorded 1, 2, 1 and 1 usage reports respectively, each matched to a started assistant step (10 input, 1 output, zero synthetic cost). The guarded and controlled effect counts were each 1/0/0. Neither the event log nor the doorbell establishes elapsed human wait time, native process survival or machine usage. Keep #439 and #484 open.

### Agents 0.37.1: queue recovery

With OpenCode 2.6.4 fixed, the same eight Worker suites passed 100 tests per version. A transform trace confirmed that the candidate loaded `agents/dist/lifecycle/index.js`. Both harness paths used synthetic providers. The [reset fixture](../../bench/hybrid/standalone/agents-upgrade/run.mjs) exercises the SDK queue, production scheduler error handling and reservation dispatch fence. It replaces the job body for fault injection. The fixture advances due and hung timestamps to trigger retries; the SDK owns claim counts. A reschedule resets attempts to zero. The persisted dispatch fence must therefore prevent another send.

Two fault locations produced different schedules on macOS arm64:

- **SDK callback:** A queued 0.34.1 job migrated to 0.37.1. Three resets left attempts 1, 2 and 3. The second followed acceptance by a separate Miniflare receiver. The next alarm invoked the scheduler error handler, reset attempts and scheduled a retry 30 seconds later. While rolled back, 0.34.1 delivered the peer key. After re-upgrade, a real alarm fired at or after the saved deadline. One original turn remained, the queue entry had been consumed once and the dispatched reservation stayed held with an unknown result. The receiver saw one send.
- **Inside scheduler work:** The scheduler installed a replacement wake before invoking the synthetic admission handler. Each reset left a distinct two-minute claim with zero SDK attempts. The test expired the lease and advanced the due clock to exercise recovery without waiting two minutes. After three resets the fourth invocation still had one original turn, one acceptance and an unresolved hold. The SDK interruption threshold cannot bound application work after handoff.

These are local synthetic results. They do not establish a production retry ceiling, provider-side exactly-once delivery, faster submissions or permission to settle an unknown reservation.

### Reproduction

Use the evidence revision with the root, `runtime/opencode` and `bench/hybrid/harness` frozen installs. Run separately from the repository root:

```sh
bash bench/hybrid/standalone/trial.sh agents
bash bench/hybrid/standalone/trial.sh opencode --image
```

The [driver](../../bench/hybrid/standalone/trial.sh) stages tracked build inputs under a fresh temporary directory, changes only the selected dependency family and removes the directory on exit. Candidate lock digests and version checks apply only inside it. The image check requires Linux amd64 Docker on a disposable runner. Omit `--image` for host-only replay. The final [inbox test](../../bench/hybrid/standalone/doorbell.mjs) fails qualification if pending delivery is incomplete. A green replay or image test alone cannot approve this upgrade.

---

## OpenCode

**Keep 2.6.4 for now.** Qualify 2.6.6 as a coordinated upgrade for restart reliability and cheaper permission polling. Neither release nor the inspected development revision supplies the missing evidence for [#439](https://github.com/chester-hill-solutions/cf-opencode/issues/439) or [#484](https://github.com/chester-hill-solutions/cf-opencode/issues/484). Neither ticket warrants tracking `dev`.

Baseline: [Aboiteau `origin/main` 6922df19](https://github.com/chester-hill-solutions/cf-opencode/commit/6922df1930317798c628ad9e6c4fd6312d5ad18e), through #1030. Reviewed [2.6.4 → 2.6.5](https://github.com/anomalyco/opencode/compare/v2.6.4...v2.6.5), [2.6.5 → 2.6.6](https://github.com/anomalyco/opencode/compare/v2.6.5...v2.6.6) and [2.6.6 → dev at 9b31adad77](https://github.com/anomalyco/opencode/compare/v2.6.6...9b31adad77abef9b98e00ac0453dd05cc91c4e41). Tags diverge from development; the last comparison is 206 ahead and one behind. Checked endpoint sources separately. Source and published-manifest review only; no install, migration, runtime test or hosted probe.

| Upstream snapshot (UTC) | Relevant changes |
| --- | --- |
| [2.6.5 · Dec 19 21:22](https://github.com/anomalyco/opencode/releases/tag/v2.6.5) | [157f7bbe72](https://github.com/anomalyco/opencode/commit/157f7bbe72) skips waking idle locations for permission lists. [8a931cdba3](https://github.com/anomalyco/opencode/commit/8a931cdba3) consolidates session recovery around a persisted wake flag. Also regression-test empty-stop continuation, immediate first delta and stateless Code Mode `llm()` usage attributed to the parent. |
| [2.6.6 · Dec 20 07:28](https://github.com/anomalyco/opencode/releases/tag/v2.6.6) | [#73679](https://github.com/anomalyco/opencode/pull/73679) adds optional GUI plugin bundle and revision fields to the API and generated client. No new wait or process recovery interface in this change. |
| [Unreleased · Dec 20 20:52](https://github.com/anomalyco/opencode/commit/9b31adad77abef9b98e00ac0453dd05cc91c4e41) | [dc0be25fb5](https://github.com/anomalyco/opencode/commit/dc0be25fb5) indexes pending requests in Desktop. [9b1e3876ef](https://github.com/anomalyco/opencode/commit/9b1e3876ef) retains finished background shell output and exit metadata for Desktop event rows. Neither supplies a server replay cursor or proves termination. |

### #439 · Counting human waits

The [2.6.4 local probe](../../bench/hybrid/standalone/event-contract.md#live-permission-pair-versus-durable-replay-463--439-2026-12-20) saw matching live `permission.asked` and `permission.replied`. Durable sequence 10 was `session.step.streamed`, 11 was `session.tool.success`, and the log ended at 19. Neither event appeared in full or restarted replay. This probe covered permission approval only.

- In 2.6.5, [the handler](https://github.com/anomalyco/opencode/blob/v2.6.5/packages/server/src/handlers/permission.ts#L70-L80) can return `[]` when the instance is offline. The [SDK test](https://github.com/anomalyco/opencode/blob/v2.6.5/packages/sdk/test/instances.test.ts#L88-L97) checks that neither permission nor form reads activate it. An empty list cannot establish when a wait ended.
- At the development revision, [permissions](https://github.com/anomalyco/opencode/blob/9b31adad77abef9b98e00ac0453dd05cc91c4e41/packages/core/src/permission.ts#L204-L220) use a pending map cleared at shutdown. The [question tool](https://github.com/anomalyco/opencode/blob/9b31adad77abef9b98e00ac0453dd05cc91c4e41/packages/core/src/tool/plugin/question.ts#L50-L85) checks permission and then asks via [Form's in-memory cache and bus](https://github.com/anomalyco/opencode/blob/9b31adad77abef9b98e00ac0453dd05cc91c4e41/packages/core/src/form.ts#L111-L220). Treat these as separate waits.
- Git blob IDs for `packages/schema/src/{durable-event-manifest,session-event}.ts` remain `d38bb73a` and `c7721107` across [2.6.4](https://api.github.com/repos/anomalyco/opencode/git/trees/v2.6.4?recursive=1), [2.6.6](https://api.github.com/repos/anomalyco/opencode/git/trees/v2.6.6?recursive=1) and [dev](https://api.github.com/repos/anomalyco/opencode/git/trees/9b31adad77abef9b98e00ac0453dd05cc91c4e41?recursive=1). The [durable inventory](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/schema/src/session-event.ts#L680-L747) lacks permission and form transition pairs. The [doorbell](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/doorbell.ts#L9-L26) coalesces wakes into a boolean; it cannot reconstruct elapsed waits.

**Gate:** Keep [deadline enforcement off](../../TODO.md#L123-L126). Require dispatch-bound, ordered, replayable open and terminal receipts for both request types. Test reply, rejection, cancellation, overlap, missing history, restart mid-wait and late replies after turn change. Preserve callback fences and keep the wall-clock limit independent of pauses.

### #484 · Recovery after supervisor loss

[2.6.4 already reattaches known shell jobs](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/core/src/session/execution/restart.ts#L860-L883). [2.6.6](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/execution/restart.ts#L881-L904) still looks up the saved shell ID and falls back to generic recovery when unavailable. The [boot sweep](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/execution/restart.ts#L1214-L1234) now coordinates reattached completions with resume accounting. [Session recovery is at least once](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/execution/restart.ts#L101-L112).

Aboiteau [accepts a PTY handoff](../../runtime/opencode/server.ts#L38-L54). Upstream [local daemon takeover](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/shell.ts#L721-L726) depends on availability; [ambiguous creation avoids a second spawn](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/shell.ts#L1052-L1065). Its [file cursor combines stdout and stderr](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/shell.ts#L161-L166). The trees above show unchanged `core/src/shell.ts` (`a3b75355`) and `core/src/job/recovery.ts` (`973d75bb`). Server replacement with a surviving daemon gives no proof of recovery after losing that daemon or its host.

**Gate:** Retain [#1022, #1027 and #1030's safeguards](../../TODO.md#L267-L270). Verify one launch and same owned handle across supervisor replacement on hosted Linux, separate bounded stream continuation and explicit tail loss, descendant cleanup with an empty cgroup, and idempotent settlement on the original Work turn. Keep the fence and usage hold on ambiguous termination.

### Version compatibility and qualification

The [matrix](../../scripts/portability/matrix.json#L1-L66) pins the Worker client, isolated runtime and hybrid harness; the [runtime manifest](../../runtime/opencode/package.json) overrides Effect and Node platform packages at 4.1.0. Published `@opencode/{client,core,plugin,schema,sdk,server,util}` manifests resolved at all three versions. [Server](https://registry.npmjs.org/@opencode%2fserver/2.6.6) and [SDK](https://registry.npmjs.org/@opencode%2fsdk/2.6.6) pin matching core; [core](https://registry.npmjs.org/@opencode%2fcore/2.6.6) uses Effect and platform-node 4.1.0, and [client](https://registry.npmjs.org/@opencode%2fclient/2.6.6) declares Effect 4.1.0 as a peer. No apparent Effect mismatch. Runtime interoperability remains unverified.

1. Move all three graphs together, regenerate Bun locks and reviewed matrix digests, and update the [guest smoke assertion](../../scripts/smoke-provider-boundary.sh#L42-L49). [Startup checks](../../runtime/opencode/server.ts#L19-L36) reject drift before importing the runtime.
2. On disposable data, exercise pending inbox work across upgrade, downgrade and re-upgrade. The [migration](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/database/migration/20261218030000_session_doorbell.ts#L4-L10) moves `wake_on_restart` into `session_v2.doorbell` and clears old flags. [New startup imports legacy wakes](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/execution/restart.ts#L185-L197); older binaries ignore the new bit. Check for stranded or duplicate work before approving rollback.
3. Repeat [native, light and image contract checks](../../bench/hybrid/standalone/event-contract.md), including usage attribution and the two gates above. Record replay sequences and terminal evidence separately for each profile.

## Cloudflare Agents, Stow and Psychoscript

The Aboiteau baseline is [6922df19](https://github.com/chester-hill-solutions/cf-opencode/tree/6922df1930317798c628ad9e6c4fd6312d5ad18e). This is a source and release comparison. No dependency changes or runtime qualification were performed for this review.

### Cloudflare Agents: qualify separately

The [root](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/package.json) and [hybrid harness](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/bench/hybrid/harness/package.json) pin `agents` 0.34.1. I compared the lifecycle sources in the [0.34.1](https://registry.npmjs.org/agents/-/agents-0.34.1.tgz) and [0.37.1](https://registry.npmjs.org/agents/-/agents-0.37.1.tgz) distribution source maps.

- **Recovery.** 0.37.1 adds `attempts` and `held_since` to the SDK queue. It records a dispatch before calling the handler and can route interrupted attempts to `onJobError` across alarms. The [documented minimum is three](https://github.com/cloudflare/agents/blob/agents%400.37.1/docs/agents/lifecycle.md#L296-L325) for attempts lost to resets. This matters because [Aboiteau asks for one in-process attempt](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/src/conversation/jobs.ts#L50-L70) and [reschedules current failures after 30 seconds](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/src/conversation/scheduler.ts#L517-L529). Rescheduling resets the SDK counter. Its limit alone cannot enforce a per-operation retry ceiling. Keep the domain receipt, owner and hold checks.
- **Latency.** [0.36.2](https://github.com/cloudflare/agents/commit/d1508b2d53bfa20396898c028703c1ebca39713b) removes a routine heartbeat delay from `OpenCodeHarness.wait()` and `prompt()`. With the [30-second heartbeat](https://github.com/cloudflare/agents/blob/agents%400.37.1/packages/agents/src/harness/opencode/harness.ts#L47) that delay is one second. The [benchmark calls wait](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/bench/hybrid/harness/product-worker.ts#L293); the [embedded submission path calls submit](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/src/conversation/session-host.ts#L60-L78). Measure each separately before claiming a production latency gain.
- **Qualification.** Hold the OpenCode package set fixed. Upgrade a disposable copy of the 0.34.1 queue with pending wakes. Interrupt the same job three times, including once after upstream acceptance. Exercise the next alarm and the 30-second backoff. Check that one original operation remains, no second send occurs, the unknown hold survives and an unrelated key progresses. Rehearse rollback against the upgraded queue. Reuse [#999](https://github.com/chester-hill-solutions/cf-opencode/pull/999) and [#981](https://github.com/chester-hill-solutions/cf-opencode/pull/981).

### Keep the other pins

- **Stow 0.4.4.** The [current release](https://github.com/chester-hill-solutions/stow-s3/releases/tag/v0.4.4) matches the [storage fixture](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/bench/hybrid/storage/package.json). [15 later commits](https://github.com/chester-hill-solutions/stow-s3/compare/v0.4.4...97c76d84863c0ca8995359573dc5124ff7fb9808) include MCP structured output, documentation and dependency updates. I found no replacement for Aboiteau’s conditional publication or independent credential revocation in that diff.
- **Psychoscript 0.20.0.** The [JavaScript release](https://registry.npmjs.org/psychoscript/0.20.0) matches the [runtime lock](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/runtime/opencode/bun.lock). [Recent Rust work](https://github.com/anomalyco/psychoscript/commit/e51492a4) is a separate release line. The [server-level resume proof](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/docs/design/codemode-durability.md) is still needed before relying on interpreter continuation.
- **Vault 0.11.0, Auth and Foundations.** Compared the [vendored source references](https://github.com/chester-hill-solutions/cf-opencode/blob/6922df19/tools/vendor/PROVENANCE.md#L93) to their public default branches. [Vault](https://github.com/chester-hill-solutions/vault/compare/bfd44a5e...14b10ee23466241a94dd6fc13b11832ec52bf48a) is two commits ahead with zero changed files. [Auth](https://github.com/chester-hill-solutions/auth/compare/1c082c49...main) and [Foundations](https://github.com/chester-hill-solutions/chs-foundations/compare/a20279a8...main) have no new commits as of this review.
