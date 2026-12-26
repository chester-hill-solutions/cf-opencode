# What the quality checks establish

## Module coverage

Run `bun run coverage` after installing root and runtime dependencies and building the UI. It runs `tests/` under Bun and `test/` under Vitest with the Cloudflare Worker pool. The console shows selected modules. The full table is in `.wrangler/coverage/modules.md`. On CI, enable **Report Bun and Worker line coverage separately by module** in the manual workflow. The report expires after 14 days. Normal PR checks keep running both suites without the extra instrumentation pass.

The table covers TypeScript under `src/`, excluding declaration files. Bun reports imported modules. Worker V8 includes unexecuted source files. **Absent** means the suite had no record. **No lines** means its engine counted zero instrumentable lines. Engine denominators differ. Compare the same module and engine across revisions. Avoid adding the percentages or inferring branch, UI, native runtime, or model quality from line coverage.

Measured locally at `052fce4` with the coverage scripts in this change, 1,210 core and 1,058 Worker tests passed. The following modules had no Bun records.

| Path | Worker lines covered | Worker lines counted |
| --- | ---: | ---: |
| `src/index.ts` | 259 | 344 |
| `src/conversation.ts` | 567 | 647 |
| `src/settings-do.ts` | 392 | 453 |
| `src/conversation/admissions.ts` | 276 | 308 |
| `src/conversation/turn-execution.ts` | 282 | 307 |
| `src/conversation/checkpoints.ts` | 215 | 246 |
| `src/conversation/runtime.ts` | 141 | 150 |

## Static scan scope

`check:file-size`, `check:dry` and the advisory vendor telemetry census share `productionRoots` from [`scripts/lib/quality-files.mjs`](../scripts/lib/quality-files.mjs): `src`, `web`, `runtime/opencode` and `packages/ui/src`. Root-level production modules — including `control-server.ts`, `control-lifecycle.ts`, `stow-workspace.ts` and the `workspace-*.ts` files copied into the container image — are outside those roots and therefore outside these three scans. `check:file-size` also scans `scripts`, `tests`, `test` and `bench`; the duplication and telemetry scans use only `productionRoots`.

This is a known gap, not evidence that those files meet the 800-line ceiling, duplication ceilings or telemetry rules. The roots were left unchanged because adding root-level files would immediately add existing debt to the ratchets, including `control-server.ts` at 2,012 lines, and require broad baseline updates. Extending coverage should be its own change that accounts for that existing debt instead of combining it with unrelated work. The explicit Worker telemetry contract in [`scripts/lib/worker-telemetry.mjs`](../scripts/lib/worker-telemetry.mjs) still checks its named `src/` modules regardless of scan roots.

## Telemetry

For a local review of new Worker telemetry or authorization gaps on commit, see [Abby — Code Review](abby.md). The hook is opt-in. Sending a review to Work requires a separate command.

`bun run check:telemetry` fails if a required Worker span, event name or adapter call disappears from its expected module. See [the explicit contract](../scripts/lib/worker-telemetry.mjs) for the protected operations. Renaming or relocating a signal requires reviewing that contract and its downstream consumers. The check inspects TypeScript calls. It cannot prove those paths execute, telemetry arrives, sampling is representative or dashboards are correct.

The vendor scanner looks for OpenTelemetry conventions that miss native Worker tracing. At `052fce4` its historical inventory differed by 1,411 added and 82 stale identities. Those counts remain advisory. Inspect them with `bun run check:telemetry --details`. The baseline update command can only retire or lower existing allowances. The check rejects baseline growth against the trusted predecessor, an empty scan, and Sentry references.

## Restore evidence and one proposed task check

[Main CI for 060efe4](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49019104415/job/150779389911) passed the Linux container control plane, upgrade and rollback, restored-commit offline checker and offline project cache steps. The separate runner handoff was skipped in that run. Use [the manual handoff option](../.github/workflows/ci.yml) for evidence of portability across hosts. The offline steps do not call a paid provider.

[Latency measurement](../bench/measure.ts) describes timing and session continuity. A settled event alone cannot show that a change solves the task. The [four-cell smoke](evidence/r0-23-smoke-2026-11-15.md) is historical evidence for that frozen scope. Its spend authorization does not extend to a rerun or full matrix.

### Acceptance plan for one real task

The following is a proposed operator-run experiment. No live benchmark is scheduled or authorized by this change.

1. Obtain fresh agreement on one disposable workspace, one exact code task, model, image digests, source commit, endpoint, maximum elapsed time and total cost in USD. Require a provider-side hard spend limit or a trusted broker that enforces the total worst-case price **before** each call using verified rates, input and output ceilings and a request cap. Include auxiliary model calls or disable them. Refuse the run if any usage can bypass that bound. A reservation estimate or billing alert alone is insufficient.
2. Pin a tiny offline repository fixture with a known failing regression, explicit allowed edit paths, public tests and a withheld trusted assertion. Verify the baseline failure and prove a control restore with no model. Do not give the agent access to the checker, private code, production credentials or remote write access.
3. Issue one prompt with one immutable idempotency key through the real queue. Require successful admission, the exact turn ID, terminal success, a nonempty reply with matching digest and settled attributable usage. Stop on uncertainty, scope drift, missing usage, timeout or an approval request. No automatic retries or second prompt.
4. Run the pinned checker in a network-disabled environment against the produced tree. Require an allowed diff, unmodified tests and passing public and withheld checks. Record the tree digest, session identity and checkpoint revision. Confirm a full stop and open the checkpoint in a fresh container. Require the same identity, digest and test results **without inference**.
5. Record task success, restore success, timing, image and tool versions, usage and bounded cost separately. Record an actual bill only if reconciled. Redact keys, prompts, replies and repository contents. Tear down disposable resources and revoke temporary credentials even on failure. Any missing proof yields an inconclusive or failed result. A single pass is a smoke result for that fixture only.
