import { afterAll, expect, test } from "bun:test"
import { readFile, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  KEY_ENVELOPE_ALGORITHMS, KEY_ENVELOPE_FORMATS, KEY_ENVELOPE_SIGNATURE_TYPES,
  KEY_ENVELOPE_SYNTHETIC_LABEL, bytesDigest, canonicalCustodyJson, custodyDigest,
  decryptArchiveEnvelope, encodeBase64, memoryArchiveDestination, restoreArchiveEnvelope,
  restoreStoredArchiveRecord, validateKeyEnvelope, verifyKeyEnvelope,
} from "./key-envelope.mjs"
import {
  KEY_FIXTURE_IDS, KEY_FIXTURE_SCOPE, KEY_FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS,
} from "./key-envelope-fixture.mjs"
import {
  openRecoveryKeyCustody, writeSyntheticRecoveryKeyFile,
} from "./key-envelope-recovery.mjs"
import {
  KEY_ENVELOPE_SYNTHETIC_LABEL as FIXTURE_LABEL, buildLegacyArchiveFixture,
  revokeFixtureLineageLog, rotateFixtureLineageLog,
} from "./key-envelope-fixture.mjs"
import { restoreLegacyArchive } from "./key-envelope-legacy.mjs"
import { openArchiveStore } from "./key-envelope-store.mjs"
import { plaintextArchivesAllowed, encryptionRequired } from "../../../src/archive-policy.ts"
import {
  cleanupRoots, clone, createEnvelopeStack, createSealedArchiveRecord,
  resignKeyEnvelope, tamperSignature,
} from "./key-envelope-test-helpers.mjs"

const enc = new TextEncoder()
const dec = new TextDecoder()
const roots = []
const now = KEY_FIXTURE_TIMES.now
const scope = KEY_FIXTURE_SCOPE

afterAll(async () => { await cleanupRoots(roots) })

function expectZeroDestination(destination) {
  expect(destination.createCount()).toBe(0)
  expect(destination.writeCount()).toBe(0)
  expect(destination.objects.size).toBe(0)
}

async function expectEnvelopeRefusal(stack, record, overrides, pattern) {
  const destination = memoryArchiveDestination()
  await expect(restoreStoredArchiveRecord({
    record, lineage: stack.lineage, trustAnchors: stack.trustAnchors, expected: stack.scope,
    now: stack.times.now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
    ...overrides, destination,
  })).rejects.toThrow(pattern)
  expectZeroDestination(destination)
}

test("T2 wrong scope, keyID, digest, tamper and recovery-key failures refuse with zero destination writes", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-t2-" })
  const plaintext = enc.encode("new envelope T2 payload with synthetic marker")
  const { record, archiveCiphertext, envelope } = await createSealedArchiveRecord(stack, { plaintext })
  const destination = memoryArchiveDestination()
  const restored = await restoreStoredArchiveRecord({
    record, lineage: stack.lineage, trustAnchors: stack.trustAnchors, expected: scope, now,
    unwrapDataKey: stack.recoveryCustody.unwrapDataKey, destination,
  })
  expect(restored.status).toBe("verified")
  expect(restored.label).toBe(KEY_ENVELOPE_SYNTHETIC_LABEL)
  expect(restored.plaintext).toEqual(plaintext)
  expect(destination.createCount()).toBe(1)
  expect(destination.writeCount()).toBe(2)
  expect(destination.objects.get("archive.bin")).toEqual(plaintext)

  for (const wrongExpected of [
    { ...scope, tenantID: "12121212-1212-4212-8212-121212121212" },
    { ...scope, workspaceID: "13131313-1313-4313-8313-131313131313" },
    { ...scope, ledgerScope: "ledger-synthetic-other" },
    { ...scope, archiveNamespace: "custody/synthetic/other" },
  ]) {
    await expectEnvelopeRefusal(stack, record, { expected: wrongExpected }, /key envelope scope differs from expected scope/)
  }
  const unknownKey = await resignKeyEnvelope(stack.authority, envelope, copy => {
    copy.keyID = "archive-key-synthetic-unknown"
  })
  await expectEnvelopeRefusal(stack, record, { envelope: unknownKey }, /key envelope keyID is not present/)
  const wrongDigest = await resignKeyEnvelope(stack.authority, envelope, copy => {
    copy.lineageDigest = "0".repeat(64)
  })
  await expectEnvelopeRefusal(stack, record, { envelope: wrongDigest }, /key envelope lineage digest differs/)
  const wrongRevision = await resignKeyEnvelope(stack.authority, envelope, copy => {
    copy.lineageRevision = 9
  })
  await expectEnvelopeRefusal(stack, record, { envelope: wrongRevision }, /key envelope lineage revision differs/)
  const wrongArchiveDigest = await resignKeyEnvelope(stack.authority, envelope, copy => {
    copy.archive.sha256 = "f".repeat(64)
  })
  await expectEnvelopeRefusal(stack, record, { envelope: wrongArchiveDigest }, /archive digest differs from key envelope/)
  const wrongArchiveLength = await resignKeyEnvelope(stack.authority, envelope, copy => {
    copy.archive.byteLength += 1
  })
  await expectEnvelopeRefusal(stack, record, { envelope: wrongArchiveLength }, /archive length differs from key envelope/)
  await expectEnvelopeRefusal(stack, record, { envelope: tamperSignature(envelope) }, /key envelope signature is invalid/)
  await expectEnvelopeRefusal(stack, record, { lineage: { ...stack.lineage, records: [tamperSignature(stack.lineage.records[0])] } }, /key lineage signature is invalid/)
  await expectEnvelopeRefusal(stack, record, {
    trustAnchors: {
      ...FIXTURE_TRUST_ANCHORS,
      keyAuthoritySPKI: FIXTURE_TRUST_ANCHORS.operatorAuthorizerSPKI,
      operatorAuthorizerSPKI: FIXTURE_TRUST_ANCHORS.keyAuthoritySPKI,
    },
  }, /key lineage signature is invalid|key envelope signature is invalid/)
  await expectEnvelopeRefusal(stack, record, {
    trustAnchors: { ...FIXTURE_TRUST_ANCHORS, keyAuthoritySPKI: FIXTURE_TRUST_ANCHORS.floorSignerSPKI },
  }, /trust anchors must be distinct/)
  const tamperedArchive = new Uint8Array(archiveCiphertext)
  tamperedArchive[tamperedArchive.length - 1] ^= 1
  await expectEnvelopeRefusal(stack, {
    ...record, archiveCiphertext: encodeBase64(tamperedArchive),
  }, {}, /archive digest differs from key envelope|envelope archive record ciphertext differs/)
  const tamperedWrap = await resignKeyEnvelope(stack.authority, envelope, copy => {
    const bytes = Uint8Array.from(atob(copy.wrap.ciphertext), character => character.charCodeAt(0))
    bytes[0] ^= 1
    copy.wrap.ciphertext = encodeBase64(bytes)
  })
  await expectEnvelopeRefusal(stack, record, { envelope: tamperedWrap }, /recovery key or wrapped data key failed authentication/)
  const wrongRecoveryPath = join(stack.recoveryRoot, "wrong-recovery.key")
  writeSyntheticRecoveryKeyFile(wrongRecoveryPath, crypto.getRandomValues(new Uint8Array(32)))
  const wrongCustody = await openRecoveryKeyCustody(wrongRecoveryPath)
  await expectEnvelopeRefusal(stack, record, { unwrapDataKey: wrongCustody.unwrapDataKey }, /recovery key or wrapped data key failed authentication/)
  await expect(openRecoveryKeyCustody(join(stack.recoveryRoot, "missing-recovery.key"))).rejects.toThrow(/recovery key file is unavailable or unsafe/)
  const malformedPath = join(stack.recoveryRoot, "malformed-recovery.key")
  await writeFile(malformedPath, JSON.stringify({
    format: KEY_ENVELOPE_FORMATS.recoveryKeyFile, version: 2, key: encodeBase64(new Uint8Array(32)),
  }), { mode: 0o600 })
  await expect(openRecoveryKeyCustody(malformedPath)).rejects.toThrow(/recovery key file version is unsupported/)
  const unsafePath = join(stack.recoveryRoot, "unsafe-recovery.key")
  await writeFile(unsafePath, JSON.stringify({
    format: KEY_ENVELOPE_FORMATS.recoveryKeyFile, version: 1, key: encodeBase64(new Uint8Array(32)),
  }), { mode: 0o644 })
  await expect(openRecoveryKeyCustody(unsafePath)).rejects.toThrow(/recovery key file is unavailable or unsafe/)
  const symlinkPath = join(stack.recoveryRoot, "symlink-recovery.key")
  await symlink(stack.recoveryPath, symlinkPath)
  await expect(openRecoveryKeyCustody(symlinkPath)).rejects.toThrow(/recovery key file is unavailable or unsafe/)
  await expectEnvelopeRefusal(stack, record, { envelope: undefined }, /key envelope is malformed/)
  await expectEnvelopeRefusal(stack, record, { envelope: { ...envelope, extra: true } }, /key envelope has missing or unknown fields/)
  await expectEnvelopeRefusal(stack, record, { envelope: { ...envelope, version: 2 } }, /key envelope version is unsupported/)
  await expectEnvelopeRefusal(stack, record, { envelope: { ...envelope, algorithm: "ABO1-AES-128-GCM" } }, /key envelope algorithm is unsupported/)
  await expectEnvelopeRefusal(stack, record, { envelope: { ...envelope, wrap: { ...envelope.wrap, iv: "AAAA" } } }, /key wrap iv/)
  await expectEnvelopeRefusal(stack, record, { lineage: { ...stack.lineage, records: [] } }, /key lineage log records are invalid/)
})

test("T3 revoked or inactive lineage refuses, expired/malformed envelopes refuse and rotated old key needs its original reference", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-t3-" })
  const oldPlain = enc.encode("archive A under key A")
  const sealedA = await createSealedArchiveRecord(stack, { plaintext: oldPlain })
  const rotated = await rotateFixtureLineageLog(stack.authority, stack.lineage, {
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
  })
  const oldRead = await restoreStoredArchiveRecord({
    record: sealedA.record, lineage: rotated.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })
  expect(oldRead.plaintext).toEqual(oldPlain)
  expect(oldRead.lineageState).toBe("rotated")
  await expect(verifyKeyEnvelope({
    envelope: sealedA.envelope, lineage: rotated.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, mode: "write",
  })).rejects.toThrow(/not active for new writes/)
  const sealedB = await createSealedArchiveRecord(stack, {
    plaintext: enc.encode("archive B under key B"), lineageLog: rotated.log,
    issuedAt: KEY_FIXTURE_TIMES.secondEnvelopeIssuedAt, archiveID: "archive-synthetic-beta",
  })
  expect(sealedB.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyB)
  expect(sealedB.envelope.lineageRevision).toBe(2)
  const writeVerified = await verifyKeyEnvelope({
    envelope: sealedB.envelope, lineage: rotated.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, mode: "write",
  })
  expect(writeVerified.keyID).toBe(KEY_FIXTURE_IDS.keyB)

  const revokedB = await revokeFixtureLineageLog(stack.authority, rotated.log, {
    keyID: KEY_FIXTURE_IDS.keyB, issuedAt: now, revokedAt: now,
  })
  await expectEnvelopeRefusal(stack, sealedB.record, { lineage: revokedB.log }, /revoked/)
  await expect(restoreStoredArchiveRecord({
    record: sealedB.record, lineage: revokedB.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })).rejects.toThrow(/key envelope key lineage is revoked/)
  await expect(stack.authority.sealNewArchive({
    plaintext: enc.encode("no active key"), scope, lineage: revokedB.log,
    trustAnchors: stack.trustAnchors, now: now + 10, expiresAt: stack.times.expiresAt,
  })).rejects.toThrow(/key lineage has no active key for new writes/)
  const oldStillReadable = await restoreStoredArchiveRecord({
    record: sealedA.record, lineage: revokedB.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })
  expect(oldStillReadable.plaintext).toEqual(oldPlain)
  const revokedA = await revokeFixtureLineageLog(stack.authority, revokedB.log, {
    keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
  })
  await expect(restoreStoredArchiveRecord({
    record: sealedA.record, lineage: revokedA.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })).rejects.toThrow(/key envelope key lineage is revoked/)

  // Re-signing a key A envelope to claim key B's lineage digest still fails AAD unwrap (no fallback).
  const digestB = custodyDigest(rotated.newRecord)
  const claimedB = await resignKeyEnvelope(stack.authority, sealedA.envelope, copy => {
    copy.keyID = KEY_FIXTURE_IDS.keyB
    copy.lineageDigest = digestB
    copy.lineageRevision = 2
  })
  await expect(decryptArchiveEnvelope({
    archiveCiphertext: sealedA.archiveCiphertext, envelope: claimedB, lineage: rotated.log,
    trustAnchors: stack.trustAnchors, expected: scope, now,
    unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })).rejects.toThrow(/recovery key or wrapped data key failed authentication/)

  // Mismatched keyID with key A lineage digest fails against key B history.
  const mismatchedKey = await resignKeyEnvelope(stack.authority, sealedA.envelope, copy => {
    copy.keyID = KEY_FIXTURE_IDS.keyB
    copy.lineageRevision = 2
  })
  await expectEnvelopeRefusal(stack, sealedA.record, {
    envelope: mismatchedKey, lineage: rotated.log,
  }, /key envelope lineage digest differs/)

  const expired = await createSealedArchiveRecord(stack, {
    plaintext: enc.encode("expires soon"), expiresAt: KEY_FIXTURE_TIMES.envelopeIssuedAt + 1000,
    archiveID: "archive-synthetic-expired",
  })
  await expectEnvelopeRefusal(stack, expired.record, { lineage: stack.lineage }, /key envelope is expired/)
  const future = await stack.authority.sealNewArchive({
    plaintext: enc.encode("future envelope"), scope, lineage: stack.lineage,
    trustAnchors: stack.trustAnchors, now: now + 1000, expiresAt: now + 5000,
  })
  const futureRecord = {
    ...sealedA.record, archiveCiphertext: encodeBase64(future.archiveCiphertext), envelope: future.envelope,
  }
  await expectEnvelopeRefusal(stack, futureRecord, { lineage: stack.lineage }, /key envelope is not yet valid/)
  await expectEnvelopeRefusal(stack, sealedA.record, { envelope: tamperSignature(sealedA.envelope) }, /signature is invalid/)
  await expectEnvelopeRefusal(stack, sealedA.record, {
    lineage: { ...rotated.log, records: rotated.log.records.filter(item => !(item.keyID === KEY_FIXTURE_IDS.keyA && item.state === "active")) },
  }, /key lineage must begin with an active registration/)
})

test("T5 old legacy archive and new envelope archive restore exact payloads with authenticated references", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-t5-" })
  const legacyPlain = new Uint8Array([0, 1, 2, 250, 255, ...enc.encode("legacy T5 payload marker")])
  const legacy = await buildLegacyArchiveFixture({ authority: stack.authority, plaintext: legacyPlain })
  const legacyRestored = await restoreLegacyArchive({
    archiveCiphertext: legacy.archiveCiphertext, mapping: legacy.mapping, lineage: legacy.lineageLog,
    trustAnchors: stack.trustAnchors, expected: scope, now, legacyMaster: legacy.legacyMaster,
  })
  expect(legacyRestored.plaintext).toEqual(legacyPlain)
  expect(legacyRestored.originalScope.workspaceID).toBe(legacy.workspaceID)
  expect(legacyRestored.originalScope.keyRef).toBe(legacy.mapping.originalScope.keyRef)

  const newPlain = new Uint8Array([255, 0, 7, ...enc.encode("new envelope T5 payload marker")])
  const sealed = await createSealedArchiveRecord(stack, { plaintext: newPlain })
  const newRestored = await restoreStoredArchiveRecord({
    record: sealed.record, lineage: stack.lineage, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })
  expect(newRestored.plaintext).toEqual(newPlain)
  expect(newRestored.archiveDigest).toBe(sealed.envelope.archive.sha256)
  expect(newRestored.lineageState).toBe("active")
  expect(newRestored.lineageRevision).toBe(1)
  expect(sealed.envelope.lineageDigest).toBe(custodyDigest(stack.lineageRecord))
  expect(dec.decode(sealed.archiveCiphertext)).not.toContain("new envelope T5 payload marker")
  expect(dec.decode(legacy.archiveCiphertext)).not.toContain("legacy T5 payload marker")
  await expect(restoreStoredArchiveRecord({
    record: sealed.record, lineage: stack.lineage, trustAnchors: stack.trustAnchors,
    expected: { ...scope, workspaceID: "13131313-1313-4313-8313-131313131313" }, now,
    unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })).rejects.toThrow(/key envelope scope differs from expected scope/)
  await expect(restoreStoredArchiveRecord({
    record: sealed.record, lineage: stack.lineage, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
    archiveCiphertext: sealed.archiveCiphertext.slice(0, -1),
  })).rejects.toThrow(/archive length differs from key envelope|archive digest differs from key envelope/)
  // Archive record validation refuses ciphertext/envelope descriptor mismatch before destination writes.
  const tamperedRecord = {
    ...sealed.record, archiveCiphertext: encodeBase64(sealed.archiveCiphertext.slice(0, -1)),
  }
  const destination = memoryArchiveDestination()
  await expect(restoreStoredArchiveRecord({
    record: tamperedRecord, lineage: stack.lineage, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey, destination,
  })).rejects.toThrow(/envelope archive record ciphertext differs/)
  expectZeroDestination(destination)
})

test("T6 incompatible envelope or mapping refuses before destination activation with store bytes unchanged", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-t6-" })
  const sealed = await createSealedArchiveRecord(stack, { plaintext: enc.encode("T6 protected payload") })
  const archiveStore = await openArchiveStore(stack.archiveRoot)
  await archiveStore.seedActiveRecordForTest(sealed.record)
  const storeBefore = await readFile(archiveStore.file)
  const journalBefore = await stat(archiveStore.journalFile).catch(() => null)
  expect(journalBefore).toBeNull()
  const destination = memoryArchiveDestination()
  const scenarios = [
    [{ expected: { ...scope, ledgerScope: "ledger-other" } }, /key envelope scope differs/],
    [{
      envelope: await resignKeyEnvelope(stack.authority, sealed.envelope, copy => { copy.keyID = "archive-key-unknown" }),
    }, /key envelope keyID is not present/],
    [{
      envelope: await resignKeyEnvelope(stack.authority, sealed.envelope, copy => { copy.lineageDigest = "a".repeat(64) }),
    }, /key envelope lineage digest differs/],
    [{
      envelope: await resignKeyEnvelope(stack.authority, sealed.envelope, copy => { copy.lineageRevision = 7 }),
    }, /key envelope lineage revision differs/],
    [{
      envelope: await resignKeyEnvelope(stack.authority, sealed.envelope, copy => { copy.archive.sha256 = "b".repeat(64) }),
    }, /archive digest differs from key envelope/],
  ]
  for (const [overrides, pattern] of scenarios) {
    await expect(restoreStoredArchiveRecord({
      record: sealed.record, lineage: stack.lineage, trustAnchors: stack.trustAnchors,
      expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
      ...overrides, destination,
    })).rejects.toThrow(pattern)
    expectZeroDestination(destination)
    expect(await readFile(archiveStore.file)).toEqual(storeBefore)
    expect(archiveStore.readJournal()).toBeNull()
    expect(archiveStore.read().store.head).toEqual([{
      archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 1,
      archiveDigest: sealed.envelope.archive.sha256,
      envelopeDigest: custodyDigest(sealed.envelope),
    }])
  }
})

test("T7 separate recovery-key custody: A export/envelope holds only wrapped key and B unwraps from its own file", async () => {
  const dataMarkerText = "DATAKEY_MARKER_T7_ALPHA"
  const recoveryMarkerText = "RECOVERY_MARKER_T7_BETA"
  const dataKeyBytes = (() => {
    const bytes = new Uint8Array(32)
    bytes.set(enc.encode(dataMarkerText))
    return bytes
  })()
  const recoveryKeyBytes = (() => {
    const bytes = new Uint8Array(32)
    bytes.set(enc.encode(recoveryMarkerText))
    return bytes
  })()
  const base = await createEnvelopeStack(roots, {
    prefix: "ke-t7-", recoveryKeyBytes,
  })
  const recoveryStat = await stat(base.recoveryPath)
  expect(recoveryStat.mode & 0o077).toBe(0)
  expect(base.recoveryRoot).not.toBe(base.archiveRoot)
  expect(base.recoveryRoot).not.toBe(base.lineageRoot)
  const recoveryFileText = await readFile(base.recoveryPath, "utf8")
  expect(recoveryFileText).toContain(encodeBase64(recoveryKeyBytes))
  const summary = base.recoveryCustody.summary()
  expect(summary.kind).toBe("synthetic-fixture-recovery-key")
  expect(JSON.stringify(summary)).not.toContain(recoveryMarkerText)
  expect(JSON.stringify(summary)).not.toContain(encodeBase64(recoveryKeyBytes))
  expect(typeof base.wrapPort.wrapDataKey).toBe("function")
  expect(base.wrapPort.unwrapDataKey).toBeUndefined()
  expect(typeof base.authority.unwrapDataKey).toBe("undefined")
  expect(Object.keys(base.authority).sort()).toEqual([
    "registerRootLineage", "revokeLineageRecord", "rotateLineageRecords", "sealNewArchive",
    "signEnvelopeRecord", "signLegacyMappingRecord",
  ])
  const sealed = await base.authority.sealNewArchive({
    plaintext: enc.encode("T7 separate custody payload"), scope, lineage: base.lineage,
    trustAnchors: base.trustAnchors, now: base.times.envelopeIssuedAt,
    expiresAt: base.times.expiresAt, dataKeyBytes,
  })
  const exportJson = JSON.stringify({
    archiveCiphertext: encodeBase64(sealed.archiveCiphertext), envelope: sealed.envelope,
  })
  expect(exportJson).not.toContain(dataMarkerText)
  expect(exportJson).not.toContain(encodeBase64(dataKeyBytes))
  expect(exportJson).not.toContain(recoveryMarkerText)
  expect(exportJson).not.toContain(encodeBase64(recoveryKeyBytes))
  expect(Object.hasOwn(sealed, "dataKey")).toBe(false)
  expect(sealed.envelope.wrap.algorithm).toBe("AES-GCM")
  expect(sealed.envelope.wrap.ciphertext).not.toBe(encodeBase64(dataKeyBytes))

  const bCustody = await openRecoveryKeyCustody(base.recoveryPath)
  const restored = await decryptArchiveEnvelope({
    archiveCiphertext: sealed.archiveCiphertext, envelope: sealed.envelope, lineage: base.lineage,
    trustAnchors: base.trustAnchors, expected: scope, now, unwrapDataKey: bCustody.unwrapDataKey,
  })
  expect(dec.decode(restored.plaintext)).toBe("T7 separate custody payload")
  const wrongPath = join(base.verifierRoot, "wrong-recovery.key")
  writeSyntheticRecoveryKeyFile(wrongPath, new Uint8Array(32).fill(7))
  const wrongCustody = await openRecoveryKeyCustody(wrongPath)
  await expect(decryptArchiveEnvelope({
    archiveCiphertext: sealed.archiveCiphertext, envelope: sealed.envelope, lineage: base.lineage,
    trustAnchors: base.trustAnchors, expected: scope, now, unwrapDataKey: wrongCustody.unwrapDataKey,
  })).rejects.toThrow(/recovery key or wrapped data key failed authentication/)
  await expect(openRecoveryKeyCustody(join(base.verifierRoot, "absent.key"))).rejects.toThrow(/recovery key file is unavailable or unsafe/)
})

test("T8 protected path refuses missing/wrong/revoked keys and plaintext archives with no plaintext fallback", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-t8-" })
  const sealed = await createSealedArchiveRecord(stack, { plaintext: enc.encode("T8 protected payload") })
  expect(plaintextArchivesAllowed({ ALLOW_PLAINTEXT_ARCHIVES: "1" })).toBe(true)
  expect(encryptionRequired({})).toBe(true)
  expect(plaintextArchivesAllowed({ ALLOW_PLAINTEXT_ARCHIVES: "1", VAULT_MASTER_KEY: "aa" })).toBe(false)
  const destination = memoryArchiveDestination()
  await expect(restoreStoredArchiveRecord({
    record: sealed.record, lineage: stack.lineage, trustAnchors: stack.trustAnchors,
    expected: scope, now, destination,
  })).rejects.toThrow(/recovery key unwrap capability is required/)
  expectZeroDestination(destination)
  await expect(restoreStoredArchiveRecord({
    record: sealed.record, lineage: { ...stack.lineage, records: [] }, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey, destination,
  })).rejects.toThrow(/key lineage log records are invalid/)
  expectZeroDestination(destination)
  await expect(restoreArchiveEnvelope({
    archiveCiphertext: sealed.archiveCiphertext, envelope: { ...sealed.envelope, version: 2 },
    lineage: stack.lineage, trustAnchors: stack.trustAnchors, expected: scope, now,
    unwrapDataKey: stack.recoveryCustody.unwrapDataKey, destination,
  })).rejects.toThrow(/key envelope version is unsupported/)
  expectZeroDestination(destination)

  // A signed legacy mapping that points at plaintext bytes is not ABO1 and refuses without fallback.
  const plain = enc.encode("plaintext-not-an-abo1-archive-T8")
  const legacy = await buildLegacyArchiveFixture({
    authority: stack.authority, plaintext: enc.encode("legacy reference payload"),
  })
  const plainMappingBody = clone(legacy.mapping)
  delete plainMappingBody.signature
  const plainMapping = await stack.authority.signLegacyMappingRecord({
    ...plainMappingBody,
    target: {
      kind: "archive-abo1",
      archive: { format: "ABO1", version: 1, byteLength: plain.byteLength, sha256: bytesDigest(plain) },
    },
  })
  await expect(restoreLegacyArchive({
    archiveCiphertext: plain, mapping: plainMapping, lineage: legacy.lineageLog,
    trustAnchors: stack.trustAnchors, expected: scope, now,
    legacyMaster: legacy.legacyMaster, destination,
  })).rejects.toThrow(/legacy archive ciphertext failed authentication/)
  expectZeroDestination(destination)
  const noMappingDestination = memoryArchiveDestination()
  await expect(restoreLegacyArchive({
    archiveCiphertext: legacy.archiveCiphertext, mapping: undefined, lineage: legacy.lineageLog,
    trustAnchors: stack.trustAnchors, expected: scope, now,
    legacyMaster: legacy.legacyMaster, destination: noMappingDestination,
  })).rejects.toThrow(/legacy key mapping is malformed/)
  expectZeroDestination(noMappingDestination)
  const revoked = await revokeFixtureLineageLog(stack.authority, stack.lineage, {
    keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
  })
  const revokedDestination = memoryArchiveDestination()
  await expect(restoreStoredArchiveRecord({
    record: sealed.record, lineage: revoked.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
    destination: revokedDestination,
  })).rejects.toThrow(/revoked/)
  expectZeroDestination(revokedDestination)
  // HEAD/backup bytes stay identical on refusal when a store-backed record is present.
  const archiveStore = await openArchiveStore(stack.archiveRoot)
  await archiveStore.seedActiveRecordForTest(sealed.record)
  const before = await readFile(archiveStore.file)
  await expect(restoreStoredArchiveRecord({
    record: sealed.record, lineage: revoked.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey, destination,
  })).rejects.toThrow(/revoked/)
  expect(await readFile(archiveStore.file)).toEqual(before)
  expectZeroDestination(destination)
  expect(KEY_ENVELOPE_ALGORITHMS.archiveEncryption).toBe("ABO1-AES-256-GCM")
  expect(KEY_ENVELOPE_SIGNATURE_TYPES.envelope).toBeTypeOf("string")
  expect(canonicalCustodyJson(scope)).toContain(scope.tenantID)
  expect(validateKeyEnvelope(sealed.envelope).version).toBe(1)
  expect(KEY_ENVELOPE_SYNTHETIC_LABEL).toBe(FIXTURE_LABEL)
})
