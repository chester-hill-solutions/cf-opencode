# Portable package qualification

Run in a disposable checkout on Linux with Bun 1.4.5. Install the two CI
prerequisites with `bun install --frozen-lockfile` and
`bun install --cwd runtime/opencode --frozen-lockfile`. Keep any registry
credentials confined to those steps. Then run the same gate as CI.

```sh
bun --no-env-file --no-install scripts/portability/check.ts --install
```

The trailing `--install` explicitly prepares both hybrid probes and both
PGlite fixtures from their own frozen lockfiles on public npm with lifecycle
scripts disabled. Omit it for a repeat run with installed inputs. Bun's
implicit package installation is disabled in both cases. The vector process
inherits only PATH and starts an empty in-memory database. No deployment,
provider, agent session or customer database is required.

## What a pass establishes

[The matrix](matrix.json) lists each direct runtime package, exact installed
version, adapter owner, allowed graph, entry and lock SHA-256. Lockfiles
carry the registry integrity digests. The check compares the two Linux
Stow sidecars to Dockerfile pins, checks the installed Stow and PGlite
assets including vector, and bundles each entry in memory. Worker builds
use workerd conditions and external host modules. The optional Anthropic
agent SDK is external to the guest build and is not exercised. Only the
portable driver fixture starts a database and runs a real vector query.
The other bundles establish resolution, not process startup or host parity.

The matrix covers runtime dependencies. Test-only development tools remain
outside the Worker import graph unless production code imports them.
[Source checks](boundaries.ts) follow reachable relative first-party modules,
declarations and literal dynamic imports. They reject unresolved `#` and
`@/` aliases, match bare imports by package name and detect common ambient
Worker symbols heuristically. Worker roots include both hybrid workers.
Only the storage worker's two staged Stow assets are handled separately
by digest checks and bundle resolution.
Dependency internals, deployment and power-loss durability remain separate
checks. See [the storage probe](../../bench/hybrid/standalone/pglite/README.md).

### Execution and interface inventory (#480)

All six entries must bundle. The table distinguishes what runs after install
from what still requires a host.

| Matrix root | Execution in this gate | Direct package licenses (MIT unless listed) |
| --- | --- | --- |
| `.` | Worker bundle and private Bun Fetch health probe | Apache-2.0: MCP server, Drizzle |
| `runtime/opencode` | Bundle only; requires isolated executor | All MIT |
| `bench/hybrid/harness` | Bundle only; requires workerd and harness bindings | Apache-2.0: MCP server |
| `bench/hybrid/storage` | Bundle only; requires workerd and staged Stow assets | Apache-2.0: Stow S3 |
| `bench/hybrid/standalone/pglite` | Bundle only; filesystem probe requires a trusted host | Apache-2.0: PGlite |
| `scripts/portability/vector` | Fresh Bun process, local WASM/data, extension creation and zero-distance query | Apache-2.0: PGlite, pgvector wrapper, Drizzle |

The vector process disables implicit installs; only the separate Linux SQLite
write/reopen test enforces socket denial. Neither assigns storage authority
([#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456)).

- **Adapter only:** keep Worker lifecycle, telemetry and D1 behind Worker
  entry points. The [private Bun entry](../standalone-fetch.ts) and
  session admission are checked through **all** implementation edges,
  including erased imports. There are no admission exceptions.
  [#462](https://github.com/chester-hill-solutions/cf-opencode/issues/462)
  checks the emitted public declaration graph with **no exceptions**, then
  compiles it as a fresh strict consumer with no automatic ambient packages
  and library checking enabled. Either failure blocks the boundary check.
- **No package change:** co-resolve Drizzle, PGlite and pgvector in the
  trusted fixture. Keep the existing executor, Stow and vendored contracts.
- **Reusable upstream changes:** none proposed. Require a failing minimal
  consumer before requesting one.

### Private Fetch entry (#462)

Run `bun --no-env-file --no-install scripts/standalone-fetch.ts` for a
no-listener health request. A trusted local host calls `openStandaloneFetch`
with the expected origin, pre-provisioned sessions, unique bearer credentials
and an explicit Settings handle per agent. Each session must provide an
observation client and workspace verifier so startup and periodic wakes can
settle turns and resume queued work. Missing bindings fail before any
actor opens. Close the host to retire its credentials, streams and timers.

Only the developer can submit an ordinary queued message. Both developer
and reader can use `POST messages/replay`, `GET turns/:id` and `GET events`
under the exact tenant/agent conversation key. MCP, controls, tools, native
grants and browser sessions are unavailable. Rate windows are per local
credential and activation; traces contain only server request ID and status.
Dispatch and observation use the admission owner's durable jobs. Heartbeats
are process-local; reconnect using the last received event ID.

Run `bun test tests/standalone-fetch.test.ts` and
`bun run test:workers test/conversation-events.test.ts` for the two
synthetic adapters. These exercise local SQLite and Worker fixtures, not
production provisioning, provider execution or paid settlement.

## Handling a failure

- Use the printed owner and path to restore missing files from the frozen
  install. Never bypass a failed vector or missing sidecar check.
- Keep Worker APIs, D1, Agents and tracing behind Worker adapters. Keep
  PGlite and NodeFS on the trusted host. Co-install Drizzle, PGlite and its
  matching vector peer there. No upstream change is required for this fixture.
- A version or digest mismatch needs deliberate review of the package,
  lockfile and release asset together. Compute replacement SHA-256 values
  with `sha256sum` only after validating the originating package. Run
  `bun test tests/portability-*.test.ts tests/{vault,vault-records,archive-crypto,credential-broker,tenancy-isolation}.test.ts`
  before and after a repin.
- Direct dependencies must declare MIT or Apache-2.0. Keep MIT copyrights
  and license text. For Apache-2.0 include the license, retain attribution
  and any NOTICE, and document modifications. Review bundled third-party
  licenses separately, particularly PostgreSQL and pgvector notices in
  WASM/data archives. This CI fixture does not authorize redistribution.

## Local evidence

A clean archive of `e3d3cf1` on Linux x64 with Bun 1.4.5 installed 635
root packages from frozen inputs with a warm package cache. The baseline
vendored contracts passed 54 tests across eight suites. All 96 Worker tests
selected by #452 passed locally with loopback. This does not measure a
cold network install. The separate frozen OpenCode install resolved 373
packages.

With the proposed changes, all six graphs passed the command above. The hybrid harness installed 506
packages and storage installed 28. The dedicated vector fixture resolved
PGlite 0.6.3, pgvector 0.1.3 and Drizzle 0.45.4 together, created the
extension, and measured zero distance for identical vectors. Synthetic
controls remove and corrupt a vector archive, change a shared pin and
a sidecar digest, and exercise forbidden imports in both directions.
Hosted CI and other architectures remain unverified.

## Cold-start the existing storage adapter

After the frozen installs above, run from the repository root on Linux with
Bun, a C compiler, Linux headers, binutils and an executable private temporary
directory under `/tmp`. No token, sudo or running service is needed.

```sh
bun --no-env-file --no-install scripts/portability/offline.ts
bun test tests/portability-offline.test.ts
```

The first command fails if it cannot enforce an offline run. It compiles one
native executable with the installed Bun, audits the compiler's input graph,
and builds a small network guard. Each phase rechecks ELF target and SHA-256
against the parent's build receipt. Each child gets fresh empty working,
home, cache and temp directories and only those directory variables. The
Linux guard sets no-new-privileges and a process-local seccomp filter before
execution. It verifies a denied socket call and blocks connections, socket
sends and new io_uring instances. This exercises trusted fixture code only.

The **write** process uses standalone conversation storage and its real SQLite
workspace ledger to commit a synthetic receipt and wake together. A new
**reopen** process checks the same pair against the parent's random value.
The fixture removes its stage and state on exit. A missing binary, target or
digest mismatch stops execution. Rebuild from the frozen checkout, inspect
storage on a timeout, and investigate transaction recovery if either value
is missing. Each command or child has a 30-second deadline.

Measured locally on Linux x64, Bun 1.4.5, SQLite 3.54.1 at base `b5af6fa`.
Both processes returned the expected pair with socket denial active. This
covers clean process restart only. Arm64, machine loss, portable HTTP,
isolated runtime startup and hosted CI remain unverified here. The vector
query in the package gate runs separately with its installed packages.
Its assets receive inspection only in the network-denied storage check.

### Distribution review for this fixture

| Component | Evidence and remaining obligation |
| --- | --- |
| Stow 0.4.4 | The installed S3 package declares Apache-2.0 but has no root LICENSE or NOTICE. Supply the license and check upstream notices. Preserve the Go Authors' [BSD-style license](https://go.dev/LICENSE) for `wasm_exec.js`. Inventory linked Go modules and notices for `stow-runtime.wasm` and both Linux sidecars before shipping. Dockerfile SHA-512 comparisons verify pins, not binary contents or rights. |
| Storage executable and guard | The 14 reviewed inputs include the job descriptor portal, its runtime and the committed Blood Wasm. Preserve the repository [MIT license](../../LICENSE) for first-party code and the guard, plus the CHS [encoding](../../blood/vendor/encoding/LICENSE) and [credential broker](../../blood/vendor/credential-broker/LICENSE) notices. The executable permits only the reviewed Bun SQLite and Node built-ins as external imports. |
| Native runtime | Bun is embedded. Retain [Bun's license and third-party notices](https://github.com/oven-sh/bun/blob/main/LICENSE.md), including applicable WebKit obligations. SQLite is [public domain](https://sqlite.org/copyright.html). ELF inspection on x64 found the host glibc loader, libc, libpthread, libdl and libm. These are supplied by the OS. Review glibc LGPL terms before packaging any of them. |
| PGlite and Drizzle | The two portable lockfiles contain only PGlite 0.6.3, pgvector wrapper 0.1.3 and Drizzle 0.45.4. All declare Apache-2.0. The PGlite packages include LICENSE, Drizzle lacked it at the package root, and none shipped a root NOTICE. Supply the Apache text and verify upstream notices. An added transitive package fails inventory review. |
| Embedded assets | [Pinned hashes](matrix.json) cover initdb.wasm, pglite.wasm, pglite.data and vector.tar.gz. The vector archive includes the extension library and SQL. Preserve [PostgreSQL](https://www.postgresql.org/about/licence/) and [pgvector](https://github.com/pgvector/pgvector/blob/master/LICENSE) copyright, permission and disclaimer text. Check the exact upstream builds and bundled libraries separately. |

The command prints component hashes, inspected package notices and native
dependencies. Distribution remains subject to review of the precise runtime
build, bundled third-party licenses and missing notices. The smoke creates no
release artifact or new storage authority.
