# Compare scoped host workflows

## Authenticated conversation workflows

```sh
bun --no-env-file --no-install bench/hybrid/conformance/run.ts --workflows
```

This CI profile runs the shared Fetch cases in separate local workerd and
Bun processes. Each receives a fresh run identity. The parent requires one
matching receipt per case and backend. It rejects missing, stale, duplicate
or changed results. The report contains the transport, checked effects,
elapsed time and child peak RSS. It omits credentials and conversation IDs.

- Two conversations submit concurrently with the same key against one agent’s
  final $0.10. One receives a turn and dispatches once against the only hold.
  The other receives an agent budget refusal (429) without a turn, queued work
  or a prompt. This case checks admission while the winning hold is active.

- Cancellation before admission must leave no prompt, charge or retry wake
  after reopening. The submitter and reader cannot cancel.
- A keyed ordinary queue turn submitted while runtime capacity is occupied
  must stay queued with its admission retry wake and no prompt, usage, hold or
  settlement. After eviction or reopening, only the durable wake/alarm may
  drain it: each tenant receives one prompt using the original turn ID, digest
  and reservation, with one settled usage and reservation. Replay, retry,
  authenticated turn/events reads and a restart after settlement must not
  dispatch or charge again, and foreign credentials must be denied.
- A deterministic provider waits for a one-time reply to an observed permission.
  The submitted turn must finish, settle usage once and retain its result after
  eviction or restart. Before and after restart, a reader retrieves the same
  assistant text with a nondecreasing reply cursor and caching disabled.
  A second tenant cannot read that reply. Reports omit the text and cursor.
- A typed provider expiry on the first one-time approval clears local pending,
  returns `409 not_pending`, records exactly one blocked `not_pending` receipt and
  sends no provider reply or settlement. Retry after restart, duplicate and
  never-existing requests return `404 unknown request`; auth, body and
  cross-tenant refusals leave pending, receipts, prompts and accounting unchanged.
- A lost acknowledgement on the first one-time approval returns `503 permission_dispatch_unknown`, retains pending and persists one unknown dispatch receipt. A delayed duplicate whose trusted provider reports the exact typed missing request clears pending, returns `409 not_pending` and keeps the original single unknown receipt without another reply, usage row or settlement. Retry after restart and never-existing requests return `404 unknown request`; auth, body and cross-tenant refusals remain unchanged.
- An authorized reader must find the submitted turn before and after restart.
  Invalid credentials, a foreign reader and a missing turn must fail.
  The provider must receive exactly one prompt across all reads.

These fixtures exercise the Worker and private checked-SQLite adapters. They
do not qualify PGlite, production providers, independent identity, active
interruption or matched performance. Full qualification remains blocked.

## Recover a scoped edit after a lost reply

Run from the repository root on Linux with the frozen dependencies installed.
Local workerd needs loopback access. Neither host needs provider keys or hosted services.

```sh
bun --no-env-file --no-install bench/hybrid/conformance/run.ts
bun test tests/portable-conformance.test.ts
```

The first command emits a `scoped-conformance/v2` JSON report and exits
successfully only if both hosts pass. V2 is not interchangeable with the
earlier immediate-ack-loss receipt.
The second checks the evidence parser, workflow bindings and CLI refusals.
To isolate a Worker failure, run `bun run test:workers test/portable-conformance.test.ts`.
That creates a fresh case without emitting a paired receipt. For Bun failures check
SQLite availability and writable temporary storage. Fix the failure and rerun both hosts.
Each launcher has a temporary home, a restricted environment and a 90 second timeout.
The scenario rejects global fetch calls. This does not provide network isolation.
The report omits child logs and raw inputs. Per-host elapsed time includes
startup and ends at receipt validation. `peakRSSBytes` is Bun's child-process
maxRSS measurement when available; it excludes descendants and is not a
simultaneous total for the process tree. Treat both as bounded local fixture
observations, not #468 matched performance measurements.

## What a pass proves

The #482 inventory must map both `tool:workspace_edit_files` and
`tool:workspace_edit_result` to the current scoped files workflow. The report
lists disabled and proposed workflows and counts other workflows outside this case.
Each run hashes the versioned `edit-delayed-ack-reconnect-v2` input with fresh, independent
operation and base revision IDs. The pairing command requires exactly one receipt
from each designated backend matching that run and the expected outcome.

Both hosts register the workspace tools plugin and commit one synthetic edit.
The callback is held across a host restart and its acknowledgement is then
dropped. The immediate inspection acknowledgement is also dropped. The stale Bun handle must refuse the save after close. The Worker stub reopens and returns `unknown`. Both paths must preserve the original pending receipt. Recovery
must find one pending intent, inspect the original candidate and replay the
same result without another edit, head publication or recovery write. Changing
the input must fail. Changing only the operation or only the session must deny
receipt access. A second restart checks the durable receipt, revision parent,
head and SHA-256 of the stored bytes. The paired receipt requires an explicit
trace for delayed callback, restart, duplicate replay, reconnect and inspection
acknowledgement loss on each host.

* Local workerd uses Durable Object storage with eviction and local R2 objects.
* A separate Bun process closes and reopens the standalone SQLite ledger and a
  second file-backed SQLite object **fixture** with conditional writes.

## Qualification is blocked

The report reads the existing #468 evidence matrix and frozen protocol digest.
That matrix rejects a changed/stale protocol source, keeps the all-native and
hybrid profiles separate from this workerd/Bun conformance pair, and retains
zero matched rows while the protocol says `not-measured` and
`executionEligible: false`. It does not treat this smoke as a matched
measurement.

`bun --no-env-file --no-install bench/hybrid/conformance/run.ts --qualify`
exits 1 until #475, #469 and full #482 coverage are available. Unknown options
exit 2. A scoped pass keeps `fullQualification` false and changes no profile.
#477 remains open. The injected operation identity and test adapters cannot
verify real tenant authorization, settlement, process crash recovery, a portable
PGlite controller, remote object storage, native execution, interactive sessions,
other workflows or a hosted deployment.
