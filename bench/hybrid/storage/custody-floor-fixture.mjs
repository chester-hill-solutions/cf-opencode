// Deterministic synthetic custody-floor fixtures for tests only. No independent custody claim.
import { createHash } from "node:crypto"
import { encryptBytes } from "../../../src/archive-crypto.ts"
import { exportWorkspaceObjects, readWorkspaceCheckpoint } from "./backup.mjs"
import {
  CUSTODY_FORMATS, CUSTODY_SIGNATURE_TYPES, canonicalCustodyJson, custodyDigest,
} from "./custody-floor.mjs"
import { keyLineageAlgorithmFor, signCustodyRecord } from "./custody-floor-schema.mjs"
import { createWorkspace } from "./workspace.mjs"

export const FIXTURE_IDS = Object.freeze({
  tenantID: "11111111-1111-4111-8111-111111111111",
  workspaceID: "22222222-2222-4222-8222-222222222222",
  ledgerScope: "ledger-synthetic-alpha",
  archiveNamespace: "custody/synthetic/tenant-alpha/workspace-alpha",
  accountID: "account-synthetic-1",
  principalID: "principal-synthetic-1",
  agentID: "agent-synthetic-1",
  conversationID: "conversation-synthetic-1",
  keyID: "archive-key-synthetic-a",
  mappingID: "44444444-4444-4444-8444-444444444444",
  freezeReceiptA: "55555555-5555-4555-8555-555555555555",
  freezeReceiptB: "55555555-5555-4555-8555-555555555556",
  authorizationA: "66666666-6666-4666-8666-666666666666",
  authorizationB: "66666666-6666-4666-8666-666666666667",
  deletionID: "77777777-7777-4777-8777-777777777777",
  receipt1: "88888888-8888-4888-8888-888888888888",
  receipt2: "99999999-9999-4999-8999-999999999999",
  stoppedWriter: "aaaaaaaa-1111-4111-8111-111111111111",
  revisionA: "bbbbbbbb-1111-4111-8111-111111111111",
  revisionB: "cccccccc-2222-4222-8222-222222222222",
})
export const FIXTURE_TIMES = Object.freeze({
  mappingIssuedAt: 1_764_999_000_000,
  mappingExpiresAt: 1_765_100_000_000,
  authorizationIssuedAt: 1_765_000_000_000,
  authorizationExpiresAt: 1_765_100_000_000,
  issuedAt: 1_765_000_000_000,
  expiresAt: 1_765_100_000_000,
  retentionExpiresAt: 1_766_000_000_000,
  now: 1_765_050_000_000,
})
export const FIXTURE_ARCHIVE_KEY_BASE64 = Buffer.alloc(32, 0x5a).toString("base64")

export const FIXTURE_SIGNING_KEYS = Object.freeze({
  floor: {
    privatePem: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0y06l20FxN/AgzB3
tt2XX3lpk5JYDO3cbizup/Ragx+hRANCAAQfr0ptAGkC+GsxuamIABlc4iIlXcwX
T+NhiXd4LR7FgdmTQOhro8C8ezPEoOUUe4ngl1FbH2CvyUZ7QYd6bdzN
-----END PRIVATE KEY-----`,
    publicPem: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEH69KbQBpAvhrMbmpiAAZXOIiJV3M
F0/jYYl3eC0exYHZk0Doa6PAvHszxKDlFHuJ4JdRWx9gr8lGe0GHem3czQ==
-----END PUBLIC KEY-----`,
  },
  mapping: {
    privatePem: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgbM9yE0XQmSskI+0e
97tuv1vOyN6m/CzvApqnW1dfBiihRANCAARKmmiR4fdUNEIWc14e2BuLnfhVnscc
Z3UQEEVHD0XAw8oE5Yr5a30p00ccRz2PkXUZKslVM0hYFcWNItdIRyKP
-----END PRIVATE KEY-----`,
    publicPem: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAESppokeH3VDRCFnNeHtgbi534VZ7H
HGd1EBBFRw9FwMPKBOWK+Wt9KdNHHEc9j5F1GSrJVTNIWBXFjSLXSEcijw==
-----END PUBLIC KEY-----`,
  },
  keyAuthority: {
    privatePem: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgbqvXUNVvUr5QfAFf
8Ns56PHo4BPmxWIyfjBfYzK5z32hRANCAAQpGM6LBAAt9z8Ha3QoFfwbvUepSexu
8jYsTQXf3PvFcRGbKgEjJTqh5r9hIYZzI3nAKG3fCLlYnOaTs/xPPEnv
-----END PRIVATE KEY-----`,
    publicPem: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEKRjOiwQALfc/B2t0KBX8G71HqUns
bvI2LE0F39z7xXERmyoBIyU6oea/YSGGcyN5wCht3wi5WJzmk7P8TzxJ7w==
-----END PUBLIC KEY-----`,
  },
  operatorAuthorizer: {
    privatePem: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgrzrAfpBL2+wglvZf
j9avEvxwpunCcznH/r11CFO1DnihRANCAARWqq93mvp+Ndrs7p4p94UUCQ4/Og6v
JRj/N+pZHwVs4ch6SvHOpn9UONxD6lCzRpNr3V4X2TiRLxlDiFl0JXCl
-----END PRIVATE KEY-----`,
    publicPem: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVqqvd5r6fjXa7O6eKfeFFAkOPzoO
ryUY/zfqWR8FbOHIekrxzqZ/VDjcQ+pQs0aTa91eF9k4kS8ZQ4hZdCVwpQ==
-----END PUBLIC KEY-----`,
  },
})
export const FIXTURE_TRUST_ANCHORS = Object.freeze({
  floorSignerSPKI: FIXTURE_SIGNING_KEYS.floor.publicPem,
  mappingSignerSPKI: FIXTURE_SIGNING_KEYS.mapping.publicPem,
  keyAuthoritySPKI: FIXTURE_SIGNING_KEYS.keyAuthority.publicPem,
  operatorAuthorizerSPKI: FIXTURE_SIGNING_KEYS.operatorAuthorizer.publicPem,
})

export function memoryCustodyApi() {
  const objects = new Map()
  let etagID = 0
  let writes = 0
  let creates = 0
  return {
    objects,
    async create() {
      creates++
      if (objects.size) throw new Error("destination is not empty")
    },
    async put(key, data, options = {}) {
      writes++
      const existing = objects.get(key)
      if (options.ifNoneMatch === "*" && existing) throw new Error("precondition failed")
      if (options.ifMatch !== undefined && existing?.etag !== options.ifMatch) throw new Error("precondition failed")
      const row = { data: new Uint8Array(data), etag: `e${++etagID}`, contentType: options.contentType, metadata: options.metadata ?? {} }
      objects.set(key, row)
      return { etag: row.etag }
    },
    async get(key) {
      const row = objects.get(key)
      if (!row) throw Object.assign(new Error(`not found: ${key}`), { status: 404 })
      return { data: new Uint8Array(row.data), etag: row.etag, contentType: row.contentType, metadata: row.metadata }
    },
    async list(cursor) {
      const keys = [...objects.keys()].sort()
      const offset = cursor === undefined ? 0 : Number(cursor)
      const page = keys.slice(offset, offset + 3)
      const next = offset + page.length
      return { keys: page, ...(next < keys.length ? { truncated: true, next: String(next) } : { truncated: false }) }
    },
    writeCount: () => writes,
    createCount: () => creates,
  }
}

export async function importFixtureArchiveKey(base64 = FIXTURE_ARCHIVE_KEY_BASE64, keyID = FIXTURE_IDS.keyID) {
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
  const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"])
  return { keyID, key }
}

export async function signRecord(payload, privatePem, headerType) {
  return signCustodyRecord(payload, privatePem, headerType)
}

function base64(bytes) {
  return Buffer.from(bytes).toString("base64")
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function partCount(name, part) {
  if (name === "checkpoints") return part.snapshot.objects.length
  if (name === "conversationState") return part.conversations.length
  if (name === "ledger") return part.receipts.length + part.deletions.length + part.holds.length + part.unknowns.length
  if (name === "settings") return part.entries.length
  return 1
}

function manifestParts(parts) {
  return ["checkpoints", "conversationState", "identity", "keyReferences", "ledger", "settings"].map(name => ({
    name, count: partCount(name, parts[name]), sha256: custodyDigest(parts[name]),
  }))
}

function buildPayloadParts({ variant, snapshot, mapping, keyLineage, ledger }) {
  return {
    checkpoints: { snapshot },
    conversationState: {
      conversations: [{
        conversationID: FIXTURE_IDS.conversationID,
        title: `Synthetic custody fixture ${variant}`,
        messages: [{ role: "user", text: "synthetic request" }, { role: "assistant", text: "synthetic reply" }],
      }],
    },
    identity: {
      tenantID: FIXTURE_IDS.tenantID,
      workspaceID: FIXTURE_IDS.workspaceID,
      ledgerScope: FIXTURE_IDS.ledgerScope,
      principalID: mapping.principalID,
      accountID: mapping.accountID,
      agentID: mapping.agentID,
      conversationID: mapping.conversationID,
    },
    keyReferences: {
      keyID: FIXTURE_IDS.keyID,
      archiveNamespace: FIXTURE_IDS.archiveNamespace,
      keyLineageDigest: custodyDigest(keyLineage),
    },
    ledger,
    settings: { entries: [{ key: "mode", value: `synthetic-${variant}` }] },
  }
}

export async function buildFixtureCut(options = {}) {
  const variant = options.variant ?? "A"
  const sequence = options.sequence ?? 1
  const generation = options.generation ?? sequence
  const isB = variant === "B"
  const revisionID = options.revisionID ?? (isB ? FIXTURE_IDS.revisionB : FIXTURE_IDS.revisionA)
  const workspaceData = options.workspaceData ?? (isB ? "cut B\n" : "cut A\n")
  const ledgerHighWater = options.ledgerHighWater ?? (isB ? 2 : 1)
  const receiptIDs = options.receiptIDs ?? (isB ? [FIXTURE_IDS.receipt1, FIXTURE_IDS.receipt2] : [FIXTURE_IDS.receipt1])
  const deletionInventory = options.deletionInventory ?? (isB ? [{
    deletionID: FIXTURE_IDS.deletionID,
    target: "ledger-operation-deleted-synthetic",
    deletedAt: FIXTURE_TIMES.issuedAt - 3000,
  }] : [])
  const archiveReceiptIDs = options.archiveReceiptIDs ?? receiptIDs
  const archiveDeletions = options.archiveDeletions ?? deletionInventory
  const archiveRetentionExpiresAt = options.archiveRetentionExpiresAt ?? FIXTURE_TIMES.retentionExpiresAt
  const archiveLedgerHighWater = options.archiveLedgerHighWater ?? ledgerHighWater
  const previousFloorDigest = options.previousFloorDigest ?? null
  const lineageState = options.lineageState ?? "active"
  const mappingKeyID = options.mappingKeyID ?? FIXTURE_IDS.keyID
  const floorIssuedAt = options.issuedAt ?? FIXTURE_TIMES.issuedAt
  const freezeIssuedAt = options.freezeIssuedAt ?? FIXTURE_TIMES.issuedAt - 1000
  const stopCheckedAt = options.stopCheckedAt ?? FIXTURE_TIMES.issuedAt - 2000
  const lineageIssuedAt = options.lineageIssuedAt ?? FIXTURE_TIMES.issuedAt - 20000
  const archiveKey = await importFixtureArchiveKey(options.archiveKeyBase64, options.archiveKeyID ?? FIXTURE_IDS.keyID)
  const api = memoryCustodyApi()
  const created = await createWorkspace(api, [{ path: "state.txt", data: workspaceData }], revisionID)
  if (created.status !== "committed") throw new Error("synthetic workspace fixture did not commit")
  const observedCheckpoint = await readWorkspaceCheckpoint(api, FIXTURE_IDS.workspaceID)
  const checkpoint = options.checkpointShaOverride
    ? { ...observedCheckpoint, sha256: options.checkpointShaOverride }
    : observedCheckpoint
  const snapshot = await exportWorkspaceObjects(api, observedCheckpoint.revisionID, FIXTURE_IDS.workspaceID)

  const mappingPayload = {
    format: CUSTODY_FORMATS.tenantMapping, version: 1, mappingID: FIXTURE_IDS.mappingID,
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID, ledgerScope: FIXTURE_IDS.ledgerScope,
    accountID: FIXTURE_IDS.accountID, principalID: FIXTURE_IDS.principalID, agentID: FIXTURE_IDS.agentID,
    conversationID: FIXTURE_IDS.conversationID, archiveNamespace: FIXTURE_IDS.archiveNamespace,
    keyID: mappingKeyID, issuedAt: options.mappingIssuedAt ?? FIXTURE_TIMES.mappingIssuedAt,
    expiresAt: options.mappingExpiresAt ?? FIXTURE_TIMES.mappingExpiresAt,
  }
  const mapping = await signRecord(mappingPayload, FIXTURE_SIGNING_KEYS.mapping.privatePem, CUSTODY_SIGNATURE_TYPES.mapping)
  const lineagePurpose = options.lineagePurpose ?? "archive-encryption"
  const lineageAlgorithm = keyLineageAlgorithmFor(lineagePurpose)
  if (!lineageAlgorithm) throw new Error("synthetic fixture lineage purpose is unsupported")
  const lineagePayload = {
    format: CUSTODY_FORMATS.keyLineage, version: 1, keyID: FIXTURE_IDS.keyID,
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID, ledgerScope: FIXTURE_IDS.ledgerScope,
    purpose: lineagePurpose, algorithm: lineageAlgorithm, state: lineageState,
    supersedes: null, revokedAt: lineageState === "revoked" ? FIXTURE_TIMES.issuedAt - 100 : null,
    issuedAt: lineageIssuedAt,
  }
  const keyLineage = await signRecord(lineagePayload, FIXTURE_SIGNING_KEYS.keyAuthority.privatePem, CUSTODY_SIGNATURE_TYPES.lineage)

  const cut = {
    format: CUSTODY_FORMATS.cut, version: 1, tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID,
    ledgerScope: FIXTURE_IDS.ledgerScope, generation, revisionID, checkpointSHA256: checkpoint.sha256,
  }
  const stopEvidence = {
    format: CUSTODY_FORMATS.stopEvidence, version: 1, generation,
    checkedAt: stopCheckedAt,
    stoppedWriters: options.emptyStoppedWriters ? [] : [{
      writerID: FIXTURE_IDS.stoppedWriter,
      fence: options.stoppedWriterFence ?? generation,
      evidenceSHA256: custodyDigest({
        synthetic: true, writerID: FIXTURE_IDS.stoppedWriter, fence: options.stoppedWriterFence ?? generation,
      }),
    }],
  }
  const freezeReceipt = {
    format: CUSTODY_FORMATS.freezeReceipt, version: 1,
    receiptID: isB ? FIXTURE_IDS.freezeReceiptB : FIXTURE_IDS.freezeReceiptA,
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID, ledgerScope: FIXTURE_IDS.ledgerScope,
    cutDigest: custodyDigest(cut), generation, writerStoppedGeneration: generation,
    stopEvidence, stopEvidenceDigest: custodyDigest(stopEvidence), issuedAt: freezeIssuedAt,
  }
  const ledger = {
    ledgerHighWater: archiveLedgerHighWater,
    retentionExpiresAt: archiveRetentionExpiresAt,
    receipts: archiveReceiptIDs.map((receiptID, index) => ({
      receiptID, operationID: `op-receipt-${index + 1}`, status: "acknowledged",
      acknowledgedAt: FIXTURE_TIMES.issuedAt + index * 1000,
    })),
    deletions: archiveDeletions.map(item => ({ ...item })),
    holds: [{
      operationID: "op-held-synthetic-1", status: "held", heldAt: FIXTURE_TIMES.issuedAt - 5000,
      reason: "synthetic hold awaiting independent receipt",
    }],
    unknowns: [{
      operationID: "op-unknown-synthetic-1", status: "unknown", detectedAt: FIXTURE_TIMES.issuedAt - 4000,
      kind: "synthetic-unclassified",
    }],
  }
  const parts = buildPayloadParts({ variant, snapshot, mapping, keyLineage, ledger })
  const payload = { format: CUSTODY_FORMATS.payload, version: 1, cut, checkpoint, parts }
  const manifestEntries = manifestParts(parts).map(entry =>
    entry.name === options.corruptPartName ? { ...entry, sha256: "0".repeat(64) } : entry)
  const plaintext = new TextEncoder().encode(canonicalCustodyJson(payload))
  const ciphertext = await encryptBytes(plaintext, archiveKey.key)
  const manifest = {
    format: CUSTODY_FORMATS.manifest, version: 1,
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID, ledgerScope: FIXTURE_IDS.ledgerScope,
    archiveNamespace: FIXTURE_IDS.archiveNamespace, keyID: FIXTURE_IDS.keyID,
    keyLineageDigest: custodyDigest(keyLineage), cutDigest: custodyDigest(cut), checkpoint,
    expiry: {
      issuedAt: floorIssuedAt,
      expiresAt: options.expiresAt ?? FIXTURE_TIMES.expiresAt,
      retentionExpiresAt: FIXTURE_TIMES.retentionExpiresAt,
    },
    archive: { format: "ABO1", version: 1, byteLength: ciphertext.byteLength, sha256: sha256(ciphertext) },
    parts: manifestEntries,
  }
  const envelope = { format: CUSTODY_FORMATS.envelope, version: 1, manifest, ciphertext: base64(ciphertext) }
  const bounds = {
    ledgerHighWater, receiptBound: receiptIDs.length, deletionBound: deletionInventory.length,
    retentionExpiresAt: FIXTURE_TIMES.retentionExpiresAt,
  }
  const floorPayload = {
    format: CUSTODY_FORMATS.floor, version: 1, sequence, previousFloorDigest,
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID, ledgerScope: FIXTURE_IDS.ledgerScope,
    tenantMappingID: mapping.mappingID, tenantMappingDigest: custodyDigest(mapping),
    keyID: FIXTURE_IDS.keyID, keyLineageDigest: custodyDigest(keyLineage), cut, cutDigest: custodyDigest(cut),
    checkpoint, archiveDigest: manifest.archive.sha256, manifestDigest: custodyDigest(manifest),
    freezeReceiptDigest: custodyDigest(freezeReceipt), freezeGeneration: generation,
    stopEvidenceDigest: freezeReceipt.stopEvidenceDigest, bounds, deletionInventory, acknowledgedReceiptIDs: receiptIDs,
    issuedAt: floorIssuedAt,
    expiresAt: options.expiresAt ?? FIXTURE_TIMES.expiresAt,
  }
  const floor = await signRecord(floorPayload, FIXTURE_SIGNING_KEYS.floor.privatePem, CUSTODY_SIGNATURE_TYPES.floor)
  const authorizationPayload = {
    format: CUSTODY_FORMATS.authorization, version: 1,
    authorizationID: isB ? FIXTURE_IDS.authorizationB : FIXTURE_IDS.authorizationA,
    tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID, ledgerScope: FIXTURE_IDS.ledgerScope,
    archiveNamespace: FIXTURE_IDS.archiveNamespace, principalID: options.authorizationPrincipalID ?? FIXTURE_IDS.principalID,
    keyID: FIXTURE_IDS.keyID, archiveDigest: manifest.archive.sha256, manifestDigest: custodyDigest(manifest),
    floorSequence: floor.sequence, floorDigest: custodyDigest(floor),
    issuedAt: options.authorizationIssuedAt ?? FIXTURE_TIMES.authorizationIssuedAt,
    expiresAt: options.authorizationExpiresAt ?? FIXTURE_TIMES.authorizationExpiresAt,
  }
  const authorization = await signRecord(authorizationPayload, FIXTURE_SIGNING_KEYS.operatorAuthorizer.privatePem, CUSTODY_SIGNATURE_TYPES.authorization)
  return {
    variant, envelope, floor, freezeReceipt, mapping, keyLineage, authorization,
    archiveKey, rawArchiveKeyBase64: FIXTURE_ARCHIVE_KEY_BASE64, checkpoint, snapshot,
    floorDigest: custodyDigest(floor),
    expected: {
      tenantID: FIXTURE_IDS.tenantID, workspaceID: FIXTURE_IDS.workspaceID,
      ledgerScope: FIXTURE_IDS.ledgerScope, archiveNamespace: FIXTURE_IDS.archiveNamespace,
    },
    trustAnchors: FIXTURE_TRUST_ANCHORS,
    now: FIXTURE_TIMES.now,
  }
}

export async function buildTwoCutFixture() {
  const a = await buildFixtureCut({ variant: "A", sequence: 1, generation: 1 })
  const b = await buildFixtureCut({ variant: "B", sequence: 2, generation: 2, previousFloorDigest: a.floorDigest })
  return { a, b }
}

export function verificationInput(fixture, overrides = {}) {
  return {
    envelope: fixture.envelope,
    floor: fixture.floor,
    freezeReceipt: fixture.freezeReceipt,
    mapping: fixture.mapping,
    keyLineage: fixture.keyLineage,
    authorization: fixture.authorization,
    trustAnchors: fixture.trustAnchors,
    archiveKey: fixture.archiveKey,
    expected: fixture.expected,
    now: fixture.now,
    ...overrides,
  }
}
