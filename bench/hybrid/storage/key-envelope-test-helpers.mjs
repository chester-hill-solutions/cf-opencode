// Shared test helpers for the synthetic #461 key-envelope fixture slice.
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { KEY_ENVELOPE_FORMATS, encodeBase64 } from "./key-envelope.mjs"
import {
  openRecoveryKeyCustody, writeSyntheticRecoveryKeyFile, createRecoveryWrapPort,
} from "./key-envelope-recovery.mjs"
import {
  KEY_FIXTURE_IDS, KEY_FIXTURE_SCOPE, KEY_FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS,
  buildRootLineageLog, createFixtureKeyAuthority,
} from "./key-envelope-fixture.mjs"

export const clone = value => structuredClone(value)

export function tamperSignature(record) {
  const copy = clone(record)
  const index = Math.floor(copy.signature.length / 2)
  const current = copy.signature[index]
  copy.signature = `${copy.signature.slice(0, index)}${current === "A" ? "B" : "A"}${copy.signature.slice(index + 1)}`
  return copy
}

export async function newPrivateRoot(prefix, roots) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await chmod(dir, 0o700)
  roots.push(dir)
  return dir
}

export async function newPrivateSubdir(root, name) {
  const dir = join(root, name)
  await mkdir(dir, { mode: 0o700 })
  await chmod(dir, 0o700)
  return dir
}

export async function cleanupRoots(roots) {
  await Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true })))
}

export async function createEnvelopeStack(roots, options = {}) {
  const base = await newPrivateRoot(options.prefix ?? "key-envelope-", roots)
  const archiveRoot = await newPrivateSubdir(base, "archive")
  const lineageRoot = await newPrivateSubdir(base, "lineage")
  const verifierRoot = await newPrivateSubdir(base, "verifier")
  const recoveryRoot = await newPrivateSubdir(base, "recovery")
  const recoveryPath = join(recoveryRoot, "recovery.key")
  writeSyntheticRecoveryKeyFile(recoveryPath, options.recoveryKeyBytes ?? crypto.getRandomValues(new Uint8Array(32)))
  const recoveryCustody = await openRecoveryKeyCustody(recoveryPath)
  const wrapPort = createRecoveryWrapPort(recoveryCustody)
  const authority = createFixtureKeyAuthority(wrapPort.wrapDataKey, options.signingPrivatePem)
  const rootLineage = await buildRootLineageLog(authority, options.lineageOptions)
  return {
    base, archiveRoot, lineageRoot, verifierRoot, recoveryRoot, recoveryPath,
    recoveryCustody, wrapPort, authority, lineage: rootLineage.log, lineageRecord: rootLineage.record,
    trustAnchors: options.trustAnchors ?? FIXTURE_TRUST_ANCHORS,
    scope: KEY_FIXTURE_SCOPE, times: KEY_FIXTURE_TIMES,
  }
}

export async function createSealedArchiveRecord(stack, options = {}) {
  const plaintext = options.plaintext ?? new TextEncoder().encode("synthetic key-envelope payload")
  const issuedAt = options.issuedAt ?? stack.times.envelopeIssuedAt
  const expiresAt = options.expiresAt ?? stack.times.expiresAt
  const sealed = await stack.authority.sealNewArchive({
    plaintext, scope: stack.scope, lineage: options.lineageLog ?? stack.lineage,
    trustAnchors: stack.trustAnchors, now: issuedAt, expiresAt,
    ...(options.dataKeyBytes === undefined ? {} : { dataKeyBytes: options.dataKeyBytes }),
    ...(options.chunkSize === undefined ? {} : { chunkSize: options.chunkSize }),
  })
  const record = {
    format: KEY_ENVELOPE_FORMATS.archiveRecord, version: 1,
    archiveID: options.archiveID ?? KEY_FIXTURE_IDS.archiveID,
    revisionNumber: options.revisionNumber ?? 1,
    tenantID: stack.scope.tenantID, workspaceID: stack.scope.workspaceID,
    ledgerScope: stack.scope.ledgerScope, archiveNamespace: stack.scope.archiveNamespace,
    archiveCiphertext: encodeBase64(sealed.archiveCiphertext),
    envelope: sealed.envelope, activatedAt: issuedAt,
  }
  return { record, archiveCiphertext: sealed.archiveCiphertext, envelope: sealed.envelope, plaintext }
}

export async function resignKeyEnvelope(authority, envelope, mutate = () => {}) {
  const copy = clone(envelope)
  delete copy.signature
  mutate(copy)
  return authority.signEnvelopeRecord(copy)
}

export async function resignLegacyMapping(authority, mapping, mutate = () => {}) {
  const copy = clone(mapping)
  delete copy.signature
  mutate(copy)
  return authority.signLegacyMappingRecord(copy)
}
