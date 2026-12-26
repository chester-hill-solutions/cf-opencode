import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { providerCredentialCatalog } from "@chester-hill-solutions/credential-catalog"
import { credentialOperations } from "../../../src/credential-operations.ts"
import { useCredential } from "../../../src/credential-broker.ts"
import {
  KEY_ENVELOPE_SYNTHETIC_LABEL, bytesDigest, decryptStoredArchiveRecord,
  memoryArchiveDestination, restoreStoredArchiveRecord,
} from "./key-envelope.mjs"
import { openRecoveryKeyCustody, writeSyntheticRecoveryKeyFile } from "./key-envelope-recovery.mjs"
import { restoreLegacyArchive, readLegacyVaultSecret } from "./key-envelope-legacy.mjs"
import { scanForMarkerLeaks, assertNoMarkerLeaks, serializeSafeSummary } from "./key-envelope-scan.mjs"
import {
  FixtureInterruptionError, initializeKeyLineageStore, openArchiveStore, openKeyLineageStore,
  resumeArchiveRewrap, rotateKeyLineage,
} from "./key-envelope-store.mjs"
import {
  KEY_FIXTURE_SCOPE, KEY_FIXTURE_TIMES, KEY_FIXTURE_IDS, FIXTURE_SIGNING_KEYS, FIXTURE_TRUST_ANCHORS,
  buildLegacyArchiveFixture, buildLegacyVaultFixture, syntheticMarkerKeyBytes,
} from "./key-envelope-fixture.mjs"
import {
  CONTRACT_GAP_CHECKS, MISSING_CONTRACT_APIS, VAULT_0_10_1_EXPORTS, VAULT_CONTRACT_PROBE_LABEL,
  assertVaultContractGap, probeVaultContract,
} from "./vault-contract-probe.mjs"
import {
  cleanupRoots, createEnvelopeStack, createSealedArchiveRecord,
} from "./key-envelope-test-helpers.mjs"

const enc = new TextEncoder()
const CLI = new URL("./key-envelope-cli.mjs", import.meta.url).pathname
const roots = []
const scope = KEY_FIXTURE_SCOPE
const now = KEY_FIXTURE_TIMES.now

afterAll(async () => { await cleanupRoots(roots) })

function markerEntry(name, bytes) {
  const textBytes = Uint8Array.from(Array.from(bytes).filter(byte => byte !== 0))
  return [
    { name: `${name}.text`, value: new TextDecoder().decode(textBytes) },
    { name: `${name}.base64`, value: Buffer.from(bytes).toString("base64") },
    { name: `${name}.hex`, value: Buffer.from(bytes).toString("hex") },
  ]
}

test("T11 marker-secret scan covers logs, manifests, stores, errors, env/argv and child process output", async () => {
  const dataKeyMarker = "DATAKEY_MARKER_461_ALPHA"
  const recoveryMarker = "RECOVERY_MARKER_461_BETA"
  const legacyArchiveMarker = "LEGACYARCHIVE461DELTA"
  const legacyVaultMarker = "LEGACYVAULT461EPSILON"
  const credentialMarker = "CREDENTIAL_MARKER_461_ZETA"
  const payloadMarker = "PAYLOAD_MARKER_461_THETA"
  const dbPathMarker = "DBPATH_MARKER_461_IOTA"
  const dataKeyBytes = syntheticMarkerKeyBytes(dataKeyMarker)
  const recoveryKeyBytes = syntheticMarkerKeyBytes(recoveryMarker)
  const legacyArchiveMaster = Buffer.from(syntheticMarkerKeyBytes(legacyArchiveMarker)).toString("hex")
  const legacyVaultMaster = Buffer.from(syntheticMarkerKeyBytes(legacyVaultMarker)).toString("hex")
  const signingChunk = "8Ns56PHo4BPmxWIyfjBfYzK5z32h"
  expect(FIXTURE_SIGNING_KEYS.keyAuthority.privatePem).toContain(signingChunk)
  const markers = [
    ...markerEntry("dataKey", dataKeyBytes),
    ...markerEntry("recoveryKey", recoveryKeyBytes),
    { name: "legacyArchiveMaster", value: legacyArchiveMaster },
    { name: "legacyVaultMaster", value: legacyVaultMaster },
    { name: "signingPrivatePem", value: FIXTURE_SIGNING_KEYS.keyAuthority.privatePem },
    { name: "signingPrivateKeyChunk", value: signingChunk },
    { name: "credential", value: credentialMarker },
    { name: "payload", value: payloadMarker },
    { name: "databasePath", value: dbPathMarker },
  ]

  const stack = await createEnvelopeStack(roots, { prefix: "ke-t11-", recoveryKeyBytes })
  const plaintext = enc.encode(`T11 archive plaintext with ${payloadMarker} bytes`)
  const sealed = await createSealedArchiveRecord(stack, { plaintext, dataKeyBytes })
  const lineageStore = await openKeyLineageStore(stack.lineageRoot)
  await initializeKeyLineageStore({
    store: lineageStore, records: stack.lineage.records, trustAnchors: stack.trustAnchors,
    expected: scope, now,
  })
  const archiveStore = await openArchiveStore(stack.archiveRoot)
  await archiveStore.putActive(sealed.record, {
    lineageStore, trustAnchors: stack.trustAnchors, expected: scope, now,
  })
  const initial = lineageStore.read()
  await rotateKeyLineage({
    store: lineageStore, authority: stack.authority, expectedDigest: initial.digest,
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: stack.trustAnchors, expected: scope, now,
  })
  const rewrap = await resumeArchiveRewrap({
    archiveStore, lineageStore, authority: stack.authority, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: stack.times.expiresAt,
  })
  expect(rewrap.status).toBe("verified")
  const currentLineage = lineageStore.read()
  const activeRecord = archiveStore.getActive(KEY_FIXTURE_IDS.archiveID)
  const backupRecord = archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1)
  // Separate stack to produce and scan real staged and published rewrap journal files.
  const journalStack = await createEnvelopeStack(roots, { prefix: "ke-t11-journal-", recoveryKeyBytes })
  const journalLineage = await openKeyLineageStore(journalStack.lineageRoot)
  await initializeKeyLineageStore({
    store: journalLineage, records: journalStack.lineage.records, trustAnchors: journalStack.trustAnchors,
    expected: scope, now,
  })
  const journalArchive = await openArchiveStore(journalStack.archiveRoot)
  const journalStagedRecord = await createSealedArchiveRecord(journalStack, {
    plaintext: enc.encode("T11 staged journal payload"), dataKeyBytes,
    archiveID: "archive-synthetic-t11-staged",
  })
  const journalPublishedRecord = await createSealedArchiveRecord(journalStack, {
    plaintext: enc.encode("T11 published journal payload"), dataKeyBytes,
    archiveID: "archive-synthetic-t11-published",
  })
  await journalArchive.putActive(journalStagedRecord.record, {
    lineageStore: journalLineage, trustAnchors: journalStack.trustAnchors, expected: scope, now,
  })
  await journalArchive.putActive(journalPublishedRecord.record, {
    lineageStore: journalLineage, trustAnchors: journalStack.trustAnchors, expected: scope, now,
  })
  const journalInitial = journalLineage.read()
  await rotateKeyLineage({
    store: journalLineage, authority: journalStack.authority, expectedDigest: journalInitial.digest,
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: journalStack.trustAnchors, expected: scope, now,
  })
  const stagedCrash = await resumeArchiveRewrap({
    archiveStore: journalArchive, lineageStore: journalLineage, authority: journalStack.authority,
    trustAnchors: journalStack.trustAnchors, expected: scope, now,
    unwrapDataKey: journalStack.recoveryCustody.unwrapDataKey,
    archiveID: "archive-synthetic-t11-staged", envelopeExpiresAt: journalStack.times.expiresAt,
    crashHook: async window => { if (window === "after-stage-write") throw new FixtureInterruptionError(window) },
  }).catch(error => error)
  expect(stagedCrash).toBeInstanceOf(FixtureInterruptionError)
  const stagedJournalText = await readFile(journalArchive.journalFile, "utf8")
  await resumeArchiveRewrap({
    archiveStore: journalArchive, lineageStore: journalLineage, authority: journalStack.authority,
    trustAnchors: journalStack.trustAnchors, expected: scope, now,
    unwrapDataKey: journalStack.recoveryCustody.unwrapDataKey,
    archiveID: "archive-synthetic-t11-staged", envelopeExpiresAt: journalStack.times.expiresAt,
  })
  const publishedCrash = await resumeArchiveRewrap({
    archiveStore: journalArchive, lineageStore: journalLineage, authority: journalStack.authority,
    trustAnchors: journalStack.trustAnchors, expected: scope, now,
    unwrapDataKey: journalStack.recoveryCustody.unwrapDataKey,
    archiveID: "archive-synthetic-t11-published", envelopeExpiresAt: journalStack.times.expiresAt,
    crashHook: async window => { if (window === "after-publish") throw new FixtureInterruptionError(window) },
  }).catch(error => error)
  expect(publishedCrash).toBeInstanceOf(FixtureInterruptionError)
  const publishedJournalText = await readFile(journalArchive.journalFile, "utf8")
  await resumeArchiveRewrap({
    archiveStore: journalArchive, lineageStore: journalLineage, authority: journalStack.authority,
    trustAnchors: journalStack.trustAnchors, expected: scope, now,
    unwrapDataKey: journalStack.recoveryCustody.unwrapDataKey,
    archiveID: "archive-synthetic-t11-published", envelopeExpiresAt: journalStack.times.expiresAt,
  })
  const journalArchiveStoreText = await readFile(journalArchive.file, "utf8")
  const journalLineageStoreText = await readFile(journalLineage.file, "utf8")
  const restored = await decryptStoredArchiveRecord({
    record: activeRecord, lineage: currentLineage.log, trustAnchors: stack.trustAnchors,
    expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })
  expect(restored.plaintext).toEqual(plaintext)

  const legacyArchive = await buildLegacyArchiveFixture({
    authority: stack.authority, plaintext: enc.encode(`legacy archive ${payloadMarker}`),
    legacyMaster: legacyArchiveMaster,
  })
  const legacyArchiveRestored = await restoreLegacyArchive({
    archiveCiphertext: legacyArchive.archiveCiphertext, mapping: legacyArchive.mapping,
    lineage: legacyArchive.lineageLog, trustAnchors: stack.trustAnchors, expected: scope,
    now, legacyMaster: legacyArchive.legacyMaster,
  })
  const legacyVault = await buildLegacyVaultFixture({
    authority: stack.authority, legacyMaster: legacyVaultMaster, secret: credentialMarker,
    secretKey: "provider:resend:apiKey",
  })
  const vaultRead = await readLegacyVaultSecret({
    storage: legacyVault.storage, mapping: legacyVault.mapping, lineage: legacyVault.lineageLog,
    trustAnchors: stack.trustAnchors, expected: scope, now,
    legacyMaster: legacyVault.legacyMaster,
  })
  expect(vaultRead.secret).toBe(credentialMarker)
  const calls = []
  const audits = []
  const broker = {
    catalog: Object.values(providerCredentialCatalog), operations: credentialOperations,
    read: async () => vaultRead.secret,
    fetch: async (input, init) => {
      calls.push({ url: new URL(String(input)), init })
      return new Response(JSON.stringify({ key: credentialMarker, ok: true }), {
        headers: { "content-type": "application/json" },
      })
    },
    audit: event => { audits.push(event) },
  }
  const brokerResult = await useCredential({ provider: "resend", method: "GET", path: "/domains" }, broker)
  expect(brokerResult.body).not.toContain(credentialMarker)

  const errors = []
  async function captureError(promise) {
    try { await promise } catch (error) {
      errors.push({ name: error?.name, message: error?.message, stack: error?.stack })
    }
  }
  await captureError(openRecoveryKeyCustody(join(stack.verifierRoot, `missing-${dbPathMarker}.key`)))
  await captureError(restoreStoredArchiveRecord({
    record: activeRecord, lineage: currentLineage.log, trustAnchors: stack.trustAnchors,
    expected: { ...scope, ledgerScope: "ledger-wrong" }, now,
    unwrapDataKey: stack.recoveryCustody.unwrapDataKey, destination: memoryArchiveDestination(),
  }))
  await captureError(restoreLegacyArchive({
    archiveCiphertext: legacyArchive.archiveCiphertext, mapping: legacyArchive.mapping,
    lineage: legacyArchive.lineageLog, trustAnchors: stack.trustAnchors, expected: scope,
    now, legacyMaster: "ff".repeat(32), destination: memoryArchiveDestination(),
  }))
  expect(errors).toHaveLength(3)

  const verifierRoot = stack.verifierRoot
  const archivePath = join(verifierRoot, "archive.abo1")
  await writeFile(archivePath, Buffer.from(activeRecord.archiveCiphertext, "base64"))
  await writeFile(join(verifierRoot, "envelope.json"), JSON.stringify(activeRecord.envelope))
  await writeFile(join(verifierRoot, "lineage.json"), JSON.stringify(currentLineage.log))
  await writeFile(join(verifierRoot, "trust-anchors.json"), JSON.stringify(FIXTURE_TRUST_ANCHORS))
  const cliArgs = [
    CLI, "verify", "--archive", archivePath,
    "--envelope", join(verifierRoot, "envelope.json"),
    "--lineage", join(verifierRoot, "lineage.json"),
    "--trust-anchors", join(verifierRoot, "trust-anchors.json"),
    "--recovery-key", stack.recoveryPath,
    "--tenant", scope.tenantID, "--workspace", scope.workspaceID,
    "--ledger-scope", scope.ledgerScope, "--namespace", scope.archiveNamespace,
    "--now", String(now),
  ]
  const env = {}
  const accepted = spawnSync(process.execPath, cliArgs, {
    encoding: "utf8", env, cwd: verifierRoot, timeout: 15_000,
  })
  expect(accepted.status).toBe(0)
  expect(accepted.stderr).toBe("")
  const acceptedReport = JSON.parse(accepted.stdout)
  expect(acceptedReport.status).toBe("verified")
  expect(acceptedReport.synthetic).toBe(true)
  expect(acceptedReport.label).toBe(KEY_ENVELOPE_SYNTHETIC_LABEL)
  expect(acceptedReport.keyID).toBe(KEY_FIXTURE_IDS.keyB)
  expect(acceptedReport.plaintextSHA256).toBe(bytesDigest(plaintext))
  const wrongRecoveryPath = join(verifierRoot, "wrong-recovery.key")
  writeSyntheticRecoveryKeyFile(wrongRecoveryPath, new Uint8Array(32).fill(9))
  const wrongRecovery = spawnSync(process.execPath, [
    ...cliArgs.slice(0, 11), wrongRecoveryPath, ...cliArgs.slice(12),
  ], { encoding: "utf8", env, cwd: verifierRoot, timeout: 15_000 })
  expect(wrongRecovery.status).toBe(1)
  expect(JSON.parse(wrongRecovery.stdout)).toMatchObject({ status: "refused", synthetic: true })
  const missingRecovery = spawnSync(process.execPath, [
    ...cliArgs.slice(0, 11), join(verifierRoot, "absent-recovery.key"), ...cliArgs.slice(12),
  ], { encoding: "utf8", env, cwd: verifierRoot, timeout: 15_000 })
  expect(missingRecovery.status).toBe(1)
  const wrongTenant = spawnSync(process.execPath, [
    ...cliArgs.slice(0, 13), "12121212-1212-4212-8212-121212121212", ...cliArgs.slice(14),
  ], { encoding: "utf8", env, cwd: verifierRoot, timeout: 15_000 })
  expect(wrongTenant.status).toBe(1)
  const childRuns = [accepted, wrongRecovery, missingRecovery, wrongTenant]

  const lineageStoreFile = await readFile(lineageStore.file, "utf8")
  const archiveStoreFile = await readFile(archiveStore.file, "utf8")
  const safeSummary = serializeSafeSummary({
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    keyID: restored.verified.keyID, lineageState: restored.verified.lineageState,
    lineageRevision: restored.verified.lineageRevision,
    archiveDigest: restored.verified.archiveDigest, envelopeDigest: restored.verified.envelopeDigest,
    backupArchiveDigest: backupRecord.envelope.archive.sha256,
    legacyArchiveDigest: legacyArchiveRestored.archiveDigest,
  }, markers)
  const surfaces = [
    { name: "envelope", value: JSON.stringify(activeRecord.envelope) },
    { name: "backupEnvelope", value: JSON.stringify(backupRecord.envelope) },
    { name: "archiveRecord", value: activeRecord.archiveCiphertext },
    { name: "archiveCiphertextUtf8", value: new TextDecoder().decode(Buffer.from(activeRecord.archiveCiphertext, "base64")) },
    { name: "lineageStoreFile", value: lineageStoreFile },
    { name: "archiveStoreFile", value: archiveStoreFile },
    { name: "rewrapJournalStaged", value: stagedJournalText },
    { name: "rewrapJournalPublished", value: publishedJournalText },
    { name: "journalArchiveStoreFile", value: journalArchiveStoreText },
    { name: "journalLineageStoreFile", value: journalLineageStoreText },
    { name: "legacyArchiveMapping", value: JSON.stringify(legacyArchive.mapping) },
    { name: "legacyArchiveCiphertextUtf8", value: new TextDecoder().decode(legacyArchive.archiveCiphertext) },
    { name: "legacyVaultMapping", value: JSON.stringify(legacyVault.mapping) },
    { name: "legacyVaultStorage", value: JSON.stringify([...legacyVault.storage.entries]) },
    { name: "trustAnchors", value: JSON.stringify(FIXTURE_TRUST_ANCHORS) },
    { name: "recoverySummary", value: JSON.stringify(stack.recoveryCustody.summary()) },
    { name: "brokerAudit", value: JSON.stringify(audits) },
    { name: "brokerResponseBody", value: brokerResult.body },
    { name: "syntheticLogs", value: JSON.stringify([
      { event: "fixture.rewrap", status: rewrap.status, keyID: rewrap.toKeyID },
      { event: "fixture.restore", status: restored.verified.status, keyID: restored.verified.keyID },
      { event: "fixture.legacy", status: legacyArchiveRestored.status, keyID: legacyArchiveRestored.keyID },
    ]) },
    { name: "errors", value: JSON.stringify(errors.map(error => ({ name: error.name, message: error.message, stack: error.stack }))) },
    { name: "safeSummary", value: safeSummary },
    { name: "childStdout", value: childRuns.map(run => run.stdout).join("\n") },
    { name: "childStderr", value: childRuns.map(run => run.stderr).join("\n") },
    { name: "childArgv", value: cliArgs.join(" ") },
    { name: "childEnv", value: JSON.stringify(env) },
  ]
  const report = assertNoMarkerLeaks({ markers, surfaces })
  expect(report.status).toBe("clean")
  expect(report.leaks).toEqual([])
  expect(report.scannedSurfaces.length).toBe(surfaces.length)
  const rawReport = scanForMarkerLeaks({ markers, surfaces })
  expect(rawReport.status).toBe("clean")

  const leaked = scanForMarkerLeaks({
    markers,
    surfaces: [{ name: "deliberate-leak", value: `prefix ${recoveryMarker} suffix` }],
  })
  expect(leaked.status).toBe("leaked")
  expect(leaked.leaks).toEqual([{ surface: "deliberate-leak", marker: "recoveryKey.text" }])
  expect(() => assertNoMarkerLeaks({
    markers, surfaces: [{ name: "deliberate-leak", value: dbPathMarker }],
  })).toThrow(/marker secret leak detected/)
  expect(() => serializeSafeSummary({ status: "ok", dataKey: "secret" })).toThrow(/forbidden key/)
  expect(() => serializeSafeSummary({ status: "ok" }, [{ name: "x", value: "ok" }])).toThrow(/marker/)
  for (const file of [
    "key-envelope.mjs", "key-envelope-schema.mjs", "key-envelope-store.mjs", "key-envelope-legacy.mjs",
    "key-envelope-recovery.mjs", "key-envelope-scan.mjs", "key-envelope-cli.mjs", "vault-contract-probe.mjs",
    "key-envelope-fixture.mjs", "key-envelope-test-helpers.mjs",
  ]) {
    const source = await readFile(new URL(`./${file}`, import.meta.url), "utf8")
    expect(source).not.toMatch(/process\.env/)
    expect(source).not.toMatch(/\bfetch\s*\(/)
    expect(source).not.toMatch(/from\s+["'][^"']*(?:cloudflare|wrangler)|cloudflare:workers/i)
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error("network denied") }
  try {
    const offline = await decryptStoredArchiveRecord({
      record: activeRecord, lineage: currentLineage.log, trustAnchors: stack.trustAnchors,
      expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
    })
    expect(offline.plaintext).toEqual(plaintext)
  } finally {
    globalThis.fetch = originalFetch
  }
  expect(calls[0].url.toString()).toBe("https://api.resend.com/domains")
  expect(new TextDecoder().decode(legacyArchiveRestored.plaintext)).toContain(payloadMarker)
})

test("T12 upstream Vault 0.10.1 contract probe is strict about exports, key binding, and remaining gaps", async () => {
  const report = await probeVaultContract()
  expect(report.status).toBe("gap-confirmed")
  expect(report.synthetic).toBe(true)
  expect(report.label).toBe(VAULT_CONTRACT_PROBE_LABEL)
  expect(report.upstreamPackage).toBe("@chester-hill-solutions/vault")
  expect(report.upstreamVersion).toBe("0.10.1")
  expect(report.exportsMatch0101).toBe(true)
  expect(report.observedExports).toEqual(VAULT_0_10_1_EXPORTS)
  expect(report.missingExports).toEqual(MISSING_CONTRACT_APIS)
  expect(report.checks.map(check => check.name)).toEqual([...CONTRACT_GAP_CHECKS])
  expect(report.checks).toEqual([
    { name: "revision-cas-api", gap: true },
    { name: "revision-cas-storage", gap: false },
    { name: "key-name-purpose-aad", gap: false },
    { name: "lineage-revocation-api", gap: true },
    { name: "archive-envelope-api", gap: true },
  ])
  expect(assertVaultContractGap(report)).toBe(report)
  const serialized = JSON.stringify(report)
  expect(serialized).not.toContain("probe-value-bound-to-key-name")
  expect(serialized).not.toContain("probe-legacy-value")
  expect(serialized).not.toContain("probe-purpose-value")
  expect(() => assertVaultContractGap({ ...report, status: "contract-changed" }))
    .toThrow(/Upstream Vault contract changed/)
  expect(() => assertVaultContractGap({ ...report, checks: [{ name: "key-name-purpose-aad", gap: true }] }))
    .toThrow(/Upstream Vault contract changed/)
  expect(() => assertVaultContractGap({ ...report, checks: [...report.checks, { name: "unexpected", gap: false }] }))
    .toThrow(/Upstream Vault contract changed/)
  const substitutedMissing = [...MISSING_CONTRACT_APIS]
  substitutedMissing[substitutedMissing.length - 1] = "someFutureExport"
  expect(() => assertVaultContractGap({ ...report, missingExports: substitutedMissing }))
    .toThrow(/Upstream Vault contract changed/)
  const changedObserved = [...VAULT_0_10_1_EXPORTS]
  changedObserved[changedObserved.length - 1] = "someFutureExport"
  expect(() => assertVaultContractGap({ ...report, observedExports: changedObserved }))
    .toThrow(/Upstream Vault contract changed/)
  expect(() => assertVaultContractGap({ ...report, checks: report.checks.slice(0, 3) }))
    .toThrow(/Upstream Vault contract changed/)
  expect(() => assertVaultContractGap(null)).toThrow(/Upstream Vault contract changed/)
})
