# Local hybrid qualification

From the project root, run a profile with the root dependencies installed and Bun and Node available.

```sh
sh bench/hybrid/run-local.sh harness
sh bench/hybrid/run-local.sh product
sh bench/hybrid/run-local.sh conversation
sh bench/hybrid/run-local.sh private-import
sh bench/hybrid/run-local.sh storage
```

Each profile installs its locked dependencies in a fresh temporary directory, binds loopback and writes a JSON receipt there. The script prints the directory and result. Allow enough space for the temporary package installation. The native storage profile needs a platform binary supplied by Stow 0.4.4. The recorded host was macOS arm64 with Node 26.3.1, Bun 1.4.4, Wrangler 4.169.0 and workerd 1.20261127.1. The workers have local fixture bindings and fixed inputs. Use them only with the local runner.

Run `bunx vitest run test/hybrid-file-recovery.test.ts` to check recovery
between two separate file tool calls in one operation. The first edit
commits. The second loses contact either before the write or after commit,
and immediate inspection fails. After Durable Object eviction the test
reads both receipts. It expects the first edit to stay committed and the
second to remain unknown until Stow can prove publication. Neither edit
is sent again. This checks the tool boundary. Resuming a complete program
or a pending approval needs separate qualification.

For a local test of the native writer across Durable Object evictions, run
`bunx vitest run test/hybrid-native-recovery.test.ts`. It uses the Worker
coordinator and grants, Stow workspace operations over emulated R2, and the
turn usage ledger. A lost publication reply must resolve to the original
revision after another edit advances the head. A stale input must prevent
handoff. An unverified result must keep competing writers out until the
original collector supplies proof. Revocation then discards the output and
retains usage. The collector and its timestamps are synthetic. This test
covers durable job recovery only. It cannot establish actual VM starts,
pricing, interpreter resume or comparative performance.

| Capability | Local proof | Release boundary |
| --- | --- | --- |
| OpenCode submit, run, wait, replay | A deterministic provider calls a single read tool. The final answer must equal the stored random fixture value. Resubmitting the operation after a real DO eviction returns the original result with no new tool or model call. | The isolated fixture has no container binding. The conversation profile below covers local public admission. |
| Durable event and usage identity | Read the SDK session log on each host. Drop a successful usage-write acknowledgement, evict the harness and Settings objects, then replay. The real ledger retains two distinct sources and releases the original hold after terminal proof. | The local provider has zero cost. Actual billing and interruption during a provider call need separate checks. |
| Stow binary objects, conditional publication and restart | Both implementations run the same phase functions. Stage two immutable job results, race their distinct publications against one head, discard the success acknowledgement and advance the head again. Walk the committed ancestry to identify the original winner and verify the base, both candidates and the later revision. Missing history or an exhausted lookup bound returns unknown with zero writes. | Native gets SIGKILL between phases. Embedded closes its Wasm handle and the runner evicts the DO between phases. These fault boundaries do not cover power loss or a crash inside a storage transaction. |
| Object and named workspace backup | Copy the quiescent object fixture or a named workspace revision through Aboiteau’s authenticated archive into a fresh store of the opposite kind. Advance the source head during workspace backup. Verify the selected ancestry and content before publishing the destination head. | Both directions preserve the selected revision while the editor continues. Tampered archives and interrupted staging leave the destination head absent. The fixture limit is 16 objects and 1 MiB. Physical catalogue restoration, key recovery and full workspace/session recovery remain open. |
| CodeMode tool composition | OpenCode exposes `execute` to the deterministic provider. Its program reads two scoped values and returns the joined result. Host eviction and resubmission preserve the result and call counts. | Product mutation and approval recovery require separate checks. |
| Named workspace reads and multi-file edits | Both Stow candidates retain the original snapshot and the losing candidate. The verified head produces the same Git tree with exact content and executable mode. An edit with a preassigned revision ID can be reconciled after a later publication with zero storage writes. | The fixture supports bounded regular files. The Git command runs as a local process. Native job dispatch, symlink support in this workspace format and full repository restore remain open. |

The embedded candidate uses Stow's published Go Wasm, ContentObjectHost and ContentStore. The DO commits immutable record metadata and the catalogue head in one SQLite transaction. R2 holds content by digest. Each fixture phase opens a fresh runtime and its chunk cache is disabled. The adapter retains all fixture objects. Physical usage in the receipt is the adapter's payload and record accounting, excluding R2 traffic and database overhead. Garbage collection, physical quotas, shared-host concurrency and disaster recovery need separate qualification. The fixture's job identities occupy a controlled key namespace. Recovery knows two original attempt IDs and follows immutable parent records from a later committed head, with a bounded lookup. Retention and pruning of production receipts still need qualification.

The product profile joins message admission, OpenCode, the Stow workspace and Settings. Its deterministic ledger task reads a named revision, edits two files, settles accounting and replays the completed turn after eviction. A trusted independent evaluator checks the exact file set and runs the L1 oracle and public tests.

The conversation profile uses the public HTTP API and the production Conversation class. It authenticates the same edit, reads its retained reply, restarts the host, and replays the request. A second case holds workspace verification open while the turn retains its reservation. Recovery must complete with the same edit and model-call counts. The deployed host selection and real provider pricing require separate qualification.

To reproduce the separate Linux check, build `runtime/check/Dockerfile` from the project root and pass the resulting local image ID and product result to the collector. The last argument must identify a fresh private evidence directory on the first run. A second call with the same arguments inspects the original job. Each command below runs locally.

```sh
docker build --network none -f runtime/check/Dockerfile -t aboiteau-local-check .
image_id=$(docker image inspect aboiteau-local-check --format '{{.Id}}')
bun bench/hybrid/native-check.ts "$product_result" "$image_id" "$job_directory"
```

Set `product_result` to the product profile's saved `result.json` and `job_directory` to the desired evidence path. The native collector verifies the source, passes it to the offline checker, validates both tests and confirms cleanup. This exercises the local collector separately from the agent turn. Release latency and cost remain unmeasured. The [acceptance protocol](acceptance.json) fixes the workload, denominators and thresholds. The [canonical roadmap](../../docs/roadmap.md#hybrid-execution) owns integration and release gates.

Use the same local checker image to exercise the native check from inside a public conversation.

```sh
HYBRID_CHECK_IMAGE="$image_id" sh bench/hybrid/run-local.sh mixed
```

The mixed profile imports the original Git tree into Stow, submits one authenticated message, and runs the real collector when its native job becomes available. It verifies the claimed commit against an independent Git checkout, checks both test names and cleanup, and reads the source and test again from the published successor revision in the same turn. The fixture uses a deterministic model and one operator-granted command. Docker Desktop provides a shared Linux VM for this profile.

Set `HYBRID_LOSE_CHECK_ACK=1` on the same command to discard the first claim and completion acknowledgements. The verifier checks that a fresh collector recovers the original receipt and both collectors together start one checker. Set `HYBRID_RESTART_HARNESS=1` separately to interrupt the active host after a committed edit. The verifier checks for a second host generation in the same turn, the original edit receipt and exactly one native job. [Recorded runs](../../docs/evidence/hybrid-mixed-2026-12-02.json).

On the qualified Apple Silicon host, set `HYBRID_CHECK_VM=1` to boot a dedicated offline Linux VM for the check. The runner uses Docker Desktop's installed QEMU and LinuxKit kernel, the pinned local arm64 checker image and Go to build the guest bootstrap. It records the actual start, verified command result and confirmed shutdown. The authenticated admission grants one fixed `bun test` against a revision from this turn. The verifier checks that replay keeps the same turn and that changing the grant under the same key returns HTTP 409.

```sh
HYBRID_CHECK_IMAGE="$image_id" HYBRID_CHECK_VM=1 HYBRID_RESTART_HARNESS=1 sh bench/hybrid/run-local.sh mixed
HYBRID_CHECK_IMAGE="$image_id" HYBRID_CHECK_VM=1 HYBRID_LOSE_CHECK_ACK=1 sh bench/hybrid/run-local.sh mixed
```

## Independent edit-owner recovery (#464)

[Original SQLite receipt](../../docs/evidence/hybrid-owner-recovery-464.json) ·
[PGlite lifetime receipt](../../docs/evidence/hybrid-owner-lifetime-464.json).
From the repository root with frozen root dependencies and both locked
Stow packages (client and platform binary) in the Bun cache:

```bash
(
  set -eu
  cd bench/hybrid/storage
  cache="$HOME/.bun/install/cache"
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  env -i PATH="$PATH" HOME="$scratch" bun --no-env-file install --offline \
    --frozen-lockfile --ignore-scripts --cache-dir "$cache"
)
bun --no-env-file --no-install bench/hybrid/storage/owner-recovery.mjs
(cd bench/hybrid/standalone/pglite && bun --no-env-file install --offline --frozen-lockfile --ignore-scripts)
bun --no-env-file --no-install bench/hybrid/storage/owner-recovery.mjs --pglite
bun --no-env-file --no-install test tests/managed-stow-authority.test.ts \
  tests/managed-stow.test.ts tests/standalone-workspace-ledger.test.ts tests/work-register.test.ts
```

Run the companion writer controls with both service tests enabled:

```bash
(
  set -eu
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  ABOITEAU_NATIVE_WRITER_STOW=1 ABOITEAU_NATIVE_WRITER_CANCEL_STOW=1 \
    ABOITEAU_NATIVE_WRITER_CACHE_ROOT="$PWD/bench/hybrid/storage" \
    ABOITEAU_NATIVE_WRITER_REPORT="$scratch/writer.json" \
    ABOITEAU_NATIVE_WRITER_CANCEL_REPORT="$scratch/cancel.json" \
    node --test bench/hybrid/storage/{native-writer-inspection,workspace,workspace-cancel,workspace-release,workspace-check}.test.mjs
)
```

The owner fixture exits nonzero on a missed crash or failed assertion.
Compare outcomes and identity relationships; synthetic revision IDs and
the winner of the conditional write race can change. Each cut gets a fresh
root. The tool owner dies by SIGKILL after the candidate manifest PUT,
after the conditional head PUT, or after the workspace returns a commit
but before the plugin receives it. A replacement owner retries the same
call on the live service. For the two published cases the fixture withholds
a successful inspection reply; the staged case is naturally unresolved.
The pending SQLite or PGlite intent must survive unchanged.

With the replacement plugin and ledger still open, kill Stow, reopen the
same filesystem, verify the managed authority marker and advance the head
once from a separate client. The result tool must identify the original
candidate as a conflict, commit or commit respectively without writing.
Another process replays the terminal receipt without contacting storage.
The fixture checks exact text and binary bytes, modes, parents, changed
input and path refusal. It also replays the earlier object race, rejects a
dropped pagination cursor and keeps incomplete ancestry unknown.

The fourth cut transfers controller generation 1 to 2 after staging,
immediately before the conditional head PUT. The old handle's dispatch
and disposal both fail. The write count stays at two and the head stays
at the parent. Generation 3 recovers a conflict after the competing edit.
Stow service starts and native writer fences are independent counters.

For the lost reply, request disposal after Stow commits but before the
tool sees the reply. The next process must find the durable `draining`
state. Every cut requests disposal during unknown inspection. New claims
and writes fail, but the original handle can inspect. Only a terminal
receipt in the ledger transaction releases the binding; the controller
disconnects after commit. A fresh process replays without connecting.
This releases workspace access, not candidate bytes or review state (#485).

[Terminal commit rejection (#464)](../../docs/evidence/hybrid-owner-rollback-464.json)
records the `lost-reply` entry from each command above. After Stow restarts,
read back the staged original receipt and `released` owner in one transaction.
As in #457, hold a SQLite shared reader through COMMIT (`SQLITE_BUSY`,
allow ten seconds) or insert a deferred PGlite foreign-key violation
(`23503`). The callback must finish and COMMIT must fail. Check the same
client remains connected and the unresolved intent is unchanged both
before and after closing and reopening the controller database.

Advance the generation and refuse lookup, disposal and dispatch with the
old token. The new owner inspects the original candidate, commits the same
receipt and disconnects once, even with repeated disposal. The count tracks
controller release, excluding transport replacement during Stow restart.
Both lookups together issue zero PUTs. Another process replays the receipt
without a connection. These are known rollbacks, not power-loss tests.

The fixture serializes tool PUTs and handoff on one controller database.
It assumes exclusive directory ownership and waits for process death
before reopening. It does not revoke credentials held by another process
or cancel a request already in flight. Repeat with #457 directory admission
and migration and #463 runtime interruption before claiming integration.

## Standalone native Stow process

The bounded workspace comparison includes five forced service stops on this host. [Recorded process and storage evidence](../../docs/evidence/hybrid-stow-service-2026-12-02.json).

Run the separately served native backend against the same bounded workspace contract and compare its verified files and Git tree with the embedded Worker backend:

```sh
export STOW_FIXTURE_CACHE=/path/to/stow-0.4.4-cache
node bench/hybrid/storage/native-service.mjs "$STOW_FIXTURE_CACHE"
node --test bench/hybrid/storage/native-service.test.mjs
```

`STOW_FIXTURE_CACHE` is the parent directory containing `node_modules/@chester-hill-solutions/stow-s3@0.4.4` and its platform package. The runner launches the resolved `stow-s3 serve` binary as its own loopback-only process, connects through the package's `Stow.connect` API, and uses the real authenticated S3-compatible protocol. It keeps one filesystem-backed repository directory and private cache directory across five native service generations; SIGKILL after a committed edit, after a losing candidate is staged, and around edit recovery proves process-restart persistence. The same qualification runs against the embedded Worker with DO eviction between calls. The independent Git tree, file bytes, deletion, binary payload and executable mode must match.

This is a local synthetic durability check for process death and restart. It does not qualify disk or machine loss, shared-host contention, hosted service operation, production repository scale, or power-loss durability.

To exercise private Git import on the same service, run
`bun bench/hybrid/harness/repository-import-verify.mjs "$STOW_FIXTURE_CACHE"`.
The fixture uses authenticated Git HTTP on loopback, checks the selected
commit and tree, drops the first Stow acknowledgement, advances the head,
and restarts the service before importing again. The retry must recover the
original revision with zero writes. The fixture also covers a bad credential,
identical files under a different binding, and an empty repository.
[Private import evidence](../../docs/evidence/hybrid-private-repository-import-2026-12-02.json).

The `private-import` profile runs the public repository PUT and first message
against an authenticated local Git server and a standalone Stow process.
It drops an acknowledgement after a real import. A second Bun process must
recover the same root without another Git request, credential lookup or
signed Stow PUT. The OpenCode program then reads, edits and verifies the
private README. The profile checks session identity, settlement, zero task
VM starts and replay across storage and harness restarts.
[Public workflow evidence](../../docs/evidence/hybrid-public-repository-import-2026-12-02.json).

The standalone component installation check runs from the repository root
with `sh bench/hybrid/standalone/verify-import-host.sh`. It uses the cached
Linux arm64 checker image with external networking disabled.
[Linux import host evidence](../../docs/evidence/hybrid-private-import-host-linux-2026-12-02.json).

To check the standalone OpenCode session on macOS arm64, supply the verified
Stow 0.4.4 executable and its SHA-256. From the repository root, run
`bun --no-install bench/hybrid/standalone/portable-opencode-verify.mjs /absolute/path/to/stow-s3 <sha256>`.
The command creates a private workspace, runs the deterministic CodeMode
edit, restarts the OpenCode server and checks the committed revision and
edit receipt. Its JSON output includes the tested source hashes and the
scope of its one-turn admission fixture.
[macOS receipt](../../docs/evidence/hybrid-portable-opencode-macos-2026-12-02.json).

Append `--owner-interruption` for the #464 managed-route cut. The verifier
kills the local OpenCode server after staging, advances the SQLite fixture
generation and resumes the outstanding HEAD request with its still-current
ETag. After a separate edit wins, a new CodeMode prompt in the same restarted
session must recover the original conflict without any recovery PUTs.
This measures explicit receipt lookup, not automatic turn resumption, Linux
PGlite ownership or machine loss.

On Linux with `/usr/bin/flock`, use the same binary and digest with
`--locked-turn` instead. Install the frozen runtime, storage and
`bench/hybrid/standalone/pglite` dependencies first. A separate controller
holds the PGlite directory lock and runs the scoped tools. OpenCode gets only
the authenticated head, README.md read/edit and edit-result calls. The verifier
checks missing and incorrect auth, invalid scope, unknown operations and stale
generations before accepting the receipt.

The verifier saves the paused HEAD request, kills OpenCode, requires a busy
controller directory, then kills the controller separately. Its successor
must recover the original intent and handle, reject the captured dispatch
before the ETag changes, and exclude another controller. The competing edit
uses a separate writer. The restarted prompt must inspect the retained conflict
with zero recovery PUTs. This synthetic admission does not qualify automatic
turn resumption, product accounting or machine loss.

Append `--product` to that command to submit an authenticated message with
a real budget reservation. The recorded macOS run recovered one turn and one
prompt after restart. Replaying a lost usage acknowledgement retired the
reservation once. Reopening the host consumed the durable wake and completed
settlement without an explicit observe call. The same product episode passes
on Linux arm64 in the offline container with zero task VM starts, and both
receipts were taken from the reconciled source manifest.
[macOS product receipt](../../docs/evidence/hybrid-standalone-product-macos-2026-12-02.json) · [Linux product receipt](../../docs/evidence/hybrid-portable-opencode-product-linux-2026-12-02.json) · [Linux fixture receipt](../../docs/evidence/hybrid-portable-opencode-linux-2026-12-02.json).

The Linux arm64 verifier runs the same program in an unprivileged, offline
service VM. On the Apple Silicon QEMU host, copy `runtime/opencode/package.json`
and `runtime/opencode/bun.lock` into a fresh directory. In that directory run
`bun install --frozen-lockfile --ignore-scripts --os=linux --cpu=arm64 --libc=glibc`.
From the repository root, pass the pinned Linux Stow package and that dependency
directory to `bun --no-install bench/hybrid/standalone/verify-portable-linux.mjs /absolute/path/to/stow-s3-linux-arm64-0.4.4.tgz /absolute/path/to/dependencies`.
The host needs the pinned checker image locally to prepare its first boot.
The guest verifies the staged source and dependencies before running OpenCode.

## Concurrent native and lightweight edits

On the same Apple Silicon host with the pinned checker image installed, run
`sh bench/hybrid/run-local.sh writer`. The local operator reserves a Stow
revision and starts one offline VM. While it runs, an authenticated public
message reads the committed source and queues an edit. The verifier recreates
the Stow host, checks that the fence and queued receipt survived, and checks
the queue timestamp against the machine lifetime. After shutdown it verifies
the native output and reopens the receipt from a fresh process. The same
OpenCode turn then inspects its retained conflict and reconciles the edit
against the native revision. The final comparison checks every file, mode
and byte, including a deletion and the generated binary. The deliberate
wait in the test creates concurrency for this correctness check.
[Recorded workflow](../../docs/evidence/hybrid-native-writer-2026-12-02.json).

Set `HYBRID_WRITER_FAILURE=1` to make the generator fail after writing its
files. The verifier drops the failure acknowledgement, reopens the receipt
in a fresh process, and checks that the waiting editor committed against its
original revision. It verifies every file to confirm that the partial native
output stayed private.

The `public-writer` profile starts at the authenticated Conversation message
route. Set `HYBRID_CHECK_IMAGE` to the pinned checker image ID and run
`sh bench/hybrid/run-local.sh public-writer` on the qualified Apple Silicon
host. It runs one successful native writer, revokes another before claim,
and revokes a third while its QEMU process is alive. The last case verifies
that the lightweight editor can write again after the stopped VM's output
is discarded. The collector reopens its recorded result in a fresh process.
The deliberately slow fixture command provides the window for revocation.
[Public writer evidence](../../docs/evidence/hybrid-public-native-writer-2026-12-02.json) · [Operator setup](../../docs/runbooks/workspace-repository.md#granting-a-native-workspace-edit).
