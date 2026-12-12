# Rehearse delegated work locally

Two workers have one goal. Change a price contract from cents to mills and
display 1250 mills as `USD 1.250`. They change separate files, so a clean
patch application alone would miss a broken result.

Use a trusted checkout with Bun, Node.js 24.2 or newer, Git and permission
to open local Workers loopback sockets. From the repository root, install
the locked dependencies once, then run the exercise.

```sh
bun install --frozen-lockfile
bun --no-env-file scripts/objective-pilot.ts --html > /tmp/aboiteau-review.html
```

Open the file after the command succeeds. It contains the results and all
styles, with no scripts, live links or approval action. For a machine-readable
receipt, omit `--html`. Each invocation starts a new local run with fresh
turn IDs. The fixture uses the same base, inputs and expected tree every time.

## What to check

1. **Admission and recovery.** A fixed plan binds the objective, two tasks,
   pinned repository, checker digest and zero provider budget. Each task
   claims its slot in durable storage before submission. A lost reply leaves
   that claim uncertain until a matching branch receipt can be read.
   A local Worker receives two branch orders through the scoped
   MCP tools. Each client can access only its own slot. The first loses the
   response after admission. The test restarts the objective and conversations,
   replaces the grants, checks rejection of the old credential and reconnects
   from a second authorized client. Replaying the same order must return the
   original turn without another admission. Both queued turns are cancelled
   before execution. Review needs both authorized original turn identities.
   The consumer mailbox delivers one scoped message after restart. A second
   restart returns the receipt alone. Incorporation and model consumption
   remain unknown.
2. **Composition.** Two temporary Git workspaces start at
   `2db968e32e8c6bec6befcfedc6e706d6bbb4dc4b`. The contract uses mills,
   while the first consumer still calculates cents. The branch reviewer
   verifies their patches and applies them in a separate integration checkout.
3. **Why three checks failed.** The first consumer used the old input and
   produced the wrong result. Refreshing its input evidence alone leaves
   broken behavior. One scripted correction fixes the output, but stale
   input evidence still blocks acceptance. Expand historical evidence for
   the contradiction path from integration through consumer to contract.
   A failed check preserves that contradiction even on unchanged bytes.
4. **What finally passed.** Refreshing the input observation on the same
   corrected commit and tree clears the final blocker. An independent
   checker computes the expected Git tree from frozen bytes and tests
   positive, negative and zero values without running submitted code.
   The accepted tree must be `f6b33aa0ad84aabb17a75c7288f27c3e2166405b`.

Missing or inconsistent receipts, a changed checker or a moved integration
head stop the command with a nonzero exit. A successful local check has no
publication authority. Only the output you save survives normal cleanup.

## Boundaries and diagnostics

The order, recovery and cancellation path uses the local Workers test
runtime. The coordinator and message grants are synthetic. Production
objective admission, paid dispatch and settlement are outside this test.
Deterministic fixture edits stand in for worker execution. The example
repository name is an identifier. Git uses only local objects.
The exercise has a zero spend ceiling and makes no model calls. It does
not verify hosted images, external clients, live recovery, review by a
person, a remote head or publication. Follow the [deployment checks](../../docs/runbook.md#prepare-and-recover-a-branch-in-work)
before [connecting a real harness](README.md#connect-a-harness).

For diagnostics run the checks separately. The optional browser smoke test
needs Playwright Chromium or a local Chrome executable selected with
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`.

```sh
node node_modules/vitest/vitest.mjs run test/objective-*.test.ts
bun --no-env-file test tests/objective-*.test.ts
bun --no-env-file scripts/objective-pilot.ts > /tmp/aboiteau-review.json
bun --no-env-file scripts/smoke-objective-review.ts < /tmp/aboiteau-review.json
```

## Run both edits through OpenCode

Use the locked runtime dependencies as well as the root dependencies.

```sh
bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts
bun --no-env-file scripts/objective-execution.ts > /tmp/aboiteau-execution.json
```

Use the output only after exit code zero. This separate rehearsal keeps both
original Work turns queued while the local harness runs. A one-use loopback
callback hands the two scoped receipts and consumer delivery to the driver.
The driver verifies the plan and delivery before either worker starts. It
does not revive prior turns or accept a user-supplied task, model or endpoint.

Each worker runs the pinned OpenCode server against a separate checkout of
the same base with a fresh temporary home. A scripted loopback provider
chooses the exact read and edit calls. OpenCode applies the replacements.
After each edit, the driver interrupts the waiting client before the final
response, reconnects a fresh client to the same session, then restarts the
server. The durable event log must contain the original prompt, one read,
one edit and one successful execution. The second worker gets the measured
contract digest from the first. The provider must observe the exact scoped
context once in each request. The Worker acknowledges incorporation only
after this observation and clears both queued turns in its cleanup path.

Inspect these fields in the local JSON receipt.

- `coordination` records the initial, delivered state. `execution` records
  confirmed incorporation, per-worker timing and six local provider calls.
  `usage` counts external provider calls and spend, both zero.
- `history` tests the old contract digest against the combined revision as
  a negative control. `integration` must pass with the fresh handoff on the
  very same commit and tree. The expected tree is unchanged from the
  scripted Git rehearsal above.
- `workers` links each queued turn to its session, edit call and commit.
  `execution.recoveredSessions` identifies both workers' original prompts,
  completed edits and matching event ID sequences after a cold restart.
  Each digest covers the JSON array of pre-restart event IDs in order.
  Recovery time measures rediscovery of the session before the restart.
  The top-level `recoveredSession` summarizes the first worker only.

The isolated CLI authorizes only this synthetic exercise. It does not run
the hosted dispatch or accounting path, qualify credential isolation, or
measure model reasoning. No change is published. Starting the command
again creates new disposable assignments. It cannot resume a lost previous
command. Preserve uncertainty after a failed or interrupted run.
