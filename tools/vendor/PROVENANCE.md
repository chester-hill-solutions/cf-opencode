# Vendored package provenance

These tarballs replace registry access until it returns: the GitHub Packages
registry for `@chester-hill-solutions` did not resolve in this environment, so
the packages were packed from the CHS monorepo and installed with `file:`-style
path dependencies. `overrides` in `package.json` point transitive pins at the
same tarballs. Re-check this file whenever a tarball is replaced, and prefer the
registry again once it resolves.

Source: `~/WebProjects/chester-hill-solutions` (GitHub
`chester-hill-solutions/chester-hill-solutions`), packed 2026-12-09 from commit
`84255c49d2a1465b4cc8161628035a5e75f0230a` (2026-12-07). The monorepo working
tree had uncommitted changes when packed, so the commit is the source lineage
and the SHA-256 below is the exact identity of what is vendored here.

| File | Package | Version | SHA-256 |
|---|---|---|---|
| `chester-hill-solutions-auth-0.16.0.tgz` | `@chester-hill-solutions/auth` | 0.16.0 | `ddf51b8e023aa8bab974d919aaf0be32f14422d18536b38ebdbb4dee458f8145` |
| `chester-hill-solutions-auth-d1-0.11.1.tgz` | `@chester-hill-solutions/auth-d1` | 0.11.1 | `f75751209413d816b7556f3ff47435d4eea56353cb19430d0ffc873327e793f0` |
| `chester-hill-solutions-app-origin-0.2.0.tgz` | `@chester-hill-solutions/app-origin` | 0.2.0 | `272d7e3c50c6d4630ce0f8095c2f3e422224eb77e2863e71c87a80f9d595bb2a` |
| `chester-hill-solutions-telemetry-0.1.0.tgz` | `@chester-hill-solutions/telemetry` | 0.1.0 | `8786c88bc53721a2002c529796e87ff180bdd561030751fabb1a83cdb06fcfaa` |

`app-origin` and `telemetry` are here because `auth` and `auth-d1` depend on
them; none of the four is on the public npm registry.
