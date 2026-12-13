# Delegate the local pilot from a CLI or coding harness

Use the same private grant from two processes on one trusted machine. You
can leave one client running while the other checks progress, requests a stop
or recovers the exact original result.

By default the adapter runs the [local pilot](objective-pilot.md). It accepts one fixed,
two-task goal and a zero provider budget. Git edits are deterministic fixtures.
The local Worker checks and recovers real scoped branch admissions, then
cancels the queued turns. No arbitrary prompts, hosted route, real provider,
publication or credential supplied by the caller is supported.

## Prepare a private run

Use the pilot's prerequisites and a trusted checkout. Run
`bun --no-env-file scripts/objective-harness.ts --help` for the command list.
To prepare the pilot, start from the repository root.

```sh
bun install --frozen-lockfile
export ABOITEAU_OBJECTIVE_DIR="$(bun --no-env-file scripts/objective-harness.ts init)"
bun --no-env-file scripts/objective-harness.ts create
```

`init` issues one 24-hour local grant and prints only its directory under
your home. Keep that directory private. It holds an owner-only token,
manifest and SQLite journal. Use only a home directory on a private local
filesystem with Unix permissions. A process with your operating system
account can read your grant. This is a trusted local exercise.

`create` returns a JSON summary. Review the goal, pinned base commit, zero
spend limit and plan digest. Copy its `id` into the next command. This ID
identifies one invocation of the fixed plan, independently of the fixture's
constant run ID. Repeated creation with the same grant returns that invocation.

```sh
id='replace-with-the-id-from-create'
bun --no-env-file scripts/objective-harness.ts run "$id"
```

Leave the foreground process running. Copy the path printed by
`printf '%s\n' "$ABOITEAU_OBJECTIVE_DIR"` into the second client's private
environment. From the same checkout and account, use the original ID:

```sh
export ABOITEAU_OBJECTIVE_DIR='/absolute/path/from-the-first-client'
id='replace-with-the-id-from-create'
bun --no-env-file scripts/objective-harness.ts status
bun --no-env-file scripts/objective-harness.ts recover "$id"
```

Only completed recovery includes the original result. To save just its
JSON for review, run this after completion:

```sh
bun --no-env-file scripts/objective-harness.ts receipt "$id" > /tmp/aboiteau-objective.json
```

## Choose the isolated OpenCode run

For two real OpenCode sessions with a scripted provider on loopback,
install the locked runtime dependencies and issue a separate execution
grant. Use the same create, run, status, recover and cancel commands.

```sh
bun install --cwd runtime/opencode --frozen-lockfile
export ABOITEAU_OBJECTIVE_DIR="$(bun --no-env-file scripts/objective-harness.ts init execution)"
bun --no-env-file scripts/objective-harness.ts create
```

Check for `"profile":"execution"` before running. Each session gets a
temporary checkout and home directory. A local provider supplies fixed
tool calls. The driver verifies session recovery, both edits and the
combined revision. The top-level provider count covers external requests.
`execution.metrics.localProviderCalls` counts the scripted requests.
There is no live reasoning, paid dispatch or hosted sandbox proof.

Only the CLI can select this profile when issuing a new grant. The
original grant always runs its original profile. To exercise both
stdio clients, the CLI and revocation for this profile, run
`bun --no-env-file scripts/smoke-objective-harness.ts execution`.

## Connect a stdio MCP client

Set your harness's command to `bun`, arguments to
`["--no-env-file", "/absolute/checkout/scripts/objective-harness.ts", "stdio"]`,
and `ABOITEAU_OBJECTIVE_DIR` to the private directory. MCP uses stdio only. The execution profile uses
private loopback sockets for its local test processes. Keep this configuration out of the repository.

| MCP tool | Input | Effect |
| --- | --- | --- |
| `objective_create` | `{}` | Prepare the one approved goal or read its current state. |
| `objective_status` | `{}` | Return state and next action without a receipt. |
| `objective_run` | `{"id":"…"}` | Execute once and wait. Concurrent or repeated calls return current state. |
| `objective_recover` | `{"id":"…"}` | Return state and, after completion, the exact original result. |
| `objective_cancel` | `{"id":"…"}` | Cancel before running or request a stop at the next safe boundary. |

Set a client timeout long enough for the local Workers test runtime to
start. A lost response does not authorize another invocation. Use status
and recovery on the same grant. Initialization and revocation are CLI-only.

## Stop and recover safely

Use `bun --no-env-file scripts/objective-harness.ts cancel "$id"` from a
second process. A running pilot reports `stopping` while the current step
and cleanup finish. Cancellation suppresses release of a late result. If the
foreground runner stops reporting for 30 seconds, the outcome is
`interrupted`. Inspect locally before choosing a fresh grant. An interrupted
run cannot be resumed or automatically retried. The journal survives process
restarts and holds the final result with an integrity check, without a sandbox checkpoint.

After saving the receipt, run `bun --no-env-file scripts/objective-harness.ts revoke`.
This removes the grant and blocks further access, including already-connected
clients. It leaves local files and any exported copies in place. Remove the
specific private directory when your retention period ends. A fresh grant
creates a separate invocation and cannot reopen the previous one.

For an end-to-end check in a temporary private home, run
`bun --no-env-file scripts/smoke-objective-harness.ts`. It starts the pilot
over stdio, reconnects from a fresh MCP client, compares the CLI receipt
and verifies revocation. It removes its temporary home on exit.
