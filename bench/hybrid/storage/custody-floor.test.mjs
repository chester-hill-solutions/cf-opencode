import { afterAll, beforeAll, expect, test } from "bun:test"
import { readdir, readFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exportWorkspaceObjects } from "./backup.mjs"
import { restoreFrozenWorkspace } from "./cold-restore.mjs"
import {
  CUSTODY_FORMATS, CUSTODY_SYNTHETIC_LABEL, admitCustodyWriterOperation, custodyDigest, openFloorHeadStore,
  verifyAndRestoreCustody, verifyCustody,
} from "./custody-floor.mjs"
import {
  FIXTURE_ARCHIVE_KEY_BASE64, FIXTURE_IDS, FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS, buildFixtureCut,
  buildTwoCutFixture, importFixtureArchiveKey, memoryCustodyApi, verificationInput,
} from "./custody-floor-fixture.mjs"
import { workspacePhase } from "./workspace-api.mjs"
import { readWorkspaceHead, readWorkspaceWriters } from "./workspace.mjs"

let cuts
const tempRoots = []
const clone = value => structuredClone(value)
const tamperSignature = record => {
  const copy = clone(record)
  // Change a middle character so changed base64 bits are significant (the
  // final character's low padding bits are ignored by decoding).
  const index = Math.floor(copy.signature.length / 2)
  const current = copy.signature[index]
  copy.signature = `${copy.signature.slice(0, index)}${current === "A" ? "B" : "A"}${copy.signature.slice(index + 1)}`
  return copy
}

async function newHeadDir() {
  const dir = await mkdtemp(join(tmpdir(), "custody-floor-"))
  tempRoots.push(dir)
  return dir
}

async function expectRefusal(fixture, overrides, pattern, options = {}) {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  const destination = memoryCustodyApi()
  const trustOnFirstUse = options.trustOnFirstUse ?? true
  const input = verificationInput(fixture, { ...overrides, headStore, trustOnFirstUse })
  await expect(verifyAndRestoreCustody({ ...input, destination })).rejects.toThrow(pattern)
  expect(destination.createCount()).toBe(0)
  expect(destination.writeCount()).toBe(0)
  expect(destination.objects.size).toBe(0)
  await expect(stat(join(dir, "floor-head.json"))).rejects.toThrow()
  return dir
}

async function expectHeadRefusal(headStore, dir, fixture, overrides, pattern) {
  const headPath = join(dir, "floor-head.json")
  const before = await readFile(headPath, "utf8")
  const destination = memoryCustodyApi()
  await expect(verifyAndRestoreCustody({
    ...verificationInput(fixture, { headStore, ...overrides }), destination,
  })).rejects.toThrow(pattern)
  expect(destination.createCount()).toBe(0)
  expect(destination.writeCount()).toBe(0)
  expect(destination.objects.size).toBe(0)
  expect(await readFile(headPath, "utf8")).toBe(before)
}

beforeAll(async () => { cuts = await buildTwoCutFixture() })

afterAll(async () => {
  await Promise.all(tempRoots.map(dir => rm(dir, { recursive: true, force: true })))
})

test("latest floor B refuses replay of A archive and floor before create, put or head change", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  await verifyCustody(verificationInput(cuts.a, { headStore, trustOnFirstUse: true }))
  await verifyCustody(verificationInput(cuts.b, { headStore, trustOnFirstUse: false }))
  await expectHeadRefusal(headStore, dir, cuts.a, {}, /stale floor replay or joint rollback/)
  const replayB = await verifyCustody(verificationInput(cuts.b, { headStore }))
  expect(replayB.status).toBe("verified")
  expect(replayB.synthetic).toBe(true)
  expect(replayB.label).toBe(CUSTODY_SYNTHETIC_LABEL)
  expect(replayB.headUpdated).toBe(false)

  const wrongChain = await buildFixtureCut({ variant: "B", sequence: 2, generation: 2, previousFloorDigest: "0".repeat(64) })
  const chainDir = await newHeadDir()
  const chainHead = openFloorHeadStore(chainDir)
  await verifyCustody(verificationInput(cuts.a, { headStore: chainHead, trustOnFirstUse: true }))
  await expectHeadRefusal(chainHead, chainDir, wrongChain, {}, /floor chain does not link to verifier head/)

  const gap = await buildFixtureCut({ variant: "B", sequence: 3, generation: 3, previousFloorDigest: cuts.a.floorDigest })
  const gapDir = await newHeadDir()
  const gapHead = openFloorHeadStore(gapDir)
  await verifyCustody(verificationInput(cuts.a, { headStore: gapHead, trustOnFirstUse: true }))
  await expectHeadRefusal(gapHead, gapDir, gap, {}, /floor sequence is not monotonic/)
})

test("signature, trust root, expiry, chain-root and first-use failures refuse with zero writes", async () => {
  await expectRefusal(cuts.a, {}, /trust-on-first-use/, { trustOnFirstUse: false })
  await expectRefusal(cuts.b, {}, /floor chain does not start at sequence 1/)
  const badSignature = clone(cuts.a.floor)
  badSignature.issuedAt += 1
  await expectRefusal(cuts.a, { floor: badSignature }, /floor record signature (?:is invalid|does not cover)/)
  await expectRefusal(cuts.a, { floor: tamperSignature(cuts.a.floor) }, /floor record signature is invalid/)
  await expectRefusal(cuts.a, { now: FIXTURE_TIMES.expiresAt }, /floor record is expired/)

  const expiredAuthorization = await buildFixtureCut({
    variant: "A",
    authorizationIssuedAt: FIXTURE_TIMES.now - 1000,
    authorizationExpiresAt: FIXTURE_TIMES.now - 100,
  })
  await expectRefusal(expiredAuthorization, {}, /authorization or tenant mapping is expired/)
})

test("vault-purpose lineage record is refused by archive custody verification with zero writes", async () => {
  const vaultPurpose = await buildFixtureCut({
    variant: "A", lineagePurpose: "vault-credential-encryption",
  })
  await expectRefusal(vaultPurpose, {}, /key lineage purpose differs from required purpose/)
})

test("wrong tenant, workspace, namespace, key ID, key material, schema and tamper refuse with zero writes", async () => {
  for (const expected of [
    { ...cuts.a.expected, tenantID: "12121212-1212-4212-8212-121212121212" },
    { ...cuts.a.expected, workspaceID: "13131313-1313-4313-8313-131313131313" },
    { ...cuts.a.expected, ledgerScope: "ledger-synthetic-other" },
  ]) {
    await expectRefusal(cuts.a, { expected }, /tenant, workspace or ledger scope differs/)
  }
  await expectRefusal(cuts.a, { expected: { ...cuts.a.expected, archiveNamespace: "custody/synthetic/other" } }, /archive namespace differs/)
  await expectRefusal(cuts.a, { archiveKey: { ...cuts.a.archiveKey, keyID: "archive-key-synthetic-other" } }, /archive key ID differs/)
  const wrongKey = await importFixtureArchiveKey(Buffer.alloc(32, 0x5b).toString("base64"))
  await expectRefusal(cuts.a, { archiveKey: wrongKey }, /archive key or ciphertext failed authentication/)

  for (const [build, pattern] of [
    [() => ({ ...clone(cuts.a.envelope), version: 2 }), /custody envelope version is unsupported/],
    [() => {
      const envelope = clone(cuts.a.envelope); envelope.manifest.version = 2; return envelope
    }, /archive manifest version is unsupported/],
    [() => ({ ...clone(cuts.a.envelope), extra: true }), /missing or unknown fields/],
    [() => {
      const envelope = clone(cuts.a.envelope); envelope.manifest.parts = envelope.manifest.parts.slice(0, 5); return envelope
    }, /manifest export parts are incomplete/],
    [() => {
      const envelope = clone(cuts.a.envelope); envelope.manifest.checkpoint.sha256 = "0".repeat(64); return envelope
    }, /archive manifest digest differs from floor/],
    [() => {
      const envelope = clone(cuts.a.envelope); envelope.manifest.archive.sha256 = "0".repeat(64); return envelope
    }, /archive digest differs from manifest/],
    [() => {
      const envelope = clone(cuts.a.envelope); envelope.ciphertext = envelope.ciphertext.slice(0, -4) + "AAAA"; return envelope
    }, /archive digest differs from manifest|archive length differs/],
  ]) {
    await expectRefusal(cuts.a, { envelope: build() }, pattern)
  }
  const badFloor = clone(cuts.a.floor); badFloor.version = 2
  await expectRefusal(cuts.a, { floor: badFloor }, /floor record version is unsupported/)

  const wrongPrincipal = await buildFixtureCut({ variant: "A", authorizationPrincipalID: "principal-synthetic-other" })
  await expectRefusal(wrongPrincipal, {}, /restore authorization principal differs from tenant mapping/)
  const corruptPart = await buildFixtureCut({ variant: "A", corruptPartName: "ledger" })
  await expectRefusal(corruptPart, {}, /export part ledger differs from the signed manifest/)
  const wrongCheckpoint = await buildFixtureCut({ variant: "A", checkpointShaOverride: "0".repeat(64) })
  await expectRefusal(wrongCheckpoint, {}, /workspace snapshot verification failed:.*workspace digest differs/)
})

test("freeze receipt, writer-stopped generation, stop evidence and old-generation receipts refuse", async () => {
  await expectRefusal(cuts.a, { freezeReceipt: undefined }, /freeze receipt is malformed/)
  await expectRefusal(cuts.a, {
    freezeReceipt: { ...cuts.a.freezeReceipt, cutDigest: "0".repeat(64) },
  }, /freeze receipt scope or cut differs/)
  const noStopEvidence = clone(cuts.a.freezeReceipt)
  delete noStopEvidence.stopEvidence
  await expectRefusal(cuts.a, { freezeReceipt: noStopEvidence }, /stop evidence is malformed|missing or unknown fields/)
  await expectRefusal(cuts.a, {
    freezeReceipt: { ...cuts.a.freezeReceipt, stopEvidenceDigest: "0".repeat(64) },
  }, /stop evidence digest differs/)
  await expectRefusal(cuts.b, {
    freezeReceipt: { ...cuts.b.freezeReceipt, writerStoppedGeneration: 1 },
  }, /freeze or writer-stopped generation is stale or mismatched/)

  const oldWrite = admitCustodyWriterOperation(cuts.b.floor.cut, cuts.b.freezeReceipt, {
    generation: 1, operationID: "op-old-write", kind: "write",
  })
  expect(oldWrite.admitted).toBe(false)
  expect(oldWrite.reason).toMatch(/old writer generation refused/)
  const oldReceipt = admitCustodyWriterOperation(cuts.b.floor.cut, cuts.b.freezeReceipt, {
    generation: 1, operationID: "op-old-receipt", kind: "receipt",
  })
  expect(oldReceipt.admitted).toBe(false)
  const currentWrite = admitCustodyWriterOperation(cuts.b.floor.cut, cuts.b.freezeReceipt, {
    generation: 2, operationID: "op-current", kind: "write",
  })
  expect(currentWrite.admitted).toBe(true)
})

test("restore preserves held and unknown work, exact round-trip and no restored writer or grant state", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  await verifyCustody(verificationInput(cuts.a, { headStore, trustOnFirstUse: true }))
  const destination = memoryCustodyApi()
  const result = await verifyAndRestoreCustody({
    ...verificationInput(cuts.b, { headStore }), destination,
  })
  expect(result.status).toBe("verified")
  expect(result.reconciliation.holds).toEqual([{
    operationID: "op-held-synthetic-1", status: "held",
    heldAt: FIXTURE_TIMES.issuedAt - 5000, reason: "synthetic hold awaiting independent receipt",
  }])
  expect(result.reconciliation.unknowns).toEqual([{
    operationID: "op-unknown-synthetic-1", status: "unknown",
    detectedAt: FIXTURE_TIMES.issuedAt - 4000, kind: "synthetic-unclassified",
  }])
  expect(result.reconciliation.missingAcknowledgedReceipts).toEqual([])
  expect(result.restored.restoredObjects).toBe(cuts.b.snapshot.objects.length)
  expect(await readWorkspaceHead(destination)).toEqual({ revisionID: FIXTURE_IDS.revisionB })
  const writers = await readWorkspaceWriters(destination)
  expect(writers.owner).toBeNull()
  expect(writers.queue).toEqual([])
  const roundTrip = await exportWorkspaceObjects(destination, FIXTURE_IDS.revisionB, FIXTURE_IDS.workspaceID)
  expect(roundTrip).toEqual(cuts.b.snapshot)
})

test("custody restore reconciliation returns unresolved holds and unknowns without fabricating receipts or rewriting the destination", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  await verifyCustody(verificationInput(cuts.a, { headStore, trustOnFirstUse: true }))
  const destination = memoryCustodyApi()
  const result = await verifyAndRestoreCustody({
    ...verificationInput(cuts.b, { headStore }), destination,
  })
  const held = {
    operationID: "op-held-synthetic-1", status: "held",
    heldAt: FIXTURE_TIMES.issuedAt - 5000, reason: "synthetic hold awaiting independent receipt",
  }
  const unknown = {
    operationID: "op-unknown-synthetic-1", status: "unknown",
    detectedAt: FIXTURE_TIMES.issuedAt - 4000, kind: "synthetic-unclassified",
  }
  expect(result.reconciliation.holds).toEqual([held])
  expect(result.reconciliation.unknowns).toEqual([unknown])
  expect(result.reconciliation.holds[0]).toEqual(held)
  expect(result.reconciliation.unknowns[0]).toEqual(unknown)
  expect(result.reconciliation.acknowledgedReceipts).toEqual([FIXTURE_IDS.receipt1, FIXTURE_IDS.receipt2])
  expect(result.reconciliation.acknowledgedReceipts).not.toContain(held.operationID)
  expect(result.reconciliation.acknowledgedReceipts).not.toContain(unknown.operationID)
  expect(result.bounds.receiptBound).toBe(2)
  expect(result.restored.restoredObjects).toBe(cuts.b.snapshot.objects.length)
  expect(result.restored.restoredBytes).toBe(
    cuts.b.snapshot.objects.reduce((sum, object) => sum + Buffer.from(object.data, "base64").byteLength, 0),
  )
  expect(destination.createCount()).toBe(1)
  expect(destination.writeCount()).toBe(cuts.b.snapshot.objects.length)
  expect([...destination.objects.keys()].sort()).toEqual(cuts.b.snapshot.objects.map(object => object.key).sort())
  expect(await readWorkspaceHead(destination)).toEqual({ revisionID: FIXTURE_IDS.revisionB })
  const writers = await readWorkspaceWriters(destination)
  expect(writers.owner).toBeNull()
  expect(writers.queue).toEqual([])

  // Fixture-level reconciliation and no-write behavior only: repeated verification
  // and resumed restore return the same holds/unknowns without adding destination writes.
  const writesBefore = destination.writeCount()
  const verifiedAgain = await verifyCustody(verificationInput(cuts.b, { headStore }))
  expect(verifiedAgain.reconciliation).toEqual(result.reconciliation)
  expect(verifiedAgain.bounds.receiptBound).toBe(2)
  expect(destination.writeCount()).toBe(writesBefore)
  const resumed = await verifyAndRestoreCustody({
    ...verificationInput(cuts.b, { headStore }), destination, resume: true,
  })
  expect(resumed.reconciliation.holds).toEqual([held])
  expect(resumed.reconciliation.unknowns).toEqual([unknown])
  expect(resumed.reconciliation.acknowledgedReceipts).toEqual([FIXTURE_IDS.receipt1, FIXTURE_IDS.receipt2])
  expect(destination.writeCount()).toBe(writesBefore)
  expect(destination.objects.size).toBe(cuts.b.snapshot.objects.length)
})

test("deletion omission, expiry omission, ledger regression and receipt bounds refuse; missing receipts stay visible", async () => {
  const deletion = {
    deletionID: FIXTURE_IDS.deletionID, target: "ledger-operation-deleted-synthetic",
    deletedAt: FIXTURE_TIMES.issuedAt - 3000,
  }
  const omittedDeletion = await buildFixtureCut({
    variant: "B", sequence: 1, generation: 1, revisionID: "d1d1d1d1-1111-4111-8111-111111111111",
    workspaceData: "cut B deletion\n", receiptIDs: [FIXTURE_IDS.receipt1], ledgerHighWater: 1,
    deletionInventory: [deletion], archiveDeletions: [],
  })
  await expectRefusal(omittedDeletion, {}, /deletion inventory does not cover the signed floor/)

  const omittedExpiry = await buildFixtureCut({
    variant: "A", archiveRetentionExpiresAt: FIXTURE_TIMES.retentionExpiresAt - 1000,
  })
  await expectRefusal(omittedExpiry, {}, /archive retention or expiry bound is omitted or differs/)

  const ledgerRegression = await buildFixtureCut({
    variant: "B", sequence: 1, generation: 1, revisionID: "d2d2d2d2-2222-4222-8222-222222222222",
    workspaceData: "cut B ledger\n", receiptIDs: [FIXTURE_IDS.receipt1], ledgerHighWater: 2,
    archiveLedgerHighWater: 1,
  })
  await expectRefusal(ledgerRegression, {}, /archive ledger bound regression against floor/)

  const extraReceipt = await buildFixtureCut({
    variant: "A", archiveReceiptIDs: [FIXTURE_IDS.receipt1, FIXTURE_IDS.receipt2],
  })
  await expectRefusal(extraReceipt, {}, /archive acknowledges a receipt not covered by floor bound/)

  const missingReceipt = await buildFixtureCut({
    variant: "B", sequence: 1, generation: 1, revisionID: "d3d3d3d3-3333-4333-8333-333333333333",
    workspaceData: "cut B partial\n", receiptIDs: [FIXTURE_IDS.receipt1, FIXTURE_IDS.receipt2],
    archiveReceiptIDs: [FIXTURE_IDS.receipt1], ledgerHighWater: 2,
  })
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  const destination = memoryCustodyApi()
  const result = await verifyAndRestoreCustody({
    ...verificationInput(missingReceipt, { headStore, trustOnFirstUse: true }), destination,
  })
  expect(result.reconciliation.acknowledgedReceipts).toEqual([FIXTURE_IDS.receipt1])
  expect(result.reconciliation.missingAcknowledgedReceipts).toEqual([FIXTURE_IDS.receipt2])
  expect(result.reconciliation.holds[0].status).toBe("held")
  expect(result.reconciliation.unknowns[0].status).toBe("unknown")
  expect([...destination.objects.keys()].every(key => key.startsWith("workspace/"))).toBe(true)

  const regressionDir = await newHeadDir()
  const regressionHead = openFloorHeadStore(regressionDir)
  await verifyCustody(verificationInput(cuts.a, { headStore: regressionHead, trustOnFirstUse: true }))
  await verifyCustody(verificationInput(cuts.b, { headStore: regressionHead }))
  const lower = await buildFixtureCut({
    variant: "C", sequence: 3, generation: 3, previousFloorDigest: cuts.b.floorDigest,
    revisionID: "d4d4d4d4-4444-4444-8444-444444444444", workspaceData: "cut C\n",
    receiptIDs: [FIXTURE_IDS.receipt1], deletionInventory: [], ledgerHighWater: 1,
  })
  await expectHeadRefusal(regressionHead, regressionDir, lower, {}, /floor record bound regression/)
})

test("key material stays separate, trust anchors stay distinct and verifier has no network or Cloudflare surface", async () => {
  const serialized = JSON.stringify({
    envelope: cuts.a.envelope, floor: cuts.a.floor, freezeReceipt: cuts.a.freezeReceipt,
    mapping: cuts.a.mapping, keyLineage: cuts.a.keyLineage, authorization: cuts.a.authorization,
  })
  expect(serialized).not.toContain(FIXTURE_ARCHIVE_KEY_BASE64)
  expect(serialized).not.toContain(Buffer.alloc(32, 0x5a).toString("hex"))

  const revoked = await buildFixtureCut({ variant: "A", lineageState: "revoked" })
  await expectRefusal(revoked, {}, /archive key lineage is not active/)
  const wrongKeyId = await buildFixtureCut({ variant: "A", mappingKeyID: "archive-key-synthetic-other" })
  await expectRefusal(wrongKeyId, {}, /key ID differs across mapping, lineage, manifest and authorization/)
  await expectRefusal(cuts.a, {
    trustAnchors: { ...FIXTURE_TRUST_ANCHORS, mappingSignerSPKI: FIXTURE_TRUST_ANCHORS.floorSignerSPKI },
  }, /trust anchors must be distinct across roles/)
  await expectRefusal(cuts.a, {
    trustAnchors: { ...FIXTURE_TRUST_ANCHORS, operatorAuthorizerSPKI: FIXTURE_TRUST_ANCHORS.keyAuthoritySPKI },
  }, /trust anchors must be distinct across roles/)
  await expectRefusal(cuts.a, { mapping: tamperSignature(cuts.a.mapping) }, /tenant mapping signature is invalid/)
  await expectRefusal(cuts.a, { keyLineage: tamperSignature(cuts.a.keyLineage) }, /key lineage signature is invalid/)
  await expectRefusal(cuts.a, { authorization: tamperSignature(cuts.a.authorization) }, /restore authorization signature is invalid/)

  const coreSource = await readFile(new URL("./custody-floor.mjs", import.meta.url), "utf8")
  const cliSource = await readFile(new URL("./custody-floor-cli.mjs", import.meta.url), "utf8")
  for (const source of [coreSource, cliSource]) {
    expect(source).not.toMatch(/from\s+["'][^"']*(?:cloudflare|wrangler)|cloudflare:workers|\bfetch\s*\(/i)
    expect(source).not.toMatch(/process\.env/)
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error("network denied") }
  try {
    const dir = await newHeadDir()
    const headStore = openFloorHeadStore(dir)
    const result = await verifyCustody(verificationInput(cuts.a, { headStore, trustOnFirstUse: true }))
    expect(result.status).toBe("verified")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("interrupted staging leaves no head and one retry resumes without duplicate keys", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  const destination = memoryCustodyApi()
  let puts = 0
  const interrupted = {
    ...destination,
    put: async (...args) => {
      if (++puts === 2) throw new Error("interrupted before head")
      return destination.put(...args)
    },
  }
  const input = verificationInput(cuts.a, { headStore, trustOnFirstUse: true })
  await expect(verifyAndRestoreCustody({ ...input, destination: interrupted })).rejects.toThrow(/interrupted before head/)
  expect(destination.objects.has("workspace/head")).toBe(false)
  expect(destination.createCount()).toBe(1)
  expect(destination.writeCount()).toBe(1)
  expect(destination.objects.size).toBe(1)

  const started = Date.now()
  const resumed = await verifyAndRestoreCustody({ ...input, destination, resume: true })
  expect(Date.now() - started).toBeLessThan(5000)
  expect(resumed.headUpdated).toBe(false)
  expect(resumed.restored.resumedObjects).toBe(1)
  expect(resumed.restored.restoredObjects).toBe(cuts.a.snapshot.objects.length)
  expect(destination.createCount()).toBe(1)
  expect(destination.writeCount()).toBe(cuts.a.snapshot.objects.length)
  expect(destination.objects.size).toBe(cuts.a.snapshot.objects.length)
  expect(await readWorkspaceHead(destination)).toEqual({ revisionID: FIXTURE_IDS.revisionA })
  expect(await exportWorkspaceObjects(destination, FIXTURE_IDS.revisionA, FIXTURE_IDS.workspaceID)).toEqual(cuts.a.snapshot)
  const writers = await readWorkspaceWriters(destination)
  expect(writers.owner).toBeNull()
  expect(writers.queue).toEqual([])

  const again = await verifyAndRestoreCustody({ ...input, destination, resume: true })
  expect(again.restored.resumedObjects).toBe(cuts.a.snapshot.objects.length)
  expect(destination.writeCount()).toBe(cuts.a.snapshot.objects.length)
})

test("verifier head persists deletion and receipt inventories and refuses same-bound replacement", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  await verifyCustody(verificationInput(cuts.a, { headStore, trustOnFirstUse: true }))
  await verifyCustody(verificationInput(cuts.b, { headStore }))
  const originalDeletion = cuts.b.floor.deletionInventory[0]
  const replacementDeletion = {
    deletionID: "d5d5d5d5-5555-4555-8555-555555555555",
    target: "ledger-operation-replaced-synthetic",
    deletedAt: FIXTURE_TIMES.issuedAt - 2000,
  }
  const common = {
    sequence: 3, generation: 3, previousFloorDigest: cuts.b.floorDigest, ledgerHighWater: 3,
    receiptIDs: cuts.b.floor.acknowledgedReceiptIDs,
  }
  const replacedDeletion = await buildFixtureCut({
    ...common, variant: "D", revisionID: "d6d6d6d6-6666-4666-8666-666666666666",
    workspaceData: "cut D replacement\n", deletionInventory: [replacementDeletion],
  })
  await expectHeadRefusal(headStore, dir, replacedDeletion, {}, /deletion inventory drops or replaces a prior entry/)

  const replacementReceipt = "abababab-1111-4111-8111-111111111111"
  const replacedReceipt = await buildFixtureCut({
    ...common, variant: "E", revisionID: "d7d7d7d7-7777-4777-8777-777777777777",
    workspaceData: "cut E replacement\n", receiptIDs: [FIXTURE_IDS.receipt1, replacementReceipt],
    deletionInventory: cuts.b.floor.deletionInventory,
  })
  await expectHeadRefusal(headStore, dir, replacedReceipt, {}, /acknowledged receipt inventory drops or replaces a prior ID/)

  const superset = await buildFixtureCut({
    ...common, variant: "F", revisionID: "d8d8d8d8-8888-4888-8888-888888888888",
    workspaceData: "cut F superset\n", deletionInventory: [originalDeletion, replacementDeletion],
    receiptIDs: [FIXTURE_IDS.receipt1, FIXTURE_IDS.receipt2, replacementReceipt],
  })
  const accepted = await verifyCustody(verificationInput(superset, { headStore }))
  expect(accepted.status).toBe("verified")
  expect(accepted.floorSequence).toBe(3)
  expect(accepted.headUpdated).toBe(true)
  const head = JSON.parse(await readFile(join(dir, "floor-head.json"), "utf8"))
  expect(head.entries.map(entry => entry.sequence)).toEqual([1, 2, 3])
  expect(head.entries[2].deletionInventory.map(entry => entry.deletionID)).toEqual([
    FIXTURE_IDS.deletionID, replacementDeletion.deletionID,
  ])
  expect(head.entries[2].acknowledgedReceiptIDs).toEqual([
    FIXTURE_IDS.receipt1, FIXTURE_IDS.receipt2, replacementReceipt,
  ])
})

test("external head pin refuses truncated or replaced head while unpinned rollback stays documented boundary", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  await verifyCustody(verificationInput(cuts.a, { headStore, trustOnFirstUse: true }))
  await verifyCustody(verificationInput(cuts.b, { headStore }))
  const headPath = join(dir, "floor-head.json")
  const fullHead = JSON.parse(await readFile(headPath, "utf8"))
  expect(fullHead.entries.length).toBe(2)
  const [entryA, entryB] = fullHead.entries
  const pinB = { expectedHeadSequence: entryB.sequence, expectedHeadDigest: custodyDigest(entryB) }
  const pinnedReplay = await verifyCustody(verificationInput(cuts.b, { headStore, ...pinB }))
  expect(pinnedReplay.status).toBe("verified")
  expect(pinnedReplay.headUpdated).toBe(false)
  await expectRefusal(cuts.a, { expectedHeadSequence: 2 }, /external head pin requires both/)
  await expectRefusal(cuts.a, { expectedHeadDigest: pinB.expectedHeadDigest }, /external head pin requires both/)

  await writeFile(headPath, `${JSON.stringify({ format: fullHead.format, version: fullHead.version, entries: [entryA] })}\n`)
  const truncatedBytes = await readFile(headPath, "utf8")
  const unpinnedDestination = memoryCustodyApi()
  const unpinned = await verifyAndRestoreCustody({
    ...verificationInput(cuts.a, { headStore }), destination: unpinnedDestination,
  })
  expect(unpinned.status).toBe("verified")
  expect(unpinned.floorSequence).toBe(1)
  expect(unpinnedDestination.objects.size).toBeGreaterThan(0)

  const pinnedDestination = memoryCustodyApi()
  await expect(verifyAndRestoreCustody({
    ...verificationInput(cuts.a, { headStore, ...pinB }), destination: pinnedDestination,
  })).rejects.toThrow(/does not match the external pin/)
  expect(pinnedDestination.createCount()).toBe(0)
  expect(pinnedDestination.writeCount()).toBe(0)
  expect(await readFile(headPath, "utf8")).toBe(truncatedBytes)

  const replacement = { ...entryA, acceptedAt: entryA.acceptedAt + 1 }
  await writeFile(headPath, `${JSON.stringify({ format: fullHead.format, version: fullHead.version, entries: [replacement] })}\n`)
  const replacedDestination = memoryCustodyApi()
  await expect(verifyAndRestoreCustody({
    ...verificationInput(cuts.a, { headStore, ...pinB }), destination: replacedDestination,
  })).rejects.toThrow(/does not match the external pin/)
  expect(replacedDestination.createCount()).toBe(0)
  expect(replacedDestination.writeCount()).toBe(0)
})

test("floor head lock refuses live owners and recovers stale dead-pid locks", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  const lockPath = join(dir, "floor-head.lock")
  await writeFile(lockPath, JSON.stringify({
    format: CUSTODY_FORMATS.headLock, version: 1, pid: process.pid,
    token: "lock-token-synthetic", acquiredAt: FIXTURE_TIMES.now,
  }), { mode: 0o600 })
  const blockedDestination = memoryCustodyApi()
  await expect(verifyAndRestoreCustody({
    ...verificationInput(cuts.a, { headStore, trustOnFirstUse: true }), destination: blockedDestination,
  })).rejects.toThrow(/locked by another process/)
  expect(blockedDestination.createCount()).toBe(0)
  expect(blockedDestination.writeCount()).toBe(0)
  expect(await readFile(lockPath, "utf8")).toContain("lock-token-synthetic")

  await rm(lockPath)
  await writeFile(lockPath, JSON.stringify({
    format: CUSTODY_FORMATS.headLock, version: 1, pid: 2147483647,
    token: "stale-token-synthetic", acquiredAt: FIXTURE_TIMES.now,
  }), { mode: 0o600 })
  const recovered = await verifyCustody(verificationInput(cuts.a, { headStore, trustOnFirstUse: true }))
  expect(recovered.status).toBe("verified")
  expect(recovered.headUpdated).toBe(true)
  await expect(stat(lockPath)).rejects.toThrow()
  const head = JSON.parse(await readFile(join(dir, "floor-head.json"), "utf8"))
  expect(head.entries.length).toBe(1)
})

test("head byte bound refuses overflow before replacing a readable near-bound head", async () => {
  const dir = await newHeadDir()
  const headStore = openFloorHeadStore(dir)
  const headPath = join(dir, "floor-head.json")
  const scope = {
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID, ledgerScope: FIXTURE_IDS.ledgerScope,
  }
  const deletionInventory = Array.from({ length: 64 }, (_, index) => ({
    deletionID: `d0000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
    target: "t".repeat(128),
    deletedAt: FIXTURE_TIMES.issuedAt - 1000 - index,
  }))
  const acknowledgedReceiptIDs = Array.from({ length: 64 }, (_, index) =>
    `c0000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`)
  const makeEntry = (sequence, previousFloorDigest) => ({
    tenantID: scope.tenantID, workspaceID: scope.workspaceID, ledgerScope: scope.ledgerScope,
    sequence, floorDigest: custodyDigest({ syntheticHead: sequence }),
    previousFloorDigest: sequence === 1 ? null : previousFloorDigest,
    bounds: {
      ledgerHighWater: sequence, receiptBound: 64, deletionBound: 64,
      retentionExpiresAt: FIXTURE_TIMES.retentionExpiresAt,
    },
    deletionInventory: clone(deletionInventory), acknowledgedReceiptIDs: [...acknowledgedReceiptIDs],
    acceptedAt: FIXTURE_TIMES.now + sequence,
  })
  let previousFloorDigest = null
  let accepted = 0
  let failure
  for (let sequence = 1; sequence <= 40; sequence++) {
    const entry = makeEntry(sequence, previousFloorDigest)
    let bytesBefore = null
    if (accepted > 0) bytesBefore = await readFile(headPath)
    try {
      const result = headStore.append(entry)
      expect(result.appended).toBe(true)
      expect(result.entry.sequence).toBe(sequence)
      previousFloorDigest = entry.floorDigest
      accepted += 1
    } catch (error) {
      failure = error
      expect(error.message).toMatch(/byte limit/)
      if (bytesBefore !== null) expect(await readFile(headPath)).toEqual(bytesBefore)
      break
    }
  }
  expect(failure).toBeDefined()
  expect(accepted).toBeGreaterThan(1)
  const headBytes = await readFile(headPath)
  expect(headBytes.byteLength).toBeLessThanOrEqual(256 * 1024)
  expect(headBytes.byteLength).toBeGreaterThan(200 * 1024)
  const parsed = JSON.parse(headBytes.toString("utf8"))
  expect(parsed.entries.length).toBe(accepted)
  expect(headStore.read(scope)?.sequence).toBe(accepted)
  expect(await readdir(dir)).toEqual(["floor-head.json"])
})

test("stop evidence fences and record timelines are strictly ordered", async () => {
  const staleFence = await buildFixtureCut({ variant: "A", sequence: 1, generation: 2, stoppedWriterFence: 1 })
  await expectRefusal(staleFence, {}, /stopped writer fence precedes stop evidence generation/)
  const emptyStopped = await buildFixtureCut({ variant: "A", emptyStoppedWriters: true })
  await expectRefusal(emptyStopped, {}, /stop evidence must list at least one stopped writer/)
  const futureFloor = await buildFixtureCut({ variant: "A", issuedAt: FIXTURE_TIMES.now + 1000 })
  await expectRefusal(futureFloor, {}, /floor record is not yet valid/)
  const futureLineage = await buildFixtureCut({ variant: "A", lineageIssuedAt: FIXTURE_TIMES.now + 1000 })
  await expectRefusal(futureLineage, {}, /key lineage is not yet valid/)
  const futureFreeze = await buildFixtureCut({ variant: "A", freezeIssuedAt: FIXTURE_TIMES.now + 1000 })
  await expectRefusal(futureFreeze, {}, /freeze receipt is not yet valid/)
  const futureStop = await buildFixtureCut({ variant: "A", stopCheckedAt: FIXTURE_TIMES.now + 1000 })
  await expectRefusal(futureStop, {}, /stop evidence is not yet valid/)
  const futureMapping = await buildFixtureCut({
    variant: "A", mappingIssuedAt: FIXTURE_TIMES.now + 1000, mappingExpiresAt: FIXTURE_TIMES.expiresAt,
  })
  await expectRefusal(futureMapping, {}, /tenant mapping is not yet valid/)
  const futureAuthorization = await buildFixtureCut({
    variant: "A", authorizationIssuedAt: FIXTURE_TIMES.now + 1000,
    authorizationExpiresAt: FIXTURE_TIMES.expiresAt,
  })
  await expectRefusal(futureAuthorization, {}, /restore authorization is not yet valid/)
  const lateFreeze = await buildFixtureCut({ variant: "A", freezeIssuedAt: FIXTURE_TIMES.issuedAt + 500 })
  await expectRefusal(lateFreeze, {}, /freeze receipt issued after floor record/)
  const lateStop = await buildFixtureCut({ variant: "A", stopCheckedAt: FIXTURE_TIMES.issuedAt - 500 })
  await expectRefusal(lateStop, {}, /stop evidence checked after freeze receipt/)
  const lateMapping = await buildFixtureCut({
    variant: "A", mappingIssuedAt: FIXTURE_TIMES.issuedAt + 100, mappingExpiresAt: FIXTURE_TIMES.expiresAt,
  })
  await expectRefusal(lateMapping, {}, /tenant mapping issued after floor record/)
  const earlyAuthorization = await buildFixtureCut({
    variant: "A", authorizationIssuedAt: FIXTURE_TIMES.issuedAt - 100,
    authorizationExpiresAt: FIXTURE_TIMES.expiresAt,
  })
  await expectRefusal(earlyAuthorization, {}, /restore authorization issued before floor record/)
})

test("negative boundary: A+A after B is accepted only without independent head; monotonic head refuses", async () => {
  const legacy = memoryCustodyApi()
  const host = (name, payload) => workspacePhase(legacy, name, payload)
  const currentA = {
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID,
    generation: cuts.a.floor.cut.generation, deletionBound: cuts.a.floor.bounds.deletionBound,
    receiptBound: cuts.a.floor.bounds.receiptBound,
  }
  const heldA = {
    authenticated: true, cut: { ...currentA }, writerStoppedGeneration: currentA.generation,
    checkpoint: cuts.a.checkpoint,
  }
  const archiveA = { cut: { ...currentA }, checkpoint: cuts.a.checkpoint, snapshot: cuts.a.snapshot }
  const legacyResult = await restoreFrozenWorkspace(host, archiveA, heldA, currentA)
  expect(legacyResult.restoredObjects).toBe(cuts.a.snapshot.objects.length)
  expect(legacy.objects.has("workspace/head")).toBe(true)

  const freshDir = await newHeadDir()
  const freshHead = openFloorHeadStore(freshDir)
  const freshDestination = memoryCustodyApi()
  const acceptedA = await verifyAndRestoreCustody({
    ...verificationInput(cuts.a, { headStore: freshHead, trustOnFirstUse: true }), destination: freshDestination,
  })
  expect(acceptedA.status).toBe("verified")
  expect(acceptedA.label).toBe(CUSTODY_SYNTHETIC_LABEL)
  expect(acceptedA.restored.restoredObjects).toBe(cuts.a.snapshot.objects.length)

  const dirB = await newHeadDir()
  const headB = openFloorHeadStore(dirB)
  await verifyCustody(verificationInput(cuts.a, { headStore: headB, trustOnFirstUse: true }))
  await verifyCustody(verificationInput(cuts.b, { headStore: headB }))
  await expectHeadRefusal(headB, dirB, cuts.a, {}, /stale floor replay or joint rollback/)
})
