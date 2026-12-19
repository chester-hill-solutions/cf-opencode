# Vendored package provenance

Aboiteau installs these MIT-licensed CHS packages from this directory. The
root manifest also overrides transitive CHS dependencies to the same archives.
A clean build needs public downloads, but no GitHub Packages token.

## Public source and tests

| Repository at the verified commit | Packages | Verification |
| --- | --- | --- |
| [Vault](https://github.com/chester-hill-solutions/vault/tree/5c1a53cff78b0789a197d696f609425b03d6a142/packages) | vault 0.9.0, credential-catalog 0.4.0 | `bun run verify` |
| [Auth](https://github.com/chester-hill-solutions/auth/tree/1c082c49b2ba775b9059128dddff2add72f40c11/packages) | auth 0.16.0, auth-d1 0.11.1, app-origin 0.2.0 | `bun run verify` |
| [CHS Foundations](https://github.com/chester-hill-solutions/chs-foundations/tree/a20279a8c1c12eb138011ee62991e979a0cfe234/packages) | encoding 0.1.0, telemetry 0.1.0 | `bun run verify` |
| [Ratchet Strap](https://github.com/chester-hill-solutions/ratchet-strap/tree/8ba656a6aa6f951838437f57bacb4fea80a3c9a3) | ratchet-strap 0.7.3 (development) | `bun run build`, then compare `dist/` as below |

For example, to inspect Vault from outside CHS:

```sh
git clone --branch aboiteau-75d2f81 --depth 1 https://github.com/chester-hill-solutions/vault.git
cd vault
bun install --frozen-lockfile --ignore-scripts
bun run verify
bun run typecheck
bun run test
```

The three mirrors share the `aboiteau-75d2f81` tag. Each verifier downloads
the corresponding archives at that Aboiteau revision, checks their SHA-256
and compares all built JavaScript and declarations byte for byte. This does
not compare package metadata, gzip headers or test files. The mirrors use
standalone build manifests. Vault's PostgreSQL test uses a public PGlite
fixture in place of the upstream test helper.

For Ratchet Strap, check out the linked commit, install with the same frozen
install command and build. From that checkout, with `ABOITEAU` set to the
absolute path of this repository, compare the build:

```sh
archive="$ABOITEAU/tools/vendor/chester-hill-solutions-ratchet-strap-0.7.3.tgz"
printf '%s  %s\n' 99a67992b769ab70f43dc629f56fc9be04f6ace82c0917df79dc9e66da38815f "$archive" | shasum -a 256 -c - &&
  (tmp=$(mktemp -d) || exit 1; trap 'rm -rf "$tmp"' EXIT
   tar -xzf "$archive" -C "$tmp" package/dist && diff -qr "$tmp/package/dist" dist)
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

| File | Package | Version | SHA-256 |
|---|---|---|---|
| `chester-hill-solutions-auth-0.16.0.tgz` | `@chester-hill-solutions/auth` | 0.16.0 | `ddf51b8e023aa8bab974d919aaf0be32f14422d18536b38ebdbb4dee458f8145` |
| `chester-hill-solutions-auth-d1-0.11.1.tgz` | `@chester-hill-solutions/auth-d1` | 0.11.1 | `f75751209413d816b7556f3ff47435d4eea56353cb19430d0ffc873327e793f0` |
| `chester-hill-solutions-app-origin-0.2.0.tgz` | `@chester-hill-solutions/app-origin` | 0.2.0 | `272d7e3c50c6d4630ce0f8095c2f3e422224eb77e2863e71c87a80f9d595bb2a` |
| `chester-hill-solutions-telemetry-0.1.0.tgz` | `@chester-hill-solutions/telemetry` | 0.1.0 | `8786c88bc53721a2002c529796e87ff180bdd561030751fabb1a83cdb06fcfaa` |
| `chester-hill-solutions-credential-catalog-0.4.0.tgz` | `@chester-hill-solutions/credential-catalog` | 0.4.0 | `4d5be97909c7f9a876da12e0aaddb7ee2f2fa7878564e3bf5220df8db14a7962` |
| `chester-hill-solutions-encoding-0.1.0.tgz` | `@chester-hill-solutions/encoding` | 0.1.0 | `fe3ad98286923f2e26167ead18020c3a962fa4872cef26285bff00a24e35b90c` |
| `chester-hill-solutions-vault-0.9.0.tgz` | `@chester-hill-solutions/vault` | 0.9.0 | `17c45e1e27990a3086299e040b48075296400cc2f8a97b444ed638419842e928` |
| `chester-hill-solutions-ratchet-strap-0.7.3.tgz` | `@chester-hill-solutions/ratchet-strap` | 0.7.3 | `99a67992b769ab70f43dc629f56fc9be04f6ace82c0917df79dc9e66da38815f` |
