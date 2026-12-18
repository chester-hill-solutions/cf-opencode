# #461 key-envelope and Vault/archive key-lineage options

**Design brief and bounded reference fixture · 2026-12-18 · design base `ef37695` · fixture slice base `316815bd` · branch `delivery/461-key-lineage-ref`**

## 1. Status and scope

This brief changes no runtime behavior, schema, default, test, roadmap gate or
qualification claim. It is a bounded design/options document for
[#461](https://github.com/chester-hill-solutions/cf-opencode/issues/461) only.
The recommended synthetic fixture/reference slice `PORT-3-KEY-LINEAGE-REFERENCE`
is now implemented under `bench/hybrid/storage/` and recorded in
[§9](#9-bounded-reference-fixture-slice-and-local-evidence); it adds no
production wiring, production schema/default/dispatch/Cloudflare change or
authority/custody claim.
The canonical plan remains [the roadmap](../roadmap.md#hybrid-execution), the
live task list remains [the register](../../TODO.md), and the current store
remains authoritative. [#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
is still the hard authority-transfer hold; production key delivery and restore
remain prerequisites of [#459](https://github.com/chester-hill-solutions/cf-opencode/issues/459),
[#460](https://github.com/chester-hill-solutions/cf-opencode/issues/460),
[#461](https://github.com/chester-hill-solutions/cf-opencode/issues/461) and
[#465](https://github.com/chester-hill-solutions/cf-opencode/issues/465) under
[the #455 custody ceremony](../custody-acceptance.md). Dispatch stays disabled
and no authority, production behavior, roadmap gate or qualification is changed
here.

## 2. Proven, simulated and missing surfaces

| Surface | Established locally or in checked-in evidence | Simulated, missing or unproven |
| --- | --- | --- |
| Vault 0.9.0 core and host wiring | Vendored [`@chester-hill-solutions/vault` 0.9.0](../../tools/vendor/chester-hill-solutions-vault-0.9.0.tgz) exposes `Vault`, `createKeyValueVaultStore`, `deriveWorkspaceKey`, `encrypt`/`decrypt`, `keyFingerprint`, and keyring `reencryptSecret`/`reencryptWorkspace`. [`src/vault.ts`](../../src/vault.ts) injects the host storage and `VAULT_MASTER_KEY`; [`tests/vault.test.ts`](../../tests/vault.test.ts) round-trips a secret through a fake key/value store and rejects a malformed master key. Records are tuple-keyed `["vault:", "<workspaceId>", "<key>"]` and ciphertext is `v2:<keyRef>:<base64>`. [`src/vault-records.ts`](../../src/vault-records.ts) rewrites the older `vault:<workspaceId>:<key>` wrapper and moves the same ciphertext without decrypting; [`tests/vault-records.test.ts`](../../tests/vault-records.test.ts) keeps a migrated credential readable and refuses stale unreadable records. | `Vault` has no revision/compare-and-swap argument, no purpose or key-name AAD, no key-envelope/lineage API and no revocation. [`docs/evidence/cloudflare-replacement-primitives-2026-11-15.md`](cloudflare-replacement-primitives-2026-11-15.md) records that KV updates/re-encryption lack compare-and-swap, ciphertext does not authenticate the secret's key name as AAD, and namespace selection is not tenant authorization. The host supplies identity today via DO naming and `workspaceID`; revision checks are absent from `accountVault`. |
| Host-supplied identity and legacy derivation scope | [`src/vault.ts`](../../src/vault.ts) maps an agent to `<tenant>:<agent>` (`agentVaultWorkspace`), derives a Settings DO vault workspace only from its own name (`settingsVaultWorkspace`), and defaults the legacy unscoped workspace to `workspaceID(env) = WORKSPACE_ID ?? "default"`. [`src/workspace-credential-vault.ts`](../../src/workspace-credential-vault.ts) uses `legacy/<workspaceID>` for pre-tenancy credentials. [`src/conversation.ts`](../../src/conversation.ts) passes `workspaceID(env)` to checkpoints; [`src/index.ts`](../../src/index.ts) stores the onboarding seed with `deriveWorkspaceKey(master, workspaceID(env))`. [`tests/tenancy-isolation.test.ts`](../../tests/tenancy-isolation.test.ts) and [`test/agent-settings.test.ts`](../../test/agent-settings.test.ts) show agent vault workspaces are distinct. [`docs/runbooks/tenancy-cutover.md`](../runbooks/tenancy-cutover.md) records that legacy vault secrets are re-encrypted into `default:default` because ciphertext is workspace-bound, while the legacy `global` DO and `account/state.tar.gz` remain untouched and readable in explicit legacy mode. | No authenticated migration manifest records original derivation scope, archive-to-key mapping or legacy key lineage for production. [`docs/design/r1-agent-boundary.md`](../design/r1-agent-boundary.md) still lists "derive the archive key from `VAULT_MASTER_KEY` + tenant id" as an open decision; the current archive path uses the legacy `workspaceID(env)` scope, not the tenant/agent id. Legacy Vault ciphertext is bound only by the stored workspace tuple and HKDF key; changing scope cannot be done by copying raw storage. |
| ABO1 archive framing and archive key selection | [`src/archive-crypto.ts`](../../src/archive-crypto.ts) writes magic `ABO1` plus a 32-bit chunk size, then frames of a 12-byte IV plus a 32-bit final flag/length plus ciphertext/tag; each frame authenticates its index and the final sentinel as AES-256-GCM AAD. [`tests/archive-crypto.test.ts`](../../tests/archive-crypto.test.ts) proves empty/small/multi-chunk and stream round-trips, rejects a different tenant key, truncation/tampering and missing final frame, and confirms plaintext is absent. [`src/conversation/archive-keys.ts`](../../src/conversation/archive-keys.ts) builds a ring from `VAULT_MASTER_KEY` and comma-separated `VAULT_MASTER_KEY_PREVIOUS`, derives keys with HKDF, and selects by `archiveKeyId` (first 8 bytes of SHA-256 over `archive-key\n<workspaceID>\n<master>`, 16 hex chars). [`test/archive-keyring.test.ts`](../../test/archive-keyring.test.ts) proves rotation selection and refusal to guess an unnamed archive when more than one master exists. [`src/archive-policy.ts`](../../src/archive-policy.ts) has an explicit `ALLOW_PLAINTEXT_ARCHIVES=1` opt-out for legacy surfaces when no master is set; [`tests/archive-policy.test.ts`](../../tests/archive-policy.test.ts) covers it. | The ABO1 header, every frame AAD and the ciphertext contain **no key ID, tenant/agent/scope, purpose, revision or lineage**. `keyId` is only optional object metadata written outside the ciphertext by `archiveMetadata` (`src/archive-metadata.ts`) in [`checkpoints.ts`](../../src/conversation/checkpoints.ts), [`source-checkpoint.ts`](../../src/conversation/source-checkpoint.ts), [`provider-repair.ts`](../../src/conversation/provider-repair.ts) and [`workspace-check-dispatcher.ts`](../../src/conversation/workspace-check-dispatcher.ts); it is not authenticated by ABO1, and restore selects a key from that metadata. [`docs/runbook.md`](../runbook.md) requires operators to retain `VAULT_MASTER_KEY_PREVIOUS` manually. There is no per-archive data key, key envelope, wrap/unwrap, lineage record/chaining or serialized re-encryption/rewrap workflow. |
| Credential catalog, broker validation and encoding | [`src/settings-credentials.ts`](../../src/settings-credentials.ts) routes `credentialUse` through `credentialUseResponse` with `@chester-hill-solutions/credential-catalog` and `credentialOperations`; `readNamedSecret` decides before touching the vault. [`tests/credential-broker.test.ts`](../../tests/credential-broker.test.ts) proves catalog-based header attachment, redaction, unknown/missing refusal, policy denial before reads and audit redaction. [`tests/vault-records.test.ts`](../../tests/vault-records.test.ts) proves migration preserves the existing `v2:` ciphertext and record fields. | No key-lineage adapter exists around these paths. Any future change must not alter catalog names, credential validation, `v2:` encoding or the broker's refusal/redaction behavior; no envelope logic is wired into credentials today. |
| Synthetic custody-floor key lineage and raw key file | [`bench/hybrid/storage/custody-floor.mjs`](../../bench/hybrid/storage/custody-floor.mjs), [`custody-floor-schema.mjs`](../../bench/hybrid/storage/custody-floor-schema.mjs), [`custody-floor-fixture.mjs`](../../bench/hybrid/storage/custody-floor-fixture.mjs), [`custody-floor-cli.mjs`](../../bench/hybrid/storage/custody-floor-cli.mjs), [`custody-floor.test.mjs`](../../bench/hybrid/storage/custody-floor.test.mjs) and [`custody-floor-cli.test.mjs`](../../bench/hybrid/storage/custody-floor-cli.test.mjs) implement a synthetic ES256-signed `aboiteau-custody-key-lineage` record (keyID `archive-key-synthetic-a`, scope fields, purpose `archive-encryption`, algorithm `ABO1-AES-256-GCM`, state `active/rotated/revoked`, `supersedes`, `revokedAt`, `issuedAt`, signature), and bind its digest directly in the archive manifest, payload key references and signed floor record. The existing tenant mapping carries only `keyID` (not the lineage digest) and authorization carries the archive/manifest/floor digests, so lineage binding is direct in the manifest/key references/floor and transitive through the signed floor/manifest digests for the tenant mapping and authorization. Verifier refuses wrong key material/ID, tampered/revoked lineage, wrong tenant/scope/namespace, tamper/truncation and missing/extra fields with zero writes. Tests scan output/head for raw key material and disprove network/Cloudflare surface. | Lineage signing uses synthetic private keys checked into the fixture; the archive key is a raw 32-byte constant `FIXTURE_ARCHIVE_KEY_BASE64 = Buffer.alloc(32, 0x5a).toString("base64")` imported directly as AES-GCM; `rawArchiveKeyBase64` is returned by the fixture. The CLI reads `--key-file` strictly as `{keyID, key}` raw 32-byte base64. There is no wrapping by a separately held recovery key, no per-archive random data key, no envelope schema or unwrap contract, no rotation chain enforcement beyond the record's own state/timestamp checks, no revoked-revision lookup across lineage revisions, and no recovery-key custody. Follows the explicit gaps in [`docs/custody-acceptance.md`](../custody-acceptance.md) ("#461 key envelope/lineage" is fixture-only with raw local key file; CUST-06, CUST-10, CUST-36) and [`docs/evidence/455-custody-options.md`](455-custody-options.md) (recovery keys and key lineage remain #461). |
| Existing ES256/JWS signing pattern | [`src/trace-bundle.ts`](../../src/trace-bundle.ts) uses `jose` `CompactSign`/`compactVerify` with `{ typ, alg: "ES256" }`, strict canonical payload/header checks, signed receipt digest and `checkedTrace` during sealing. The custody-floor fixture uses the same `jose` ES256 compact-JWS primitive over canonical JSON records with distinct trust anchors for floor signer, mapping signer, key authority and operator authorizer. | The trace pattern is proof/log payload-specific and not a key-management API. There is no production key-authority signer, trust-anchor distribution, recovery-key holder or envelope verifier; limited to synthetic fixtures and existing trace bundles. |

**Missing capabilities (the #461 gap):**

1. **Per-archive data key and recovery-key envelope.** No API generates a random
   per-archive AES-256 data key, wraps it with a separately held recovery key/KEK,
   emits only a wrapped envelope, or unwraps it on the independent custodian/verifier
   side. The custody-floor fixture still delivers the raw key.
2. **Authenticated key reference and lineage chain.** No production record binds
   tenant, agent/workspace, ledger scope, archive namespace, key ID, purpose,
   algorithm, revision, rotation/revocation state, original derivation scope and
   archive/manifest/cut digest. The ABO1 header has no key ID; external object
   metadata is unauthenticated. Legacy ABO1 and legacy Vault ciphertext have no
   signed migration mapping recording their original scope/key.
3. **Revoked revision and rotation refusal.** `selectArchiveKey` only selects an
   active or previous master by fingerprint; it has no revoked state, revision
   monotonicity or lineage chain. `Vault` re-encryption has no serialized
   revision/CAS contract. Wrong-agent/workspace refusal for legacy Vault ciphertext is
   derived-key behavior in tests, not an authenticated lineage/revocation check.
4. **Crash/restart-safe re-encryption and rewrap.** No workflow writes a new
   encrypted archive/envelope while preserving the old backup/key reference until
   verification, resumes after interruption, and retires a legacy key only after all
   retained archives are migrated and verified.
5. **Recovery-key custody and delivery.** No designated custodian/key-authority role,
   separate recovery-key channel, or mechanism prevents raw keys from appearing in
   manifests, traces, logs, exports, execution mounts, argv, environment or database
   paths.
6. **Upstream Vault contract.** The vendored 0.9.0 package does not expose the
   transaction-scoped ciphertext adapter, revision check, AAD purpose/key-name binding
   or lineage/revocation contract #461 requires. Per issue #461, any upstream API
   proposal requires a failing contract test first.

## 3. Threat model, roles and terms

**Assumed environment for the synthetic slice:** cooperating local processes and
fixture storage with synthetic operator/custodian roots. This is a software
contract only. It does not prove real separation of people, hosts, credentials,
channels or hardware, and it does not satisfy [#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
or the real #455 ceremony in [`docs/custody-acceptance.md`](../custody-acceptance.md).

**Threats:**

- **Agents, workspaces or callers reading the wrong scope:** a compromised agent or
  workspace reads another tenant/agent's credential ciphertext or archive; a
  misrouted restore presents a legacy scoped ciphertext under the wrong agent; a
  copied ciphertext or archive is replayed under another tenant/workspace/ledger scope.
- **Stolen archive or manifest without the recovery key:** an attacker with archive,
  envelope, manifest and public keys cannot unwrap the per-archive data key.
- **Key substitution or swapped envelope:** an attacker replaces the envelope, key ID,
  lineage record, archive or manifest with a self-consistent but wrong pair, or
  supplies an old revision/lineage with a new archive.
- **Revoked or rotated key resurrected:** a revoked revision/key still decrypts or
  activates because the code falls back to the active master or ignores lineage state;
  a rotation strands an old archive or retires a key still named by a retained backup.
- **Malicious or mistaken single operator A:** A retains a raw per-archive key,
  substitutes a plaintext/legacy archive, or delivers the recovery key/floor signing
  key across the archive channel.
- **Leakage through operational surfaces:** raw keys, recovery key, legacy master
  secret, signing private keys, credentials or database paths appear in manifests,
  traces, logs, exports, argv, environment, execution mounts or temp artifacts.
- **Crash during re-encryption/rewrap/rotation:** interruption leaves a partially
  written archive, lost old backup, half-rotated lineage or a retired key that only
  the old archive needed.
- **Plaintext fallback:** a missing, revoked, malformed or mismatched key makes the
  code fall back to plaintext, skips encryption, or accepts legacy
  `ALLOW_PLAINTEXT_ARCHIVES` behavior for a protected archive.

**Cannot defend against:** simultaneous compromise of the runtime, custodian B's
recovery key, the key authority and all archive copies; loss of the only recovery key;
malicious cryptographic implementations or OS/hardware lying; physical device loss,
backup freshness, #456 store rollback/durability failure, or real independent custody
without designated people/hosts/channels.

### Roles and terms

| Term / role | Meaning and duty |
| --- | --- |
| **Per-archive data key** | Fresh random 32-byte AES-256-GCM key that seals one ABO1 archive. Used transiently in memory by the exporter (or generated inside the key authority); never stored, logged, delivered or persisted raw. |
| **Recovery key / key-encryption key (KEK)** | Separately held key-encryption credential owned by the customer or independent custodian B, never by runtime, archive, agent or operator A. Wraps/unwraps the per-archive data key inside the key envelope. |
| **Key authority signing key** | ES256 signing key in the key-authority domain (distinct from floor signer, mapping signer and restore authorizer anchors) that signs key-lineage, envelope and mapping records. Runtime/archive hold only public verification anchors or the contract. |
| **Legacy tenant/agent-derived key scope** | Existing derivation scope used before per-archive envelopes: `deriveWorkspaceKey(master, workspaceId)` with HKDF-SHA256 salt `chester-hill-solutions/vault` and info `workspace:<workspaceId>`; for archives, `workspaceID(env)` (default `default` or `WORKSPACE_ID`) plus `archiveKeyId`. The original scope and key fingerprint must be recorded in an authenticated migration mapping; it is not proof of current tenant identity by itself. |
| **Key registration, revision and state** | A key lineage record names keyID, tenant/agent/workspace/ledger scope, purpose `archive-encryption`, algorithm, revision/generation and state `active/rotated/revoked`, with `supersedes`/revocation ordering. Revocation is terminal for reading/activation; rotation creates a new revision while retaining old archives' authenticated references. |
| **Operator A (runtime/primary)** | Per #455: holds runtime/primary host, exports the frozen cut, may use the fresh data key transiently in memory or delegate encryption to the key authority; must not retain/log the data key, hold the recovery key or floor signing key, or put key material in evidence. |
| **Operator B (independent custodian/verifier)** | Per #455: distinct person, credentials, admin domain and independent host/offline device; holds recovery key and verifier-owned floor head; receives the key envelope on channel 2 separate from archive channel 1 and verifies/restores offline with Cloudflare denied. |
| **Key authority** | Generates/wraps the per-archive data key under the separately held recovery key, signs lineage/envelope records, and delivers the key envelope to B on channel 2; never shares A's admin domain or places raw keys in manifests, floors, receipts or logs. |
| **Channels** | **Channel 1:** encrypted archive, manifest and non-secret typed export records. **Channel 2:** key envelope/lineage (and, in the real ceremony, the recovery-key holder's unwrap path) genuinely separate from channel 1. **Channel 3:** signed floor/freeze/mapping/lineage/authorization records. Raw keys, credentials, signing private keys and database paths never appear in any channel, execution mount, trace, log or export. |
| **No plaintext fallback** | Missing/wrong/revoked/malformed key, unsupported version/algorithm or incompatible mapping must refuse; no path may write or decrypt plaintext instead. The legacy `ALLOW_PLAINTEXT_ARCHIVES` opt-out is outside the #461 protected path and must not be used as a fallback. |

**Separation of duties** follows the #455 second-operator model in
[`docs/evidence/455-custody-options.md`](455-custody-options.md) and
[`docs/custody-acceptance.md`](../custody-acceptance.md): the key authority, recovery
key holder and floor verifier are distinct roles/anchors; B's recovery key never
reaches A or the archive path; A's data-key use is transient and non-persistent.
Threshold/split-key custody (Option C in #455) is explicitly out of scope for the
first #461 slice.

## 4. Requirements and invariants

- **K1 — Scope, purpose and identity binding.** Every key-envelope, lineage and
  mapping record binds tenant, agent/workspace, ledger scope, archive namespace,
  key ID, purpose `archive-encryption`, algorithm/format version, revision,
  lineage/supersedes digest and (for legacy) original derivation scope, plus the
  archive digest. Records are canonical JSON signed with ES256/JWS (reuse the
  `jose` pattern in `trace-bundle.ts` and the canonical-record pattern in
  `custody-floor`). No custom cryptographic primitive.
- **K2 — Authenticated key references, never guessing.** Because ABO1 has no key ID
  in its header, key selection must come from an authenticated key reference/lineage
  and legacy mapping (bound to archive digest and original scope). A missing,
  ambiguous, unsigned or mismatched reference refuses; it must not fall back to the
  single configured master or active key.
- **K3 — Envelope-only key delivery.** The archive holds only ciphertext plus public
  metadata; the key envelope holds the per-archive data key wrapped by the recovery
  key using standard WebCrypto (AES-KW or AES-GCM wrap, chosen below) and signed
  metadata. Raw data key, recovery key and legacy master never appear in the
  archive, manifest, envelope metadata, logs, traces, argv, environment, execution
  mounts, database paths or exports.
- **K4 — Revocation, rotation and inactive-for-new-writes refusal.** A revoked
  revision/key refuses decryption, destination creation, activation and new
  writes before any effect even when ciphertext and key material are otherwise
  valid. A key or lineage revision that is inactive for new writes (for example a
  `rotated` old key or any state other than the active lineage tip) refuses new
  encryption, writes and activation. A `rotated` old key remains usable only for
  reads/restores whose authenticated legacy/current reference names it and its
  exact signed lineage record; new archives use the new active revision.
  Rotation/revocation is serialized per scope/archive and cannot silently fall
  back.
- **K5 — Fail-closed recovery and no plaintext fallback.** Wrong agent/tenant/scope,
  wrong key/recovery key, missing key, malformed/unsupported envelope, tampered
  signature/digest, deleted/omitted lineage or incompatible mapping refuses before
  destination writes, head append, activation, credential delivery or plaintext
  output; the destination and existing backups/head stay unchanged.
- **K6 — Incompatible mapping stops before activation.** A key-reference/lineage/
  envelope that disagrees on scope, key ID, revision, algorithm or archive/manifest/
  cut digest refuses before staging creates objects, publishes a head, injects
  credentials or activates a restored host. Existing credential-catalog names,
  validation and `v2:` encoding are preserved unchanged.
- **K7 — Concurrent use, rotation and restart safety.** Reads during rotation are
  serialized against the key-lineage revision; a stale writer/rotator is refused at
  commit (reuse the checked-ledger/compare-and-swap pattern or an explicit fixture
  CAS; a check before an await is not a fence). A crash or restart during archive
  re-encryption/rewrap leaves the old archive and backup decryptable by their
  original authenticated reference/key until the new archive is completely written,
  verified and committed; retry resumes once without duplicate artifacts, and the
  old key is retired only after every retained archive is verified migrated.
- **K8 — Legacy scoped ciphertext readability.** Legacy Vault ciphertext remains
  readable only under its intended tenant/agent/workspace via the original
  workspace/key derivation and record wrapper; wrong agent/workspace, revoked
  revision or missing key refuses without modifying the record. Legacy ABO1
  archives remain readable under their recorded original derivation scope and key
  reference; re-encryption under a new per-archive key is explicit, verified and
  retains the original scope reference until retirement.
- **K9 — No leakage of secrets or database paths.** Envelope/manifest/lineage/
  mapping/floor/head/logs/traces/exports/execution env/argv contain no raw keys,
  recovery key, legacy master, signing private keys, credentials or database paths.
  Synthetic scans use unique marker secrets; delivery uses file paths/channels or
  isolated process boundaries, never secret values in argv/environment.
- **K10 — Bounded scope and authority.** The reference slice is synthetic,
  fixture-only and not production-wired. It does not change the roadmap gate,
  create authority, qualify custody, prove #456 durability or replace the current
  authoritative store. Any upstream Vault API change requires a committed failing
  contract test first.

## 5. Options and recommendation

| Rank | Option | Mechanism and assessment | Effort / risk |
| --- | --- | --- | --- |
| **1 (recommended)** | **A. Signed key-lineage/reference records + wrapped per-archive data-key envelope with standard WebCrypto and ES256/JWS metadata** | Keep ABO1 as the payload primitive. Add versioned canonical-JSON records: `ArchiveKeyEnvelopeV1` (wrapped random per-archive data key, keyID, revision, scope/purpose, archive digest, lineage digest, wrap algorithm, signature) and `ArchiveKeyLineageV1`/`LegacyArchiveKeyMappingV1` (scope, original derivation scope, state active/rotated/revoked, supersedes, issuedAt, signature). Recovery key held only by B/customer wraps/unwraps the data key (AES-KW or AES-GCM with AAD bound to canonical signed metadata); ES256 signatures reuse `jose` as in `trace-bundle.ts`/`custody-floor`. Legacy ABO1 and legacy Vault ciphertext are read through authenticated mapping + original scope; new archives get fresh data keys. Matches #455 terms, preserves catalog/encoding and gives a testable fixture contract. | **Medium / medium.** One focused fixture slice; operational key ceremony and algorithm choice remain. No production wiring. |
| **2 (defer)** | **C. Upstream Vault API change** | Extend `@chester-hill-solutions/vault` with a transaction-scoped ciphertext adapter, revision/CAS, purpose/key-name AAD, envelope/lineage and serialized rotation API. Necessary candidate for production Vault storage because 0.9.0 lacks CAS/purpose AAD/lineage, but the issue requires a **failing contract test first**; defer until the fixture contract identifies the exact missing seam and an upstream change is agreed. | **Medium–large / medium.** Package release/versioning and worker migration risk; not in the first slice. |
| **3 (insufficient alone)** | **B. Keep raw key file and add a key ID header/sidecar outside ABO1** | Low effort: add `{keyID, originalScope}` beside the raw 32-byte key file or in object metadata/a prefixed header. Fails #461 because the raw key remains delivered/held, there is no wrapped envelope or separate recovery-key custody, external header/metadata is not authenticated by ABO1, revoked revision/key substitution is not enforced, and anyone with A/key file holds the key. Useful only as a temporary fixture compatibility mode, not a solution. | **Low / high residual risk.** Cannot satisfy acceptance bullets 1–3 or #455 custody terms. |
| **4 (premature)** | **D. Threshold / split-key custodian (2-of-3 shares)** | Strongest tolerance for single-device/operator compromise; requires key ceremony, share custody, lockout/recovery, rotation and audit. Premature before #461 envelope/lineage and a real custodian requirement; explicitly referred to #455 Option C. Do not invent threshold crypto in the first slice. | **High / high.** Defer. |

**Recommendation:** select **Option A** and implement only the bounded fixture
slice **`PORT-3-KEY-LINEAGE-REFERENCE`** first (no production wiring). Keep Option C
behind a red upstream contract test and owner decision; treat Option B only as an
explicit legacy fixture mode; defer Option D to #455 Option C. Do not invent custom
cryptography, KMS services, Cloudflare bindings or threshold/split-key schemes in
the first slice.

## 6. Proposed bounded reference fixture slice (no production wiring)

**Proposed ID: `PORT-3-KEY-LINEAGE-REFERENCE`** — synthetic fixture/reference modules
under `bench/hybrid/storage/`, with optional adapters into the existing
`custody-floor` and `archive-crypto` fixtures. No production wiring, no change to
`src/`, no new runtime dependency (reuse `jose` already used by `trace-bundle.ts`
and `custody-floor`), no roadmap gate or schema/default/dispatch change.

- **Reference records/module:** `key-envelope.mjs` (with strict schema/declarations
  and fixture builder) defining canonical signed `ArchiveKeyEnvelopeV1`,
  `LegacyKeyMappingV1` and a lineage history reusing the existing
  `CustodyKeyLineageV1` record shape/format/ES256 header from
  `custody-floor`, wrap/unwrap using WebCrypto, serialized revision
  create/rotate/revoke via optimistic CAS, envelope-bound archive encrypt/decrypt
  and legacy-scope read. Reuse `encryptBytes`/`decryptBytes` from
  `src/archive-crypto.ts` and the existing ES256 signing/canonical JSON pattern
  from `custody-floor`/`trace-bundle.ts`.
  **Chosen wrap format:** AES-256-GCM key wrap (`wrapKey`/`unwrapKey`, 256-bit
  recovery KEK, fresh 96-bit IV, 48-byte wrapped 32-byte data key) with AAD equal
  to canonical JSON of the signed envelope metadata excluding `signature` and
  `wrap`. The envelope signature covers all metadata and wrap fields, so wrong
  metadata/recovery key, tampered wrap IV/ciphertext or metadata tampering fails
  before ABO1 decryption.
  **Lineage reuse/extension:** lineage records keep the existing
  `aboiteau-custody-key-lineage` format, `aboiteau-custody-key-lineage-v1` header
  and fields. A key ID has ordered signed state records (`active` ->
  `rotated`/`revoked`, no resurrection after `revoked`); `supersedes` links the
  rotation chain, the effective state is the latest record for the key ID, and a
  rotated predecessor needs a signed successor. Envelopes bind the exact signed
  lineage record digest plus the chain revision; new writes require the active
  tip's latest digest, while reads allow an active or rotated key only through
  that authenticated digest. The fixture schema's shared purpose/algorithm table
  gains `vault-credential-encryption`/`VAULT-AES-256-GCM` for legacy Vault key
  lineage alongside the existing archive pair; no second lineage record format
  is introduced.
  **New key-mapping records are not the existing tenant mapping:** the new signed
  `LegacyKeyMappingV1` binds legacy archive/Vault target digests, original
  derivation workspace/key reference and a lineage digest; it is signed by the
  key-authority anchor. It is distinct from the existing custody-floor
  `CustodyTenantMappingV1` (restore principal/agent/account/archive namespace
  mapping signed by `mappingSignerSPKI`) and does not replace, alter or merge
  that tenant mapping, the floor/authorization records or the four distinct
  fixture anchor roles. The existing custody-floor verifier and trust anchors
  stay unchanged.
- **Fixture keys (synthetic only):** a fresh random per-archive data key generated
  at runtime (never a checked-in raw archive key); a fixture-only recovery key held
  in a separate B-side root; distinct ES256 key-authority trust anchor alongside
  existing floor/mapping/authorizer anchors; synthetic legacy masters for old
  scopes. Existing `custody-floor` raw-key mode remains clearly labelled as a
  negative/legacy fixture, not the target model.
- **Fixture operations:** (1) create new archive with fresh data key + wrapped
  envelope; (2) import/read legacy scoped Vault ciphertext and legacy ABO1 archive
  through signed mapping/original scope; (3) rotate/rewrap with crash markers before
  publication, after new output write and before old-key retirement; (4) revoke a
  revision/key and prove refusal; (5) incompatible mapping/key reference stops
  before destination creation/activation; (6) marker-secret scan helper across
  logs, manifests, execution env/argv/artifacts. All reports stay labelled
  `synthetic: true`; no independent custody claim.

### Acceptance test matrix T1–T12

| Test | Scenario / negative control | Expected result | Maps to |
| --- | --- | --- | --- |
| **T1** | Legacy scoped Vault ciphertext and legacy ABO1 archive read under intended tenant/agent and recorded original derivation scope, using authenticated legacy mapping/key reference. | Exact plaintext round-trip under intended scope; Vault record wrapper/ciphertext unchanged; catalog credential names/validation/broker redaction still pass. | Acceptance bullet 1; Change: preserve catalog validation/encoding; legacy scoped ciphertext. |
| **T2** | Wrong agent/tenant/workspace/ledger scope, wrong derived key, missing key and wrong key material for T1 and new envelopes. | Typed refusal before decrypt/output/activation; zero writes; no secret in error/log/report. | Acceptance bullet 1 (wrong agent, missing key). |
| **T3** | Revoked revision/lineage (`state: revoked`, `revokedAt`), stale/inactive revision, mismatched keyID/lineage digest, missing or malformed envelope/recovery key; rotated old key with authenticated old reference. | Revoked/missing/mismatched refuses with zero writes; old rotated archive remains readable only via its authenticated old reference; no fallback to active key. | Acceptance bullet 1 (revoked revision, missing key), bullet 2; K4. |
| **T4** | Concurrent readers and two writers/rotators on one key lineage/archive: race at revision commit; reader during rotation; stale writer resumes after new revision. | One revision commits; stale writer refused at CAS/commit with zero lost update; reads observe complete old or new state, never torn/half envelope. | Acceptance bullet 1 (concurrent use and rotation); K7. |
| **T5** | Restore an old encrypted archive (legacy scope/key ref) and a new encrypted archive (fresh per-archive data key + wrapped envelope) with authenticated key references and original scope. | Both restore exact payloads; wrong scope/key/reference/digest refuses; envelope binds archive descriptor digest/byte length, scope, revision and lineage digest (custody manifest/cut digests remain bound by custody-floor floor/manifest records and are not duplicated inside this bounded envelope). | Acceptance bullet 2 (old/new restore, authenticated refs, original scope). |
| **T6** | Incompatible mapping: key reference/envelope/lineage vs expected tenant/agent/workspace/ledger scope, key ID/revision, algorithm, archive digest or original derivation scope mismatch; incompatible baseline vault record. | Refuses before activation: 0 destination creates/puts/head/credential-injection/runtime-mount changes; existing backup/head byte-identical. | Acceptance bullet 2 (incompatible mapping stops before activation); K5–K6. |
| **T7** | Separate recovery-key custody: archive + envelope delivered without raw data key; recovery key only in isolated B-side root/process; A-side export and envelope contain only wrapped key; wrong/missing recovery key. | B-side unwrap succeeds only with correct recovery key over separate synthetic path; A/runtime fixture never receives/retains recovery key or raw data key; unwrap failure refuses. | Acceptance bullet 3 (separate recovery-key custody); #455 terms. |
| **T8** | No plaintext fallback: missing/wrong/revoked key, malformed/unsupported envelope version/algorithm, removed lineage, legacy record with no mapping; compare with legacy `ALLOW_PLAINTEXT_ARCHIVES` control. | Protected path refuses without writing/streaming plaintext; no silent skip/empty archive; destination/head unchanged. | Acceptance bullet 3 (no plaintext fallback); K5. |
| **T9** | Restart during re-encryption/rewrap/rotation at three windows: after new ciphertext write before publication, after publication before old-key retirement, before/after lineage commit. | Old archive + old key reference/backup remains decryptable; new archive either complete and verifiable or absent; retry resumes once; old key never retired while a retained archive names it. | Acceptance bullet 3 (restart during re-encryption with backups usable); K7. |
| **T10** | Credential-catalog validation/encoding regression: provider credential names through migrated legacy Vault record/wrapper, broker header attach/redaction/policy refusal/audit redaction. | Catalog names, `v2:` encoding, validation and redaction behavior unchanged; no plaintext stored in record or envelope. | Change: preserve credential-catalog validation and encoding; Verification named tests. |
| **T11** | Marker-secret scan across synthetic logs, lineage/envelope/archive stores/head/journal, legacy mappings/records, reports/safe summaries, error objects/stacks, child-process stdout/stderr, argv and empty environment, plus archive plaintext checks, with unique markers for the data key (raw/base64/hex), recovery key (raw/base64/hex), legacy masters, signing private keys/PEM chunks, credential, payload plaintext and a database-path marker. Allowed exceptions only: transient in-memory plaintext/data key, the separate B-side recovery-key file itself, and the outbound provider request header; scan helper and safe-summary serializer are negative-controlled with a deliberate leak/forbidden field. | Zero marker occurrences in forbidden outputs/env/argv/manifests/artifacts/summaries/errors; CLI/fixture receives file paths/channels only, never raw secret values in argv/environment; safe-summary helper refuses secret-shaped fields and marker values. | Verification: scan synthetic logs, manifests and execution environments for marker secrets; K9. |
| **T12** | Upstream Vault 0.9.0 contract probe (red gap sentinel): snapshot package `./core` exports and behavior for revision/CAS, purpose/key-name AAD and lineage/revocation read/write. | The committed probe passes only while the documented 0.9.0 gaps are present (missing exports, stale extra revision argument accepted, ciphertext readable under a renamed key, old revision still readable); any export/behavior change turns the probe red/failing so owners must decide an upstream contract first. No upstream package or production change is made in this slice. | Issue Change: "Require a failing contract test before proposing any upstream API change"; Option C gate. |

**Where it plugs into existing fixtures:** the reference builder can be invoked by
a new `key-envelope.test.mjs` alongside existing `custody-floor.test.mjs` and
`custody-floor-cli.test.mjs`; `custody-floor-fixture.mjs` and `custody-floor-cli.mjs`
gain an optional envelope/recovery-key mode while preserving the existing raw-key
fixture as an explicit negative/legacy path; `tests/archive-crypto.test.ts`-style
vectors reuse `encryptBytes`/`decryptBytes` from `src/archive-crypto.ts` without
changing that module; legacy Vault record/wrapper cases reuse the shapes in
`tests/vault.test.ts` and `tests/vault-records.test.ts` and catalog/broker cases
mirror `tests/credential-broker.test.ts`. Production Bun tests
(`tests/vault.test.ts`, `tests/vault-records.test.ts`,
`tests/archive-crypto.test.ts`, `tests/credential-broker.test.ts`) are extended
only if/when a production contract is approved; this slice changes no runtime code.
No custom crypto, threshold crypto, KMS service, Cloudflare/DO/D1/R2 surface or real
custodian infrastructure is invented in the first slice.

## 7. Open decisions and questions for user/owners

1. **Key-envelope algorithm and format.** Choose between AES-KW (RFC 3394,
   deterministic, no nonce/AAD, metadata integrity via signed canonical envelope) and
   AES-GCM wrap (explicit nonce and AAD binding canonical signed metadata/archive
   digest). Confirm record encoding/signature shape: canonical JSON + ES256 compact
   JWS (like `custody-floor`) or detached/compact JWS consistent with
   `trace-bundle.ts`; confirm versioned schema field names and `AES-KW`/`AES-GCM`
   algorithm identifiers. No custom crypto.
2. **Legacy derivation and migration policy.** Confirm whether legacy Vault/archive
   keys remain derived from `VAULT_MASTER_KEY` + `workspaceID(env)` (`default` or
   `WORKSPACE_ID`) and how that original scope is recorded for default-agent
   migration (`default` vs `default:default`); choose dual-read vs verified
   re-encrypt timing, retention window, retirement criteria and whether any legacy
   `ALLOW_PLAINTEXT_ARCHIVES` archive is migrated or left blocked.
3. **Rotation/revocation ownership and revision model.** Decide whether a lineage
   revision is per tenant/agent/workspace/key ID, who signs lineage/envelopes,
   who can revoke, how revocation propagates to retained archives, and whether
   rotation/rewrap is performed by A's exporter (transient data key) or the key
   authority. Relate this to Vault `activeKeyId`/`VAULT_MASTER_KEY_PREVIOUS`
   and #459/#460/#465 ownership.
4. **Real custodian and key-delivery mechanism.** Once #456/#459/#460/#461/#465
   gates allow, designate operator A/B, key authority, offline device/host and
   channel 2 (separate medium/account/courier); decide recovery-key storage
   (hardware token, offline media or approved customer-controlled store), unwrap
   boundary (B's verifier vs key authority) and how synthetic fixture keys are
   made unmistakably distinct from real custody. No dedicated KMS/cloud anchor is
   assumed.
5. **Upstream Vault API ownership.** After T12 records the red contract, decide
   whether to file/design an upstream `@chester-hill-solutions/vault` change and
   who owns package release/migration; no upstream change is proposed now.

**Explicit non-goals/limits:** no production runtime/schema/default/dispatch/CI or
roadmap gate change; no real key authority, custodian/operator, host, recovery-key
ceremony or offline media execution; no threshold/split-key scheme; no custom
cryptography, new crypto library or KMS service; no Cloudflare/DO/D1/R2 binding;
no physical-loss, host-crash, arm64 or #456 durability proof; no #455 qualification
or deployment; no automatic production rotation/revocation CLI; no claim that a
green synthetic fixture establishes independent custody.

**Next action once a real host/custodian is designated:** Security + Storage and
standing EM review this brief and decide items 1–3; implement the bounded
`PORT-3-KEY-LINEAGE-REFERENCE` fixture slice and T1–T12 first (including the red
upstream contract probe); then designate A/B, key authority and channel 2 per #455
custody acceptance, run CUST-06/CUST-10/CUST-36 plus #461 acceptance on the real
host, and update the roadmap only with separate approved gate evidence. Keep
[#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456) hold and
current store authoritative until then.

## 8. Local checks and limits in this design slice

Docs/register-only change: no runtime, test, schema, CI or roadmap code changed.
Checks actually run on this branch (macOS, Bun 1.4.4, base `ef37695`):

- Local markdown relative-link/anchor scan of the touched brief and `TODO.md`:
  passed, 392 relative links checked, 0 failures.
- `bun test tests/work-register.test.ts`: 5 passed, 0 failed, 1933 expect()
  calls.
- `bun run check:dry`: initially failed because this fresh worktree lacked
  `node_modules/jscpd`; after `bun install --frozen-lockfile` (untracked
  dependencies only, no tracked change) it passed with 40/clones 51,
  40/duplicatedLines 433, 50/clones 30, 50/duplicatedLines 270.
- `bun run check:config`: passed (`wrangler.jsonc ↔ wrangler.test.jsonc` agree).
- `git diff --check`: passed (no whitespace errors).

Limits: documentation only. No production wiring, runtime/test/schema/CI
behavior, key wrapping/envelope, revocation/rotation, recovery-key delivery or
custody ceremony was implemented or executed. No real host, custodian, operator,
hardware token, offline media, denied-Cloudflare verifier, #456 durability proof
or #455 custody qualification was run. No roadmap gate changed.


## 9. Bounded reference fixture slice and local evidence

**Branch `delivery/461-key-lineage-ref` · base `316815bd3638852751893c8580ef8aa520f90dca` · 2026-12-18 · synthetic fixture/reference only**

### 9.1 Implemented files and reuse

The bounded `PORT-3-KEY-LINEAGE-REFERENCE` slice is implemented only under
`bench/hybrid/storage/`. No production file, vendored Vault package,
production schema, default, dispatch flag, Cloudflare binding or roadmap gate
was changed, and no new npm or runtime dependency was added.

| File | Role |
| --- | --- |
| [`key-envelope-schema.mjs`](../../bench/hybrid/storage/key-envelope-schema.mjs) | Strict exact-field validators, canonical base64/digests and formats for `ArchiveKeyEnvelopeV1`, `LegacyKeyMappingV1`, lineage log, archive record/store and rewrap journal (journal binds archive target, staged record, lineage digest/revision and plaintext digest). Reuses custody-floor `exact`/`literal`/`refuse`/hash/id/digest helpers. |
| [`key-envelope.mjs`](../../bench/hybrid/storage/key-envelope.mjs) | Purpose-scoped ES256/JWS lineage chain verification, key-authority signer/seal API, AES-256-GCM WebCrypto wrap/unwrap, envelope verification, ABO1 `encryptBytes`/`decryptBytes` restore and zero-write destination apply. Re-exports schema/canonical helpers. |
| [`key-envelope-store.mjs`](../../bench/hybrid/storage/key-envelope-store.mjs) | Private file-backed signed lineage log with optimistic CAS, owner/PID stale-lock recovery and atomic lock publication (fsynced temp + `linkSync` EEXIST; live/reused PID times out fail-closed); archive active/head/backup/verified store; atomic fsync+rename writes; private files read through `O_NOFOLLOW` fd/`fstatSync` with per-operation private-root checks. Whole rewrap workflow (journal read/check/write, archive commit, verified mark, journal clear) runs under archive-then-lineage locks; write-mode active-tip re-verification and staged-envelope decryption occur before the publication commit (and before fresh journal staging), while post-publication completion uses read-mode verification allowing an authenticated rotated key and refusing revoked keys; stale or rotated unpublished staged journals reconcile without wedging; crash windows `before-lineage-commit`, `after-lineage-commit`, `before-stage-write`, `after-stage-write`, `before-publish`, `after-publish`; `putActive` requires a lineage fence and holds archive-then-lineage locks across verification and commit (explicit `seedActiveRecordForTest` bypass for fixture setup only); `resumeArchiveRewrap` and `retireKeyLineage` fences. |
| [`key-envelope-store-io.mjs`](../../bench/hybrid/storage/key-envelope-store-io.mjs) | Internal fixture I/O/lock helper: private-root checks, `O_NOFOLLOW` fd/`fstatSync` JSON reads, atomic fsync+rename writes, and owner/PID lock publication via fsynced temp + `linkSync` with stale/recovery-guard handling. |
| [`key-envelope-recovery.mjs`](../../bench/hybrid/storage/key-envelope-recovery.mjs) | Synthetic B-side recovery-key file (strict JSON, private mode 0600, private parent, `O_NOFOLLOW` fd/`fstatSync` read) and custody object exposing wrap/unwrap capabilities over closure-held key bytes; safe summary has only a fingerprint. A-side key authority receives only `createRecoveryWrapPort` (wrap-only). |
| [`key-envelope-legacy.mjs`](../../bench/hybrid/storage/key-envelope-legacy.mjs) | Signed legacy key mapping verification and legacy reads: ABO1 restore through production `archiveKeyRing`/`selectArchiveKey`/`decryptBytes`; Vault secret read through production `Vault`/`createKeyValueVaultStore`/`keyFingerprint`/`parseCiphertext` and `v2:` checks. The verified ciphertext snapshot is decrypted through a one-entry read-only storage view, so no second original-storage read can substitute another secret. |
| [`key-envelope-scan.mjs`](../../bench/hybrid/storage/key-envelope-scan.mjs) | Marker scanner for logs/manifests/surfaces/env/argv/error objects and `serializeSafeSummary` (refuses secret-shaped fields and marker values). Reports only surface/marker names, never marker values. |
| [`vault-contract-probe.mjs`](../../bench/hybrid/storage/vault-contract-probe.mjs) | T12 red sentinel: reads installed package name/version from `@chester-hill-solutions/vault/package.json`, snapshots `./core` exports, probes revision/CAS, key-name/purpose AAD and revocation absence. `assertVaultContractGap` requires exact observed-export, missing-export and check-name sets; any upstream API/behavior change makes it throw/fail. |
| [`key-envelope-fixture.mjs`](../../bench/hybrid/storage/key-envelope-fixture.mjs), [`key-envelope-test-helpers.mjs`](../../bench/hybrid/storage/key-envelope-test-helpers.mjs), [`key-envelope-cli.mjs`](../../bench/hybrid/storage/key-envelope-cli.mjs) | Synthetic fixture builders/IDs/times reusing custody-floor signing keys/anchors/IDs; private temp-root helpers; offline B-side CLI that accepts archive/envelope/lineage/trust-anchor/recovery-key file paths only and prints a marker-free safe summary. |
| [`key-envelope.d.mts`](../../bench/hybrid/storage/key-envelope.d.mts), [`key-envelope-store.d.mts`](../../bench/hybrid/storage/key-envelope-store.d.mts), [`key-envelope-recovery.d.mts`](../../bench/hybrid/storage/key-envelope-recovery.d.mts), [`key-envelope-legacy.d.mts`](../../bench/hybrid/storage/key-envelope-legacy.d.mts), [`key-envelope-scan.d.mts`](../../bench/hybrid/storage/key-envelope-scan.d.mts), [`vault-contract-probe.d.mts`](../../bench/hybrid/storage/vault-contract-probe.d.mts) | Direct declarations for the exported fixture modules, including discriminated purpose/algorithm and legacy mapping unions, `validateLineageLog(value, expectedPurpose?)` plus `validateLineageLogShape`, required `putActive` fence and `seedActiveRecordForTest`; checked by direct strict `tsc` only (repository ESLint/file-size globs exclude `.d.mts`). |
| [`key-envelope.test.mjs`](../../bench/hybrid/storage/key-envelope.test.mjs), [`key-envelope-legacy.test.mjs`](../../bench/hybrid/storage/key-envelope-legacy.test.mjs), [`key-envelope-rotation.test.mjs`](../../bench/hybrid/storage/key-envelope-rotation.test.mjs), [`key-envelope-hygiene.test.mjs`](../../bench/hybrid/storage/key-envelope-hygiene.test.mjs) | T1–T12 and negative-control tests, including immutable legacy snapshot, staged-journal tamper/expiry/revocation/rotation refusal, concurrent resume/retire fences, stale-lock/symlink refusal, staged/published journal scan, child-process CLI rehearsal and the T12 probe sentinel. |

Shared fixture reuse/extension (bench-only, no production code/schema changes):

- [`custody-floor-schema.mjs`](../../bench/hybrid/storage/custody-floor-schema.mjs) now exports
  `KEY_LINEAGE_PURPOSES` (fixture bench schema archive and legacy-vault
  purpose/algorithm pairs), `keyLineageAlgorithmFor` (own-property
  `Object.hasOwn` lookup), `signCustodyRecord` (ES256 compact JWS over
  canonical record JSON), `validateKeyLineage(value, expectedPurpose =
  "archive-encryption")` and `validateKeyLineageShape`. Purpose and algorithm
  must match a known pair; `validateKeyLineage` defaults to the archive
  purpose, and a different purpose is accepted only when the explicit legacy
  Vault path passes `vault-credential-encryption`. Shape validation is used
  only to parse a stored log before a purpose-scoped verifier resolves it.
  `validateLineageLog(value, expectedPurpose = "archive-encryption")` likewise
  defaults to archive purpose; the clearly named `validateLineageLogShape` is
  the explicit shape-only export used by store reads, and all purpose verifiers
  pass the expected purpose explicitly.
- [`custody-floor.mjs`](../../bench/hybrid/storage/custody-floor.mjs) explicitly
  validates the lineage record as `archive-encryption` before signature
  verification or decryption; a re-signed vault-purpose record with matching
  manifest/key-reference/floor digests is refused with zero writes
  (`custody-floor.test.mjs` regression test). Existing archive-purpose
  custody-floor paths are unchanged and pass their suite.
- [`custody-floor-fixture.mjs`](../../bench/hybrid/storage/custody-floor-fixture.mjs)
  reuses the shared signer and accepts a `lineagePurpose` fixture option for
  the regression test; its synthetic keys, IDs, times and trust anchors are
  reused by the new fixture so the four anchor roles stay distinct.
- Lineage records are **not** a second format: they reuse the existing
  `aboiteau-custody-key-lineage` record and
  `aboiteau-custody-key-lineage-v1` header/record fields. A lineage log is an
  ordered history of signed records; immutable identity fields (scope, purpose,
  algorithm, `supersedes`) match per key ID, `issuedAt` and state transitions
  are monotonic (`active` -> `rotated`/`revoked`, `rotated` -> `revoked`,
  revoked terminal), predecessors need a signed rotated state before a successor
  activation, the chain is a single unbroken root-to-tip `supersedes` chain, and
  the effective key state is the latest record for its key ID. Envelopes bind the
  exact signed record digest and chain revision; reads allow active/rotated keys
  only through that authenticated digest; new writes require the active tip and
  its latest digest. Vault-purpose lineage records are accepted only by the
  legacy Vault mapping/read path.
- [`custody-floor.d.mts`](../../bench/hybrid/storage/custody-floor.d.mts) and
  [`key-envelope.d.mts`](../../bench/hybrid/storage/key-envelope.d.mts) use
  discriminated unions for lineage purpose/algorithm and legacy mapping
  kind/purpose/algorithm/target so TypeScript rejects mismatched combinations
  rather than accepting uncorrelated unions.
- New signed `LegacyKeyMappingV1` records remain distinct from the existing
  custody-floor `CustodyTenantMappingV1` and its anchors (see §6); this slice
  neither replaces nor merges tenant mappings, floor records or trust anchors.

### 9.2 T1–T12 coverage

| Test | Fixture coverage |
| --- | --- |
| **T1** | `key-envelope-legacy.test.mjs`: legacy ABO1 and legacy Vault ciphertext read under intended scope/original derivation, exact payloads, unchanged Vault wrapper/ciphertext, signed mapping verified; legacy Vault decrypts one verified snapshot even with a mutating storage that would return another secret on a second read, and a different ciphertext under the mapped key is refused. |
| **T2** | `key-envelope.test.mjs` and `key-envelope-legacy.test.mjs`: wrong tenant/workspace/ledger/namespace, wrong/missing key, wrong key material/recovery key, tampered envelope/archive/lineage/mapping, malformed inputs, unsafe-mode recovery files, recovery-key symlinks and private-store symlinks refuse before decrypt or destination writes; destination counters stay zero. |
| **T3** | `key-envelope.test.mjs` and `key-envelope-legacy.test.mjs`: revoked lineage refuses reads/writes/new encryption, rotated old key reads only through its authenticated old envelope/lineage digest, stale revision/keyID/lineage-digest mismatch and expired/future envelopes refuse, no fallback to active key (AAD wrap failure); purpose-scoped gap: vault-purpose lineage is refused by archive/custody-floor verification and accepted only by legacy Vault reads; `validateLineageLog` defaults to archive purpose while explicit shape-only validation is separately named. |
| **T4** | `key-envelope-rotation.test.mjs` (and legacy concurrent test): readers observe only complete old/new lineage snapshots while rotation proceeds; two competing rotators plus concurrent archive readers produce exactly one committed revision, stale writer refused, no lost update; same new key ID retry is idempotent. |
| **T5** | `key-envelope.test.mjs`: old legacy archive and new fresh-data-key envelope archive restore exact binary payloads with authenticated references/original scope; wrong scope, ciphertext slice/descriptor tamper refuse before destination writes. |
| **T6** | `key-envelope.test.mjs` and `key-envelope-legacy.test.mjs`: incompatible envelope/mapping scope, keyID, revision, algorithm, archive digest, original key reference/workspace, cross-kind mapping or pre-`v2` baseline Vault record refuses with zero destination writes; archive-store bytes/head and journal-absence state stay unchanged on envelope/store refusals, legacy storage entries stay unchanged on read refusal, and the re-signed pre-`v2` mapping reaches the ciphertext encoding check. |
| **T7** | `key-envelope.test.mjs` and `key-envelope-hygiene.test.mjs`: recovery key only in separate private B-side file/root, A-side authority gets wrap-only capability and exports no data/recovery key, envelope contains only wrapped key, wrong/missing recovery key refuses, B-side custody and child CLI unwrap/verify successfully. |
| **T8** | `key-envelope.test.mjs`: missing unwrap key, removed lineage, malformed/unsupported envelope and signed mapping over plaintext bytes all refuse with zero destination writes/no plaintext output; production `ALLOW_PLAINTEXT_ARCHIVES` control remains explicit-only and is not used as a fallback. |
| **T9** | `key-envelope-rotation.test.mjs`: lineage crash before/after commit and rewrap crash at `before-stage-write`, `after-stage-write`, `before-publish`, `after-publish`; old archive/backup stays readable, new archive is absent or complete, persisted-journal resume reports `resumed: true` while fresh first-run reports `resumed: false`, resume is idempotent with no duplicate backup/artifact, tampered/expired/revoked staged journals refuse with byte-identical archive-store and journal files, rotated unpublished staged journals safely discard the stale journal while preserving readable old active revision, staged record matching active state and stale journals after store advancement reconcile without wedging, after-publish crash remains resumable after B→C rotation and allows backup release/old-key retirement, concurrent resumes serialize, `putActive` requires its lineage fence and refuses on rotation race, retire-vs-put/release fences are deterministic, stale dead-pid locks recover, empty/malformed locks fail closed with manual-removal recovery and temp cleanup, and symlinked private files are refused; old key retirement refuses while a retained archive/backup names it and succeeds only after verified active archive plus explicit backup release. |
| **T10** | `key-envelope-legacy.test.mjs`: production legacy wrapper migration preserves `v2:` ciphertext/digest; catalog names unchanged; production broker header attach/redaction/policy-denial/missing/unknown refusal and audit redaction run against the migrated legacy record; no plaintext in storage/mapping/lineage/audit. |
| **T11** | `key-envelope-hygiene.test.mjs`: unique raw/base64/hex markers for data key, recovery key, legacy masters, signing private PEM/chunk, credential, payload plaintext and database-path marker across envelopes, stores/head/lineage, mapping, Vault storage, trust anchors, summaries, synthetic logs, error objects/stacks, staged and published rewrap journal files, journal-stack stores, child argv/empty env/stdout/stderr; helper negative controls for deliberate leak/forbidden fields; source scan confirms no `process.env`, `fetch(` or Cloudflare import in fixture/test-helper modules and CLI. |
| **T12** | `key-envelope-hygiene.test.mjs`: Vault probe reads installed package name/version from package.json, reports `gap-confirmed` with exact export snapshot, exact missing-export names and four checks including key-name/purpose-AAD behavior; tampered/changed reports (status, substituted exports, wrong check set) make `assertVaultContractGap` throw; probe report carries no probe secret values. |

### 9.3 Local checks and observed results

Run on macOS Darwin with Bun 1.4.4 and Node 26.3.1 from the dedicated worktree.
Fresh worktrees installed untracked dependencies only
(`bun install --frozen-lockfile` and
`bun install --cwd runtime/opencode --frozen-lockfile`; no tracked change).

- New fixture tests, repeated three consecutive runs, stable each run:
  **31 passed, 0 failed, 766 `expect()` calls** across
  `key-envelope.test.mjs`, `key-envelope-legacy.test.mjs`,
  `key-envelope-rotation.test.mjs` and `key-envelope-hygiene.test.mjs`.
- Focused existing tests: **64 passed, 0 failed, 664 `expect()` calls**
  across `custody-floor.test.mjs` (including the vault-purpose rejection
  regression), `custody-floor-cli.test.mjs`, `backup.test.mjs`,
  `tests/vault.test.ts`, `tests/vault-records.test.ts`,
  `tests/archive-crypto.test.ts`, `tests/archive-policy.test.ts` and
  `tests/credential-broker.test.ts`; `bunx vitest run test/archive-keyring.test.ts`:
  **5 passed (5)**.
- Scoped ESLint on new/changed `.mjs` fixture modules and tests: clean
  (0 errors, 0 warnings). Repository ESLint/file-size globs exclude `.d.mts`
  declarations; those are validated by the direct strict declaration `tsc`
  below and are not claimed to be ESLint-covered.
- `bunx tsc -p tsconfig.tests.json --noEmit`: passed after installing the
  runtime/opencode dependencies above (0 errors).
- Direct strict declaration `tsc` over custody-floor plus all new
  `.d.mts` declarations with `--strict --noUncheckedIndexedAccess
  --noImplicitReturns --noImplicitOverride --noImplicitAny`: passed.
- `bun test tests/work-register.test.ts`: 5 passed, 0 failed, 1957 expect()
  calls.
- `bun run check:lint-ratchet`: 1639 files, 868 existing identities; no new
  debt.
- `bun run check:strict-types`: 189 existing gold compiler diagnostics; no new
  debt (after generating the two qualification probe bundles locally).
- `bun run check:dry`: passed; 40/clones 51, 40/duplicatedLines 433,
  50/clones 30, 50/duplicatedLines 270.
- `bun run check:telemetry`: passed (8 required spans, 38 lifecycle event
  names, no Sentry).
- `bun run check:file-size`: 4 existing files over 800 lines; no growth.
- `bun run check:config`: passed (wrangler configs agree).
- `git diff --check`: passed.

### 9.4 Limits and open production work

- **Synthetic fixture/reference only:** no production runtime wiring, no
  production schema/default/dispatch/Cloudflare/DO/D1/R2 change, no production
  file modification, no vendored Vault change and no new dependency. The
  fixture is not a production key authority, rotation service, CLI or verifier.
- **No independent custody claim:** synthetic keys, roots, operator roles and
  the recovery-key file/CLI exist as local test fixtures in one test process or
  synthetic child process. They do not prove distinct people, hosts,
  credentials, channels, hardware tokens, offline media, denied-Cloudflare
  verification, key ceremony or #455 qualification. Threshold/split-key custody
  remains out of scope (#455 Option C).
- **Purpose-scoped validation:** the purpose/algorithm table, shape helper and
  archive-purpose enforcement follow-up live only in the bench fixture schema
  and fixture verifier; no production schema or Vault package changed. The
  custody-floor fixture verifier now explicitly requires `archive-encryption`
  before signature/decrypt and refuses vault-purpose records; only the legacy
  Vault mapping/read path accepts `vault-credential-encryption`. Declarations
  use discriminated unions, but production Vault still has no lineage/purpose
  API.
- **Simulated crash windows, locks and reads:** `FixtureInterruptionError`
  throws inside the fixture at named windows; owner/PID stale-lock recovery,
  atomic lock publication via fsynced temp + `linkSync` EEXIST, private-root
  per-operation checks, `O_NOFOLLOW` fd/`fstatSync` private reads and atomic
  fsync+rename writes are local synthetic filesystem behavior. An empty or
  malformed lock fails closed until removed; a live or reused PID is treated as
  held and times out fail-closed rather than unsafe takeover. These are not
  process kill/power loss, EIO/ENOSPC, physical loss, host-crash or #456
  durability proof, do not hold an `openat`-style directory fd, and do not
  prove production cross-host concurrency. Archive-then-lineage lock ordering
  and deterministic concurrency tests cover this fixture only.
- **Rewrap/journal scope:** staged journals bind lineage revision/digest,
  plaintext digest and archive target. Write-mode active-tip verification is
  used only before the archive-store publication commit; post-publication
  completion and already-published staged journals verify with read-mode
  semantics (allowing an authenticated rotated key and refusing revoked keys)
  and decrypt/check plaintext digest before markVerified/clearJournal. A
  rotated unpublished staged journal is discarded only after the retained old
  active revision decrypts under current read semantics; tampered/expired/
  revoked staged journals still refuse with zero writes. `putActive` requires
  its lineage fence and holds archive-then-lineage locks across verification
  and commit (the unfenced `seedActiveRecordForTest` bypass is fixture setup
  only). `validateLineageLog` defaults to archive purpose and the shape-only
  validator is explicitly named. This is a fixture contract, not a production
  rotation, ownership, scheduling, KMS or Vault revision/CAS/revocation
  implementation. Envelope binding remains archive descriptor + scope + key ID
  + revision + lineage digest; custody manifest/cut binding stays in
  custody-floor records and is not duplicated here.
- **Legacy policy:** legacy Vault reads decrypt a single verified snapshot
  through the production Vault path and refuse incompatible/pre-`v2` records;
  legacy wrapper migration and archive reads reuse existing production pure
  modules. The legacy `ALLOW_PLAINTEXT_ARCHIVES` opt-out remains outside this
  protected fixture path and is never used as fallback.
- **T12 red contract:** the probe reads the installed package version from
  package.json and confirms Vault 0.9.0 lacks revision/CAS, key-name/purpose
  AAD and lineage/revocation behavior; any upstream API/behavior change still
  requires owner review and a failing contract test decision before an upstream
  proposal. No upstream change was proposed or made.
- **Gates unchanged:** [#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
  remains the hard authority-transfer hold; [#455](../custody-acceptance.md)
  production custody ceremony and #459/#460/#461/#465 production integration
  stay open; current store remains authoritative; no roadmap gate, authority or
  qualification claim changed.
