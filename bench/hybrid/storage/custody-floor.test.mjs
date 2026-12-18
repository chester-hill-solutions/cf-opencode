import { afterAll, beforeAll, expect, test } from "bun:test"
import { readFile, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exportWorkspaceObjects } from "./backup.mjs"
import { restoreFrozenWorkspace } from "./cold-restore.mjs"
import {
  CUSTODY_SYNTHETIC_LABEL, admitCustodyWriterOperation, openFloorHeadStore, verifyAndRestoreCustody, verifyCustody,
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
  await expectRefusal(cuts.a, {
    trustAnchors: { ...FIXTURE_TRUST_ANCHORS, floorSignerSPKI: FIXTURE_TRUST_ANCHORS.mappingSignerSPKI },
  }, /floor record signature is invalid/)
  await expectRefusal(cuts.a, { now: FIXTURE_TIMES.expiresAt }, /floor record is expired/)

  const expiredAuthorization = await buildFixtureCut({
    variant: "A",
    authorizationIssuedAt: FIXTURE_TIMES.now - 1000,
    authorizationExpiresAt: FIXTURE_TIMES.now - 100,
  })
  await expectRefusal(expiredAuthorization, {}, /authorization or tenant mapping is expired/)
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
    trustAnchors: { ...FIXTURE_TRUST_ANCHORS, operatorAuthorizerSPKI: FIXTURE_TRUST_ANCHORS.mappingSignerSPKI },
  }, /restore authorization signature is invalid/)
  await expectRefusal(cuts.a, {
    trustAnchors: { ...FIXTURE_TRUST_ANCHORS, mappingSignerSPKI: FIXTURE_TRUST_ANCHORS.floorSignerSPKI },
  }, /tenant mapping signature is invalid/)
  await expectRefusal(cuts.a, {
    trustAnchors: { ...FIXTURE_TRUST_ANCHORS, keyAuthoritySPKI: FIXTURE_TRUST_ANCHORS.floorSignerSPKI },
  }, /key lineage signature is invalid/)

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
