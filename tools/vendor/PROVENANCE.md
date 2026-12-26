# Vendored package provenance

Aboiteau installs these MIT-licensed CHS packages from this directory. The
root manifest also overrides transitive CHS dependencies to the same archives.
A clean build needs public downloads, but no GitHub Packages token.

## Public source and tests

See the [pinned source table](#archive-identity) for each package.

For example, to inspect Vault from outside CHS:

```sh
git clone https://github.com/chester-hill-solutions/vault.git
cd vault
git checkout --detach bfd44a5e9f664f243fa7ac928060e44f9fdb2879
bun install --frozen-lockfile --ignore-scripts
bun run verify
bun run typecheck
bun run test
```

Aboiteau selects reader-first writes for account secrets and provider snapshots.
Stage all readers, including restore and rollback builds, before any separately
approved writer change. New and v2 rows stay v2. Existing v3 rows require
dual readers even after rollback. Retain keys, revisions and revocations;
never restore older credentials to resolve a conflict. The broker is available to the trusted host; the package pin does not
grant provider access. Vault, catalog and broker match the public source
mirror of CHS 8340b99. Rebuild with the package versions and hashes below.

The original three snapshots share the `aboiteau-75d2f81` tag. Each verifier downloads
the corresponding archives at that Aboiteau revision, checks their SHA-256
and compares all built JavaScript and declarations byte for byte. This does
not compare package metadata, gzip headers or test files. The mirrors use
standalone build manifests. Vault's PostgreSQL test uses a public PGlite
fixture in place of the upstream test helper.

## Checking and releasing public source

Run `python3 -B scripts/public_source.py` with Python 3.10+, Git, Node and
Bun. CI does this in the `check` job. It installs the tracked Bun locks with
a fresh home and no inherited credentials, rejects unknown local or remote
package sources, and builds each pinned public commit. It compares the
actual vendored archives with those builds, including entry points and all
`dist/` files. This covers the CHS archives below; public npm packages are
checked for installability, not independently rebuilt.

To update a mirror:

1. Commit the replacement archives on a public Aboiteau branch. Update
   package references, overrides, frozen locks and portability pins. Keep
   the candidate commit reachable so mirror reviewers can fetch its files.
2. From Aboiteau, supply the full upstream and candidate commit IDs. Example:

   ```sh
   python3 -B scripts/release-mirror.py vault vault credential-catalog credential-broker \
     --upstream ../chester-hill-solutions --source "$CHS_COMMIT" \
     --aboiteau "$PUBLIC_ARCHIVE_COMMIT"
   ```

   The first argument is the repository; list only packages being refreshed.
   The command reads committed source and tests, keeps the public build
   harness, refreshes the verifier and lock, and checks the whole group
   against local and public archives. If dependencies or compiler settings
   changed, adapt the standalone harness before releasing.
3. Review the printed diff, especially fixtures and tests for private data.
   Repeat with `--publish-tree <reviewed-tree-id>` to atomically push the
   mirror commit and `aboiteau-<12-character-candidate-id>` tag. A changed
   tree or non-fast-forward push stops publication. This is a maintainer
   command; CI has no mirror write credentials.
4. Commit the updated `sources.json` and generated table below alongside
   the dependency change. Run the full check. For Ratchet Strap, which has
   its own upstream, update its public commit, version and digest directly.
   To regenerate the table from the repository root:

   ```sh
   python3 -B scripts/public_source.py --write-table
   ```

## Archive identity

The December 9, 2026 builds used a working tree based on CHS commit
`84255c49d2a1465b4cc8161628035a5e75f0230a`. That revision alone does not
reproduce the auth family. The Auth mirror includes the matching working-tree
source for auth, app-origin from its archive and the matching auth-d1 source
from `1529a1e310a6b0c93b9e8ea3cadf94007dbcda62`. The latter revision also
supplied the December 12 Vault, catalog and encoding sources.

When replacing an archive, link its matching public source, update the hash
and compare its build before changing the application pin. Keep earlier
source tags available for people reviewing old releases.

| Public source | Package | Version | Archive SHA-256 |
|---|---|---|---|
| [vault @ bfd44a5e](https://github.com/chester-hill-solutions/vault/tree/bfd44a5e9f664f243fa7ac928060e44f9fdb2879/packages/vault) | `@chester-hill-solutions/vault` | 0.11.0 | `964ac1e9925d27451d075e9929a9b0d72d85e42194d1864d2c35745930a20090` |
| [vault @ bfd44a5e](https://github.com/chester-hill-solutions/vault/tree/bfd44a5e9f664f243fa7ac928060e44f9fdb2879/packages/credential-catalog) | `@chester-hill-solutions/credential-catalog` | 0.5.2 | `6444d8253522c894bcb0f2f931631a4b362cff8c324730504bb58c51e210810c` |
| [vault @ bfd44a5e](https://github.com/chester-hill-solutions/vault/tree/bfd44a5e9f664f243fa7ac928060e44f9fdb2879/packages/credential-broker) | `@chester-hill-solutions/credential-broker` | 0.1.2 | `db70e2e3c5f9a61790f5c88f27c705da415aa4d71976e3ebb5d2de3c6bbd2665` |
| [auth @ 1c082c49](https://github.com/chester-hill-solutions/auth/tree/1c082c49b2ba775b9059128dddff2add72f40c11/packages/app-origin) | `@chester-hill-solutions/app-origin` | 0.2.0 | `272d7e3c50c6d4630ce0f8095c2f3e422224eb77e2863e71c87a80f9d595bb2a` |
| [auth @ 1c082c49](https://github.com/chester-hill-solutions/auth/tree/1c082c49b2ba775b9059128dddff2add72f40c11/packages/auth) | `@chester-hill-solutions/auth` | 0.16.0 | `ddf51b8e023aa8bab974d919aaf0be32f14422d18536b38ebdbb4dee458f8145` |
| [auth @ 1c082c49](https://github.com/chester-hill-solutions/auth/tree/1c082c49b2ba775b9059128dddff2add72f40c11/packages/auth-d1) | `@chester-hill-solutions/auth-d1` | 0.11.1 | `f75751209413d816b7556f3ff47435d4eea56353cb19430d0ffc873327e793f0` |
| [chs-foundations @ a20279a8](https://github.com/chester-hill-solutions/chs-foundations/tree/a20279a8c1c12eb138011ee62991e979a0cfe234/packages/encoding) | `@chester-hill-solutions/encoding` | 0.1.0 | `fe3ad98286923f2e26167ead18020c3a962fa4872cef26285bff00a24e35b90c` |
| [chs-foundations @ a20279a8](https://github.com/chester-hill-solutions/chs-foundations/tree/a20279a8c1c12eb138011ee62991e979a0cfe234/packages/telemetry) | `@chester-hill-solutions/telemetry` | 0.1.0 | `8786c88bc53721a2002c529796e87ff180bdd561030751fabb1a83cdb06fcfaa` |
| [ratchet-strap @ 8ba656a6](https://github.com/chester-hill-solutions/ratchet-strap/tree/8ba656a6aa6f951838437f57bacb4fea80a3c9a3) | `@chester-hill-solutions/ratchet-strap` | 0.7.3 | `99a67992b769ab70f43dc629f56fc9be04f6ace82c0917df79dc9e66da38815f` |
