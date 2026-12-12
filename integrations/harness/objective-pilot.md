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
