import { afterAll, expect, test } from "bun:test"
import { Vault, createKeyValueVaultStore, parseCiphertext, keyFingerprint } from "@chester-hill-solutions/vault/core"
import { providerCredentialCatalog } from "@chester-hill-solutions/credential-catalog"
import { credentialOperations } from "../../../src/credential-operations.ts"
import { useCredential } from "../../../src/credential-broker.ts"
import { migrateLegacyVaultRecords, assertNoStaleVaultRecords } from "../../../src/vault-records.ts"
import { plaintextArchivesAllowed } from "../../../src/archive-policy.ts"
import {
  KEY_FIXTURE_SCOPE, KEY_FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS, KEY_ENVELOPE_SYNTHETIC_LABEL,
  buildLegacyArchiveFixture, buildLegacyVaultFixture, bytesDigest, memoryVaultStorage,
  revokeFixtureLineageLog, rotateFixtureLineageLog,
} from "./key-envelope-fixture.mjs"
import {
  readLegacyVaultSecret, restoreLegacyArchive, verifyLegacyKeyMapping,
} from "./key-envelope-legacy.mjs"
import { memoryArchiveDestination, validateLineageLog, validateLineageLogShape } from "./key-envelope.mjs"
import {
  initializeKeyLineageStore, openKeyLineageStore, rotateKeyLineage,
} from "./key-envelope-store.mjs"
import {
  cleanupRoots, clone, createEnvelopeStack, newPrivateSubdir, resignLegacyMapping, tamperSignature,
} from "./key-envelope-test-helpers.mjs"

const enc = new TextEncoder()
const roots = []
const legacyScope = { ...KEY_FIXTURE_SCOPE }
const now = KEY_FIXTURE_TIMES.now

afterAll(async () => { await cleanupRoots(roots) })

function expectNoSecret(text, secrets) {
  for (const secret of secrets) expect(text).not.toContain(secret)
}

test("T1 legacy scoped archive and Vault ciphertext read only under intended scope with unchanged wrappers", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-t1-" })
  const archivePlaintext = enc.encode("legacy archive plaintext marker T1")
  const legacyArchive = await buildLegacyArchiveFixture({
    authority: stack.authority, plaintext: archivePlaintext,
  })
  const destination = memoryArchiveDestination()
  const restored = await restoreLegacyArchive({
    archiveCiphertext: legacyArchive.archiveCiphertext, mapping: legacyArchive.mapping,
    lineage: legacyArchive.lineageLog, trustAnchors: FIXTURE_TRUST_ANCHORS,
    expected: legacyScope, now, legacyMaster: legacyArchive.legacyMaster, destination,
  })
  expect(restored.status).toBe("verified")
  expect(restored.synthetic).toBe(true)
  expect(restored.label).toBe(KEY_ENVELOPE_SYNTHETIC_LABEL)
  expect(restored.kind).toBe("legacy-archive")
  expect(restored.plaintext).toEqual(archivePlaintext)
  expect(restored.originalScope).toEqual({
    derivation: "workspace-hkdf-v1", workspaceID: legacyArchive.workspaceID,
    keyRef: legacyArchive.mapping.originalScope.keyRef,
  })
  expect(destination.createCount()).toBe(1)
  expect(destination.writeCount()).toBe(2)
  expect(destination.objects.get("archive.bin")).toEqual(archivePlaintext)
  const archiveJson = JSON.stringify({ mapping: legacyArchive.mapping, lineage: legacyArchive.lineageLog })
  expectNoSecret(archiveJson, [legacyArchive.legacyMaster, "legacy archive plaintext marker T1"])

  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, secret: "synthetic_legacy_secret_T1_value",
  })
  expect(legacyVault.ciphertext.startsWith("v2:")).toBe(true)
  const storageBefore = JSON.stringify([...legacyVault.storage.entries])
  const read = await readLegacyVaultSecret({
    storage: legacyVault.storage, mapping: legacyVault.mapping, lineage: legacyVault.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })
  expect(read.status).toBe("verified")
  expect(read.kind).toBe("legacy-vault")
  expect(read.secret).toBe("synthetic_legacy_secret_T1_value")
  expect(read.ciphertextVersion).toBe("v2")
  expect(read.keyRef).toBe(await keyFingerprint(legacyVault.legacyMaster))
  expect(JSON.stringify([...legacyVault.storage.entries])).toBe(storageBefore)
  expect(JSON.stringify(legacyVault.mapping)).not.toContain("synthetic_legacy_secret_T1_value")
  expect(JSON.stringify(legacyVault.storage.entries)).not.toContain("synthetic_legacy_secret_T1_value")

  const verifiedMapping = await verifyLegacyKeyMapping({
    mapping: legacyVault.mapping, lineage: legacyVault.lineageLog, trustAnchors: FIXTURE_TRUST_ANCHORS,
    expected: legacyScope, now,
  })
  expect(verifiedMapping.status).toBe("verified")
  expect(verifiedMapping.kind).toBe("vault-secret")
})

test("reader-first synthetic Vault updates preserve an existing v2 ciphertext", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-reader-first-" })
  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, secret: "synthetic_reader_first_original",
  })
  const vault = new Vault(
    createKeyValueVaultStore(legacyVault.storage, undefined, "serialized"),
    legacyVault.legacyMaster,
    "reader-first",
  )
  expect(legacyVault.ciphertext.startsWith("v2:")).toBe(true)
  await vault.setSecret(legacyVault.workspaceID, legacyVault.secretKey, "synthetic_reader_first_updated")
  const tupleKey = JSON.stringify(["vault:", legacyVault.workspaceID, legacyVault.secretKey])
  const updated = legacyVault.storage.entries.get(tupleKey).encryptedValue
  expect(parseCiphertext(updated).version).toBe("v2")
  expect(await vault.getSecret(legacyVault.workspaceID, legacyVault.secretKey))
    .toBe("synthetic_reader_first_updated")
})

test("T2/T3 legacy wrong scope, wrong/missing key, revoked lineage and tamper refuse with zero writes", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-t2-" })
  const archivePlaintext = enc.encode("legacy archive negative control payload")
  const legacyArchive = await buildLegacyArchiveFixture({
    authority: stack.authority, plaintext: archivePlaintext,
  })
  const base = {
    archiveCiphertext: legacyArchive.archiveCiphertext, mapping: legacyArchive.mapping,
    lineage: legacyArchive.lineageLog, trustAnchors: FIXTURE_TRUST_ANCHORS,
    expected: legacyScope, now, legacyMaster: legacyArchive.legacyMaster,
  }
  async function expectArchiveRefusal(overrides, pattern) {
    const destination = memoryArchiveDestination()
    await expect(restoreLegacyArchive({ ...base, ...overrides, destination })).rejects.toThrow(pattern)
    expect(destination.createCount()).toBe(0)
    expect(destination.writeCount()).toBe(0)
    expect(destination.objects.size).toBe(0)
  }
  for (const expected of [
    { ...legacyScope, tenantID: "12121212-1212-4212-8212-121212121212" },
    { ...legacyScope, workspaceID: "13131313-1313-4313-8313-131313131313" },
    { ...legacyScope, ledgerScope: "ledger-synthetic-other" },
    { ...legacyScope, archiveNamespace: "custody/synthetic/other" },
  ]) {
    await expectArchiveRefusal({ expected }, /legacy key mapping scope differs from expected scope/)
  }
  await expectArchiveRefusal({ legacyMaster: "c3".repeat(32) }, /legacy archive key does not match original scope/)
  await expectArchiveRefusal({ legacyMaster: undefined }, /legacy archive key is missing/)
  await expectArchiveRefusal({
    archiveCiphertext: (() => {
      const bytes = new Uint8Array(legacyArchive.archiveCiphertext)
      bytes[bytes.length - 1] ^= 1
      return bytes
    })(),
  }, /legacy archive digest differs from key mapping/)
  await expectArchiveRefusal({ mapping: tamperSignature(legacyArchive.mapping) }, /legacy key mapping signature is invalid/)
  const wrongKeyRef = await resignLegacyMapping(stack.authority, legacyArchive.mapping, mapping => {
    mapping.originalScope.keyRef = "0123456789abcdef"
  })
  await expectArchiveRefusal({ mapping: wrongKeyRef }, /legacy archive key does not match original scope/)
  const wrongWorkspace = await resignLegacyMapping(stack.authority, legacyArchive.mapping, mapping => {
    mapping.originalScope.workspaceID = "other-workspace-scope"
  })
  await expectArchiveRefusal({ mapping: wrongWorkspace }, /legacy archive key does not match original scope/)
  const wrongMappingKey = await resignLegacyMapping(stack.authority, legacyArchive.mapping, mapping => {
    mapping.keyID = "legacy-archive-key-unknown"
  })
  await expectArchiveRefusal({ mapping: wrongMappingKey }, /legacy key mapping keyID is not present/)
  const wrongLineageDigest = await resignLegacyMapping(stack.authority, legacyArchive.mapping, mapping => {
    mapping.lineageDigest = "0".repeat(64)
  })
  await expectArchiveRefusal({ mapping: wrongLineageDigest }, /legacy key mapping lineage digest differs/)
  const expiredMapping = await resignLegacyMapping(stack.authority, legacyArchive.mapping, mapping => {
    mapping.expiresAt = now
  })
  await expectArchiveRefusal({ mapping: expiredMapping }, /legacy key mapping is expired/)
  const futureMapping = await resignLegacyMapping(stack.authority, legacyArchive.mapping, mapping => {
    mapping.issuedAt = now + 1000
    mapping.expiresAt = now + 5000
  })
  await expectArchiveRefusal({ mapping: futureMapping }, /legacy key mapping is not yet valid/)
  const revokedArchiveLineage = await revokeFixtureLineageLog(stack.authority, legacyArchive.lineageLog, {
    keyID: legacyArchive.keyID, issuedAt: now, revokedAt: now,
  })
  await expectArchiveRefusal({ lineage: revokedArchiveLineage.log }, /legacy key mapping key lineage is revoked/)
  await expectArchiveRefusal({ trustAnchors: { ...FIXTURE_TRUST_ANCHORS, keyAuthoritySPKI: FIXTURE_TRUST_ANCHORS.floorSignerSPKI } }, /trust anchors must be distinct/)
  await expectArchiveRefusal({
    trustAnchors: {
      ...FIXTURE_TRUST_ANCHORS,
      keyAuthoritySPKI: FIXTURE_TRUST_ANCHORS.operatorAuthorizerSPKI,
      operatorAuthorizerSPKI: FIXTURE_TRUST_ANCHORS.keyAuthoritySPKI,
    },
  }, /key lineage signature is invalid|legacy key mapping signature is invalid/)

  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, secret: "synthetic_legacy_secret_negative_value",
  })
  const storageBefore = JSON.stringify([...legacyVault.storage.entries])
  async function expectVaultRefusal(overrides, pattern) {
    await expect(readLegacyVaultSecret({
      storage: legacyVault.storage, mapping: legacyVault.mapping, lineage: legacyVault.lineageLog,
      trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
      legacyMaster: legacyVault.legacyMaster, ...overrides,
    })).rejects.toThrow(pattern)
    expect(JSON.stringify([...legacyVault.storage.entries])).toBe(storageBefore)
  }
  await expectVaultRefusal({ legacyMaster: "d4".repeat(32) }, /legacy vault key does not match original scope/)
  await expectVaultRefusal({ legacyMaster: undefined }, /legacy vault key is missing/)
  await expectVaultRefusal({ expected: { ...legacyScope, workspaceID: "13131313-1313-4313-8313-131313131313" } }, /legacy key mapping scope differs/)
  await expectVaultRefusal({
    mapping: await resignLegacyMapping(stack.authority, legacyVault.mapping, mapping => {
      mapping.target.vaultRecord.ciphertextDigest = "f".repeat(64)
    }),
  }, /legacy vault ciphertext digest differs from key mapping/)
  await expectVaultRefusal({
    mapping: await resignLegacyMapping(stack.authority, legacyVault.mapping, mapping => {
      mapping.originalScope.keyRef = "0123456789abcdef"
      mapping.target.vaultRecord.workspaceID = legacyVault.workspaceID
    }),
  }, /legacy vault ciphertext key reference differs from original scope|legacy vault key does not match original scope/)
  await expectVaultRefusal({ mapping: tamperSignature(legacyVault.mapping) }, /legacy key mapping signature is invalid/)
  const revokedVaultLineage = await revokeFixtureLineageLog(stack.authority, legacyVault.lineageLog, {
    keyID: legacyVault.keyID, issuedAt: now, revokedAt: now,
  })
  await expectVaultRefusal({ lineage: revokedVaultLineage.log }, /legacy key mapping key lineage is revoked/)
  // Rotated legacy key remains readable only through the signed old mapping reference.
  const rotatedVaultLineage = await rotateFixtureLineageLog(stack.authority, legacyVault.lineageLog, {
    newKeyID: "legacy-vault-key-synthetic-b", issuedAt: KEY_FIXTURE_TIMES.rotationAt,
  })
  const rotatedRead = await readLegacyVaultSecret({
    storage: legacyVault.storage, mapping: legacyVault.mapping, lineage: rotatedVaultLineage.log,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })
  expect(rotatedRead.status).toBe("verified")
  expect(rotatedRead.lineageState).toBe("rotated")
  expect(rotatedRead.secret).toBe("synthetic_legacy_secret_negative_value")
  expect(rotatedRead.lineageRevision).toBe(1)
})

test("T6 incompatible legacy mapping or baseline Vault record refuses before destination or credential delivery", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-t6-" })
  const legacyArchive = await buildLegacyArchiveFixture({
    authority: stack.authority, plaintext: enc.encode("legacy incompatible mapping payload"),
  })
  const mappingCopy = clone(legacyArchive.mapping)
  delete mappingCopy.signature
  mappingCopy.algorithm = "ABO1-AES-128-GCM"
  const badAlgorithm = await stack.authority.signLegacyMappingRecord(mappingCopy)
  const destination = memoryArchiveDestination()
  await expect(restoreLegacyArchive({
    archiveCiphertext: legacyArchive.archiveCiphertext, mapping: badAlgorithm, lineage: legacyArchive.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyArchive.legacyMaster, destination,
  })).rejects.toThrow(/legacy key mapping algorithm is unsupported/)
  expect(destination.createCount()).toBe(0)
  expect(destination.writeCount()).toBe(0)

  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, secret: "synthetic_incompatible_vault_secret",
  })
  const storageBefore = JSON.stringify([...legacyVault.storage.entries])
  // A pre-v2 baseline ciphertext first fails the mapping digest, then reaches the encoding
  // check after the signed mapping is re-signed to match its digest (no decrypt/credential delivery).
  const tupleKey = JSON.stringify(["vault:", legacyVault.workspaceID, legacyVault.secretKey])
  const record = legacyVault.storage.entries.get(tupleKey)
  const preV2 = "legacy-unversioned-payload"
  legacyVault.storage.entries.set(tupleKey, { ...record, encryptedValue: preV2 })
  const changedStorage = JSON.stringify([...legacyVault.storage.entries])
  await expect(readLegacyVaultSecret({
    storage: legacyVault.storage, mapping: legacyVault.mapping, lineage: legacyVault.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })).rejects.toThrow(/legacy vault ciphertext digest differs from key mapping/)
  const preV2Mapping = await resignLegacyMapping(stack.authority, legacyVault.mapping, mapping => {
    mapping.target.vaultRecord.ciphertextDigest = bytesDigest(enc.encode(preV2))
  })
  await expect(readLegacyVaultSecret({
    storage: legacyVault.storage, mapping: preV2Mapping, lineage: legacyVault.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })).rejects.toThrow(/legacy vault ciphertext encoding is unsupported/)
  expect(JSON.stringify([...legacyVault.storage.entries])).toBe(changedStorage)
  expect(changedStorage).not.toBe(storageBefore)
  // A mapping naming a different Vault workspace/agent has no mapped tuple in storage (or digest differs).
  const wrongWorkspaceMapping = await resignLegacyMapping(stack.authority, legacyVault.mapping, mapping => {
    const other = "tenant-synthetic:agent-other"
    mapping.originalScope.workspaceID = other
    mapping.target.vaultRecord.workspaceID = other
  })
  await expect(readLegacyVaultSecret({
    storage: legacyVault.storage, mapping: wrongWorkspaceMapping, lineage: legacyVault.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })).rejects.toThrow(/legacy vault record is missing|legacy vault ciphertext digest differs/)
  // Archive restore with a Vault mapping is refused before decrypt/destination.
  const crossKindDestination = memoryArchiveDestination()
  await expect(restoreLegacyArchive({
    archiveCiphertext: legacyArchive.archiveCiphertext, mapping: legacyVault.mapping,
    lineage: legacyVault.lineageLog, trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster, destination: crossKindDestination,
  })).rejects.toThrow(/legacy key mapping kind is not a legacy archive/)
  expect(crossKindDestination.createCount()).toBe(0)
  expect(crossKindDestination.writeCount()).toBe(0)
})

test("legacy Vault read decrypts the verified snapshot once and ignores later storage mutation", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-snapshot-" })
  const mappedSecret = "synthetic_mapped_snapshot_secret"
  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, secret: mappedSecret,
  })
  const otherStorage = memoryVaultStorage()
  const otherVault = new Vault(createKeyValueVaultStore(otherStorage), legacyVault.legacyMaster)
  await otherVault.setSecret(legacyVault.workspaceID, "provider:other:apiKey", "synthetic_other_secret")
  const otherTuple = JSON.stringify(["vault:", legacyVault.workspaceID, "provider:other:apiKey"])
  const otherRecord = otherStorage.entries.get(otherTuple)
  const mappedTuple = JSON.stringify(["vault:", legacyVault.workspaceID, legacyVault.secretKey])
  let mappedReads = 0
  let totalReads = 0
  const original = legacyVault.storage
  const mutatingStorage = {
    async get(key) {
      totalReads++
      if (key === mappedTuple) {
        mappedReads++
        if (mappedReads === 1) return original.get(key)
        // A second read would return another valid ciphertext under the same master/workspace.
        return { ...otherRecord, key: legacyVault.secretKey }
      }
      return original.get(key)
    },
    async put(key, value) { return original.put(key, value) },
    async delete(key) { return original.delete(key) },
    async list(options) { return original.list(options) },
  }
  const read = await readLegacyVaultSecret({
    storage: mutatingStorage, mapping: legacyVault.mapping, lineage: legacyVault.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })
  expect(read.secret).toBe(mappedSecret)
  expect(mappedReads).toBe(1)
  expect(totalReads).toBe(1)
  const mixedStorage = memoryVaultStorage()
  for (const [key, value] of original.entries) mixedStorage.entries.set(key, value)
  mixedStorage.entries.set(mappedTuple, { ...otherRecord, key: legacyVault.secretKey })
  await expect(readLegacyVaultSecret({
    storage: mixedStorage, mapping: legacyVault.mapping, lineage: legacyVault.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })).rejects.toThrow(/legacy vault ciphertext digest differs from key mapping/)
})

test("validateLineageLog defaults to archive purpose and exposes explicit shape-only validation", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-log-api-" })
  const legacyVault = await buildLegacyVaultFixture({ authority: stack.authority })
  expect(() => validateLineageLog(legacyVault.lineageLog))
    .toThrow(/key lineage purpose differs from required purpose/)
  expect(() => validateLineageLog(legacyVault.lineageLog, "archive-encryption"))
    .toThrow(/key lineage purpose differs from required purpose/)
  expect(validateLineageLog(legacyVault.lineageLog, "vault-credential-encryption"))
    .toBe(legacyVault.lineageLog)
  expect(validateLineageLogShape(legacyVault.lineageLog)).toBe(legacyVault.lineageLog)
  expect(() => validateLineageLog(legacyVault.lineageLog, "unknown-purpose"))
    .toThrow(/required purpose is unsupported/)
  expect(validateLineageLog(stack.lineage)).toBe(stack.lineage)
})

test("T10 credential catalog names, validation, v2 encoding and broker redaction survive migrated legacy record", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-t10-" })
  const secretMarker = "re_synthetic_catalog_marker_T10"
  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, layout: "legacy-colon",
    workspaceID: "legacy-workspace-acme",
    secretKey: "provider:resend:apiKey", secret: secretMarker,
  })
  const legacyKey = `vault:${legacyVault.workspaceID}:${legacyVault.secretKey}`
  const legacyRecord = legacyVault.storage.entries.get(legacyKey)
  expect(legacyRecord.value.startsWith("v2:")).toBe(true)
  const migration = await migrateLegacyVaultRecords(legacyVault.storage)
  expect(migration).toEqual({ migrated: 1, skipped: [] })
  expect(() => assertNoStaleVaultRecords(legacyVault.storage.entries.keys())).not.toThrow()
  const tupleKey = JSON.stringify(["vault:", legacyVault.workspaceID, legacyVault.secretKey])
  const migratedRecord = legacyVault.storage.entries.get(tupleKey)
  expect(migratedRecord.encryptedValue).toBe(legacyRecord.value)
  expect(parseCiphertext(migratedRecord.encryptedValue).version).toBe("v2")
  const storageJson = JSON.stringify([...legacyVault.storage.entries])
  expect(storageJson).not.toContain(secretMarker)
  expect(JSON.stringify(legacyVault.mapping)).not.toContain(secretMarker)
  expect(JSON.stringify(legacyVault.lineageLog)).not.toContain(secretMarker)
  expect(JSON.stringify(legacyVault.mapping)).not.toContain(legacyVault.legacyMaster)

  const read = await readLegacyVaultSecret({
    storage: legacyVault.storage, mapping: legacyVault.mapping, lineage: legacyVault.lineageLog,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
    legacyMaster: legacyVault.legacyMaster,
  })
  expect(read.secret).toBe(secretMarker)
  expect(read.ciphertextVersion).toBe("v2")

  expect(Object.keys(providerCredentialCatalog).sort()).toEqual([
    "cloudflare", "github", "googleSearchConsole", "resend",
  ])
  expect(Object.values(providerCredentialCatalog).map(item => item.id).sort()).toEqual([
    "cloudflare", "github", "google-search-console", "resend",
  ])

  const calls = []
  const reads = []
  const audits = []
  const broker = {
    catalog: Object.values(providerCredentialCatalog),
    operations: credentialOperations,
    read: async key => {
      reads.push(key)
      return key === legacyVault.secretKey ? read.secret : null
    },
    fetch: async (input, init) => {
      calls.push({ url: new URL(String(input)), init })
      return new Response(JSON.stringify({ key: secretMarker, ok: true }), {
        headers: { "content-type": "application/json" },
      })
    },
    audit: event => { audits.push(event) },
  }
  const used = await useCredential({ provider: "resend", method: "GET", path: "/domains?trace=keep-out" }, broker)
  expect(reads).toEqual([legacyVault.secretKey])
  expect(calls[0].url.toString()).toBe("https://api.resend.com/domains?trace=keep-out")
  expect(calls[0].init.headers.get("authorization")).toBe(`Bearer ${secretMarker}`)
  expect(used.body).toContain("[redacted]")
  expect(used.body).not.toContain(secretMarker)
  expect(JSON.stringify(audits)).not.toContain(secretMarker)
  expect(JSON.stringify(audits)).not.toContain("keep-out")
  expect(audits).toHaveLength(1)
  expect(audits[0]).toMatchObject({ provider: "resend", method: "GET", path: "/domains", status: 200, outcome: "ok" })

  const deniedReads = []
  const denied = await useCredential({ provider: "resend", method: "POST", path: "/domains" }, {
    ...broker, read: async key => { deniedReads.push(key); return null },
  }).catch(error => error)
  expect(denied.status).toBe(403)
  expect(deniedReads).toEqual([])
  const missing = await useCredential({ provider: "resend", method: "GET", path: "/domains" }, {
    ...broker, read: async () => null,
  }).catch(error => error)
  expect(missing.status).toBe(409)
  const unknown = await useCredential({ provider: "nope", method: "GET", path: "/" }, broker).catch(error => error)
  expect(unknown.status).toBe(404)
})

test("legacy concurrent reads survive lineage rotation while stale rotators refuse", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-legacy-concurrent-" })
  const lineageRoot = await newPrivateSubdir(stack.base, "legacy-lineage")
  const lineageStore = await openKeyLineageStore(lineageRoot)
  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, secret: "synthetic_legacy_concurrent_secret",
    issuedAt: KEY_FIXTURE_TIMES.lineageIssuedAt,
  })
  await initializeKeyLineageStore({
    store: lineageStore, records: legacyVault.lineageLog.records, trustAnchors: FIXTURE_TRUST_ANCHORS,
    expected: legacyScope, now,
  })
  const initial = lineageStore.read()
  const snapshots = []
  let rotating = true
  const reader = (async () => {
    while (rotating) {
      const snapshot = lineageStore.read()
      if (snapshot) {
        const result = await readLegacyVaultSecret({
          storage: legacyVault.storage, mapping: legacyVault.mapping, lineage: snapshot.log,
          trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
          legacyMaster: legacyVault.legacyMaster,
        })
        snapshots.push(result.lineageState)
      }
      await new Promise(resolve => setTimeout(resolve, 1))
    }
  })()
  const rotated = await rotateKeyLineage({
    store: lineageStore, authority: stack.authority, expectedDigest: initial.digest,
    newKeyID: "legacy-vault-key-synthetic-b", issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
  })
  rotating = false
  await reader
  expect(rotated.changed).toBe(true)
  expect(snapshots.length).toBeGreaterThan(0)
  expect(snapshots.every(state => ["active", "rotated"].includes(state))).toBe(true)
  const stale = await rotateKeyLineage({
    store: lineageStore, authority: stack.authority, expectedDigest: initial.digest,
    newKeyID: "legacy-vault-key-synthetic-c", issuedAt: KEY_FIXTURE_TIMES.secondRotationAt,
    trustAnchors: FIXTURE_TRUST_ANCHORS, expected: legacyScope, now,
  }).catch(error => error)
  expect(stale.message).toMatch(/stale key lineage revision/)
  expect(lineageStore.read().digest).toBe(rotated.digest)
  expect(plaintextArchivesAllowed({ ALLOW_PLAINTEXT_ARCHIVES: "1" })).toBe(true)
})
