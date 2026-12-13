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
The legacy admission adapter still reaches Worker types, so that lane covers
runtime edges only. Dependency internals, deployment and power-loss durability
remain separate checks. See [the storage probe](../../bench/hybrid/standalone/pglite/README.md).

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
