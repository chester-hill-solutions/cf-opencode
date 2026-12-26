# G1 deployed core qualification — 2026-12-15

**Status:** partial deployed evidence; **G1 and G1-C remain OPEN**. This receipt
set closes none of the remaining gate rows by itself and records all failures
that occurred in the G1-C parity suite.

## Run identity

- **Run ID:** `g1q-1215aq`
- **Candidate commit:** `356b344b1ca01f20e4250476c4ff2f00260b78e1`
- **Base / evented image digests:** `sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d`
- **Container profile:** `custom-1cpu-2gib`
- **Environment:** strict tenancy (`TENANCY_MODE=strict`), disposable run-scoped
  Worker/D1/R2/container names in shared account `ad5ec479b9a421faa2ed06c3d1c2b23a`
  with explicit shared-account approval.
- **Migrations applied and verified:** `0001_tenancy.sql` through
  `0006_quota_integration.sql` (including `PRAGMA foreign_key_check`).
- **Staging configuration note:** `IDLE_CLOSE_SECONDS=30` was used for staging
  instead of the production 300s value (documented divergence); provider
  channel modes were `off`, so no paid provider call occurred.
- **Receipts:** [core r1-9](g1-deployed-2026-12-15/g1-r1-9-core-deployed.json)
  · [r1-8 quota](g1-deployed-2026-12-15/g1-r1-8-quota-deployed.json)
  · [r1-3 lifecycle](g1-deployed-2026-12-15/g1-r1-3-lifecycle-deployed.json)
  · [g1-c parity](g1-deployed-2026-12-15/g1-g1-c-parity-deployed.json)
  (Markdown mirrors are alongside each JSON.)

## Result summary

| Suite | Passed | Failed | Outcome |
|---|---|---|---|
| R1-9 core | 27 | 0 | PASS — identity, state, interactions, revocation/SSE, quota seams |
| R1-8 quota | 8 | 0 | PASS — agent/tenant/account caps, no turn/hold on refusal, limits projection, missing-policy fail-closed, queue blocked state, lease-renewal stop |
| R1-3 lifecycle | 6 | 0 | PASS — turns list, turn status, passive recovery, operator debug, distinct runtime generation check, operator leases/limits |
| G1-C parity | 2 | 3 | PARTIAL — manual phase gate and status/runtime parity passed; see open rows below |

**Core deployed total: 41/41 checks passed.**

## G1-C partial run (kept open)

The G1-C parity suite ran against the same deployment with the default provider
configuration (`PROVIDER_CHANNEL_MODES=off`), no synthetic model upstream, and
no synthetic question fixture. Recorded failures:

- `g1-c.submit.idempotency_parity`: idempotent replay, changed-digest refusal,
  steer-without-turn refusal, duplicate-turn absence, CLI and MCP submit and turn
  identity matched; **interrupt settlement lacks observed provider stop proof**
  because no synthetic provider stream was running.
- `g1-c.interactions.question_answer_parity`: no pending question exists in a
  deployment without a synthetic model/permission fixture (`409 not_pending`
  on the first answer attempt).
- `g1-c.cancel.reconnect_parity`: cancel request, hold retention, SSE resume
  and restart turn identity held; substring/provider stop proof, queued cancel
  expectation and expired-cursor reset on a fresh event log were not met without
  the synthetic provider fixture.

## Cleanup

Teardown ran after the suites and its cleanup block was patched into every
receipt via `finalize-receipts.ts`:

- `attempted: true`, `confirmed: true`
- `workerAbsent: true`, `containerAppsAbsent: true`, `d1Absent: true`, `r2Absent: true`
- No production resources were targeted; only run-scoped names were created and
  removed.

## Remaining open evidence (G1 remains OPEN)

- **R1-9 extended:** deployed storage/vault/provider-ciphertext/seed/browser
  session/D1-fault and resolver-outage rows are not wired to product endpoints;
  the offline suite remains contract coverage only.
- **R1-8 extended:** deployed storage byte/object refusal via a real checkpoint
  path, container-minute metering through the real renewal job, alert delivery,
  and fault seams remain open; operator metrics are per-agent Settings counters
  while `GET /api/metrics` reads the global Settings DO.
- **R1-3 mutations:** deployed idle close, recycle/restart, cold restore,
  missing-checkpoint failure and lease-renewal seams were not run in this pass.
- **R1-7 broader egress:** production-image provider/Git/webhook/browser/MCP
  probes remain open; only the pinned R1-7a native fixture proof is recorded.
- **G1-C:** requires the approved synthetic provider/model fixture and manual
  Work/browser and Slack phases.
- **Related open gaps:** #629 (agent-scoped GitHub code/publish credential) and
  #630 (browser Work retained-check request).
