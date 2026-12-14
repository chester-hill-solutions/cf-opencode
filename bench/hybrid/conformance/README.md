# Recover a scoped edit after a lost reply

Run from the repository root on Linux with the frozen dependencies installed.
Local workerd needs loopback access. Neither host needs provider keys or hosted services.

```sh
bun --no-env-file --no-install bench/hybrid/conformance/run.ts
bun test tests/portable-conformance.test.ts
```

The first command emits one JSON report and exits successfully only if both hosts pass.
The second checks the evidence parser, workflow bindings and CLI refusals.
To isolate a Worker failure, run `bun run test:workers test/portable-conformance.test.ts`.
That creates a fresh case without emitting a paired receipt. For Bun failures check
SQLite availability and writable temporary storage. Fix the failure and rerun both hosts.
Each launcher has a temporary home, a restricted environment and a 90 second timeout.
The scenario rejects global fetch calls. This does not provide network isolation.
The report omits child logs and raw inputs. Per-host elapsed time includes startup.
`peakRSSBytes` reports Bun's child resource measurement when available, not a
simultaneous total for the process tree.

## What a pass proves

The #482 inventory must map both `tool:workspace_edit_files` and
`tool:workspace_edit_result` to the current scoped files workflow. The report
lists disabled and proposed workflows and counts other workflows outside this case.
Each run hashes the frozen `edit-ack-loss-v1` input with fresh, independent
operation and base revision IDs. The pairing command requires exactly one receipt
from each designated backend matching that run and the expected outcome.

Both hosts register the workspace tools plugin, issue one synthetic edit through
the Stow workspace functions, then lose the committed response and the immediate
inspection. Recovery must find one pending intent after restart, inspect the
original candidate, and replay the original result without publishing another
head or writing another object. Changing the input must fail. Changing only
the operation or only the session must deny receipt access. A second restart
checks the durable receipt, revision parent, head and SHA-256 of the stored bytes.

* Local workerd uses Durable Object storage with eviction and local R2 objects.
* A separate Bun process closes and reopens the standalone SQLite ledger and a
  second file-backed SQLite object **fixture** with conditional writes.

## Qualification is blocked

`bun --no-env-file --no-install bench/hybrid/conformance/run.ts --qualify`
exits 1 until #475, #469 and full #482 coverage are available. Unknown options
exit 2. A scoped pass keeps `fullQualification` false and changes no profile.
#477 remains open. The injected operation identity and test adapters cannot
verify real tenant authorization, settlement, process crash recovery, a portable
PGlite controller, remote object storage, native execution, interactive sessions,
other workflows or a hosted deployment.
