# #807 Phase 1 release attestation evidence

- Date: 2026-12-18
- Issue: [#807](https://github.com/chester-hill-solutions/cf-opencode/issues/807) — Standalone operational assurance
- Slice: `PORT-8-RELEASE-ATTEST` (Phase 1 only)
- Base: `316815bd3638852751893c8580ef8aa520f90dca`, rebased onto `7d514cf922d4fb72ed7e205edc2799abb1cb0964`
- Branch/worktree: `delivery/807-release-attestation` (local commit only; no push or PR)
- Scope: standalone offline release documents, detached ES256 release attestation, strict verifier and bounded sign/verify CLI. No Cloudflare surface, deployment, credential change, production key or gate transition.

## Implemented

- `scripts/standalone-install/release-documents.ts`: strict `schemaVersion: 1` release document generation and validation.
  - `provenance.json`: release version, Linux target arch, 40-hex source revision with `cleanTree: true`, builder Bun version/executable SHA-256, SQLite version, glibc version, build recipe/commands (credential-rejected), matrix-pinned lockfile digests, manifest file reference and canonical payload digest (manifest entries excluding manifest/provenance), optional reproducibility (only validated/claim-scoped; builder records `not_run`).
  - `sbom.cdx.json`: strict CycloneDX 1.5 component inventory (generator, scope/limits/target properties, executable, Bun, SQLite, reviewed standalone package pins with package.json hashes and licenses) checked against `components.json` and the portability package matrix.
  - `RELEASE-NOTES.md`: strict human notes with target, data-version min/max, enabled/disabled capabilities and security-fix section.
- `scripts/standalone-install/attestation.ts`: detached `manifest.sig.json` strict `schemaVersion: 1`, `algorithm: "ES256"`, `keyId` = SHA-256 of DER SubjectPublicKeyInfo, `issuedAt`, `subjectDigest` = SHA-256 of raw manifest bytes, base64url signature. Reuses JOSE `CompactSign`/`compactVerify` and canonical base64url/header checks; protected header binds alg/typ/kid/iat/sub. Trust file strict `schemaVersion: 1` with key id/SPKI consistency, active/revoked status, validity windows, duplicate refusal and overlapping rotation. Sidecar/key file readers enforce regular single-link files, owner/mode rules (signing key file exact 0600; sidecars not group/world-writable) and bounds; signing key accepted only from stdin or protected 0600 file.
- `scripts/standalone-install/manifest.ts`: `verifyBundle`/release builder validate declared release documents when present; `verifyReleaseAttestation({bundleDir, manifest, signature, trust})` re-verifies bundle integrity, manifest bytes, detached signature/trust and required release documents, returning redacted digests/key id only. `generateManifest` stays `schemaVersion: 1` strict; payload files are declared through existing `BundleSpec.files` and release copy/verify pipeline.
- `scripts/standalone-install/build.ts`: clean-tree source assertion, lockfile collection, components package hashes, SBOM/notes/provenance generation, manifest self-verification; adds jose license notice/package pin to the reviewed bundle inventory.
- `scripts/standalone-install/attest.ts`: bounded offline CLI `sign BUNDLE SIG [--key-file KEY]` (stdin default; key file 0600; output outside bundle; 0600 sidecar) and `verify BUNDLE SIG TRUST`.
- `scripts/standalone-install/cli.ts`: `verify BUNDLE SIGNATURE TRUST` and five-argument `install ROOT BUNDLE SIGNATURE TRUST` verify before activation; legacy three-argument install remains integrity-only for existing fixtures.
- Docs: `docs/clean-host-acceptance.md` trusted inputs, staging, evidence list and CH-03 wording updated; `docs/runbook.md` build/verify/sign guidance and limits updated.

## Tests and local checks

- `tests/standalone-install-attestation.test.ts`: 7 passed, 146 assertions.
  - strict provenance/SBOM/notes generation and manifest parity; independent verifier using `node:crypto` ECDSA P-1363 and DER SPKI keyId check;
  - tampered manifest/payload documents, unsigned, unknown fields, wrong schema version/algorithm, wrong subject digest, mismatched manifest, wrong/unknown/duplicate/revoked/expired/not-yet-valid trust, overlapping rotation;
  - provenance/SBOM/notes/components drift refusal and unknown-field strictness;
  - signing CLI stdin/0600 key file, sidecar mode 0600, rejection of loose/symlink/env/argv/inside-bundle key handling, tampered-bundle sign refusal, marker scan for no private key material in outputs/sidecars/bundle documents/evidence;
  - signed documented bundle activates through existing release lifecycle.
- Focused suite (manifest, release, diagnostics, attestation, services, fixture, service, host, work-register): 52 passed, 1 skipped (systemd-analyze absent locally), 0 failed.
- `bunx tsc -p tsconfig.tests.json --noEmit`: clean (after `bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts`; no code changes).
- Scoped ESLint on changed TypeScript files: 0 warnings/errors.
- `bun run check:strict-types`: 189 existing diagnostics, no new debt (ran preflight probe builds per repo script requirements).
- `bun run check:lint-ratchet`: 1628 files, 868 existing identities, no new debt.
- `bun run check:dry`: passed (51/433 at 40 tokens; 30/270 at 50 tokens).
- `bun run check:telemetry`: passed (8 spans, 38 lifecycle names, no Sentry).
- `bun run check:file-size`: 4 existing files over 800 lines, no growth.
- `bun run check:config`: configs agree.
- `git diff --check`: clean.

## Honest limits / not run

- No production signing key, key-custody ceremony, published trust anchor, key rotation/revocation delivery process or real signed production release exists in this slice. Only ephemeral test/rehearsal keys in tests; real signed production release and key custody remain **Not run**.
- No Linux Bun 1.4.5 `build.ts` execution was possible on macOS; release document generation and signing are covered by local fixture tests, and hosted Ubuntu CI was not run from this worktree. Existing loopback/activation/TLS CI rehearsal remains unsigned-fixture coverage.
- Reproducibility is recorded as `not_run`; no two-build byte comparison evidence. SBOM package hashes cover `package.json` metadata, SQLite has no recorded hash, Bun third-party notices review pending. Source clean-tree assertion and builder toolchain values require real clean Linux builder run to populate.
- Trust anchor ownership/mode rules are enforced by the verifier/sidecar readers; no production trust file installation/root ownership ceremony or production public-key distribution channel is implemented.
- Legacy three-argument CLI install and existing test fixtures without documents remain integrity-only for backward compatibility; they are not production qualification paths. No gate, roadmap, TODO completion, deployment or security-maintenance automation claim.
