// Red contract probe for upstream @chester-hill-solutions/vault gaps (#461 T12).
// The probe passes only while the documented gaps remain and key-name/AAD
// binding plus the conditional storage primitives stay present. No vendored
// package or production code is modified.
import { readFileSync } from "node:fs"
import * as vaultCore from "@chester-hill-solutions/vault/core"

export const VAULT_CONTRACT_PROBE_LABEL = "synthetic-upstream-contract-probe-vault"
export const VAULT_0_10_1_EXPORTS = Object.freeze([
  "CIPHERTEXT_VERSION", "DELEGATION_DEDUPE_WINDOW_MS", "DELEGATION_RETENTION_MS", "PILOT_LEASE_TTL_MS",
  "PILOT_MAX_USES", "PILOT_PENDING_TTL_MS", "VAULT_D1_DDL", "Vault", "VaultAccessError", "VaultError",
  "VaultFormatError", "VaultKeyError", "VaultNotFoundError", "admitDelegationLease", "approveDelegation",
  "cancelDelegation", "checkDelegationCurrent", "createCredentialOperation", "createCredentialRedactor",
  "createD1VaultStore", "createDelegationLedger", "createDelegationRequest", "createInMemoryVaultStore",
  "createKeyValueVaultStore", "createMemoryAuditSink", "createMemoryDelegationStore", "createNoopAuditSink",
  "createRedactor", "createSecretConcealer", "createSecretIntake", "createSecretPolicy", "createVault",
  "decrypt", "denyDelegation", "deriveWorkspaceKey", "effectiveLeaseState", "effectiveRequestState", "encrypt",
  "encryptForWrite", "expireDelegationRequest", "finishDelegationAttempt", "keyFingerprint", "parseCiphertext",
  "parseMasterKey", "releaseDelegationLease", "sameDelegationBinding", "secretAssociatedData",
  "snapshotDelegationBinding",
])
export const MISSING_CONTRACT_APIS = Object.freeze([
  "setSecretWithRevision", "setSecretIfRevision", "getSecretWithRevision", "reencryptSecretIfRevision",
  "readKeyLineage", "revokeKeyRevision", "rotateKeyRevision", "wrapArchiveKeyEnvelope", "unwrapArchiveKeyEnvelope",
])
export const CONTRACT_GAP_CHECKS = Object.freeze([
  "revision-cas-api", "revision-cas-storage", "key-name-purpose-aad", "lineage-revocation-api",
  "archive-envelope-api",
])

const EXPECTED_GAPS = Object.freeze({
  "revision-cas-api": true,
  "revision-cas-storage": false,
  "key-name-purpose-aad": false,
  "lineage-revocation-api": true,
  "archive-envelope-api": true,
})
const MASTER_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const MASTER_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"

function readInstalledVaultPackage() {
  const coreUrl = new URL(import.meta.resolve("@chester-hill-solutions/vault/core"))
  const packageUrl = new URL("../package.json", coreUrl)
  const parsed = JSON.parse(readFileSync(packageUrl, "utf8"))
  if (typeof parsed.name !== "string" || typeof parsed.version !== "string") {
    throw new Error("Installed Vault package metadata is malformed")
  }
  return { name: parsed.name, version: parsed.version }
}

function memoryStorage() {
  const entries = new Map()
  return {
    entries,
    async get(key) { return entries.get(key) },
    async put(key, value) { entries.set(key, value) },
    async delete(key) { return entries.delete(key) },
    async list(options) {
      const result = new Map()
      for (const [key, value] of entries) {
        if (key.startsWith(options.prefix)) result.set(key, value)
      }
      return result
    },
  }
}

async function checkKeyNameAndPurposeAad() {
  const storage = memoryStorage()
  const vault = new vaultCore.Vault(vaultCore.createKeyValueVaultStore(storage), MASTER_A)
  const marker = "probe-value-bound-to-key-name"
  await vault.setSecret("workspace-probe", "original.key", marker)
  const tuple = JSON.stringify(["vault:", "workspace-probe", "original.key"])
  const record = storage.entries.get(tuple)
  const ciphertextVersion = vaultCore.parseCiphertext(record.encryptedValue).version
  storage.entries.delete(tuple)
  storage.entries.set(JSON.stringify(["vault:", "workspace-probe", "renamed.key"]), { ...record, key: "renamed.key" })
  let readableUnderRenamedKey = false
  try {
    readableUnderRenamedKey = (await vault.getSecret("workspace-probe", "renamed.key")) === marker
  } catch {
    readableUnderRenamedKey = false
  }

  const key = await vaultCore.deriveWorkspaceKey(MASTER_A, "workspace-probe")
  const purpose = "vault-contract-probe/archive-encryption"
  const ciphertext = await vaultCore.encrypt("probe-purpose-value", key, "ref", purpose)
  const accepts = async aad => {
    try {
      return await vaultCore.decrypt(ciphertext, key, aad) === "probe-purpose-value"
    } catch {
      return false
    }
  }
  const decryptWithoutPurposeAccepted = await accepts()
  const decryptWithWrongPurposeAccepted = await accepts("vault-contract-probe/vault-secret")
  const decryptWithPurposeAccepted = await accepts(purpose)
  return {
    readableUnderRenamedKey,
    ciphertextVersion,
    decryptWithoutPurposeAccepted,
    decryptWithWrongPurposeAccepted,
    decryptWithPurposeAccepted,
    encryptArity: vaultCore.encrypt.length,
    decryptArity: vaultCore.decrypt.length,
  }
}

async function checkRevisionCas() {
  const storage = memoryStorage()
  const store = vaultCore.createKeyValueVaultStore(storage)
  const vault = new vaultCore.Vault(store, MASTER_B)
  let staleOverwriteAccepted = false
  try {
    await vault.setSecret("workspace-probe", "cas.key", "first", { expectedRevision: "rev-1" })
    await vault.setSecret("workspace-probe", "cas.key", "second", { expectedRevision: "rev-stale" })
    staleOverwriteAccepted = (await vault.getSecret("workspace-probe", "cas.key")) === "second"
  } catch {
    staleOverwriteAccepted = false
  }
  const conditionalStore = vaultCore.createKeyValueVaultStore(storage, undefined, "serialized")
  const row = ["workspace-probe", "cas.key"]
  const observed = await conditionalStore.get(...row)
  const conditionalStoreAvailable = observed !== null &&
    await conditionalStore.insertIfAbsent(...row, "collision") === false &&
    await conditionalStore.compareAndSet(...row, "stale", "lost") === false &&
    await conditionalStore.get(...row) === observed &&
    await conditionalStore.compareAndSet(...row, observed, "winner") === true &&
    await conditionalStore.get(...row) === "winner"
  return {
    staleOverwriteAccepted,
    conditionalStoreAvailable,
    setSecretArity: vaultCore.Vault.prototype.setSecret.length,
    reencryptSecretArity: vaultCore.Vault.prototype.reencryptSecret.length,
  }
}

async function checkRevocationAbsent() {
  const storage = memoryStorage()
  const oldVault = new vaultCore.Vault(vaultCore.createKeyValueVaultStore(storage), MASTER_A)
  await oldVault.setSecret("workspace-probe", "legacy.key", "probe-legacy-value")
  const keyring = { activeKeyId: "new", keys: { old: MASTER_A, new: MASTER_B } }
  const rotated = new vaultCore.Vault(vaultCore.createKeyValueVaultStore(storage), keyring)
  let oldRevisionStillReadable = false
  try {
    oldRevisionStillReadable = (await rotated.getSecret("workspace-probe", "legacy.key")) === "probe-legacy-value"
  } catch {
    oldRevisionStillReadable = false
  }
  const revocationApiPresent = ["revokeKeyRevision", "rotateKeyRevision"].some(name => Object.hasOwn(vaultCore, name))
  return { oldRevisionStillReadable, revocationApiPresent }
}

export async function probeVaultContract() {
  const installed = readInstalledVaultPackage()
  const observedExports = Object.keys(vaultCore).sort()
  const exportsMatch0101 = observedExports.length === VAULT_0_10_1_EXPORTS.length &&
    observedExports.every((name, index) => name === VAULT_0_10_1_EXPORTS[index])
  const missingExports = MISSING_CONTRACT_APIS.filter(name => !Object.hasOwn(vaultCore, name))
  const aad = await checkKeyNameAndPurposeAad()
  const cas = await checkRevisionCas()
  const revocation = await checkRevocationAbsent()
  const checks = [
    {
      name: "revision-cas-api",
      gap: missingExports.some(name => ["setSecretWithRevision", "setSecretIfRevision", "getSecretWithRevision", "reencryptSecretIfRevision"].includes(name)) &&
        cas.staleOverwriteAccepted && cas.setSecretArity === 3 && cas.reencryptSecretArity === 2,
    },
    { name: "revision-cas-storage", gap: !cas.conditionalStoreAvailable },
    {
      name: "key-name-purpose-aad",
      gap: aad.readableUnderRenamedKey || aad.ciphertextVersion !== "v3" || aad.decryptWithoutPurposeAccepted ||
        aad.decryptWithWrongPurposeAccepted || !aad.decryptWithPurposeAccepted ||
        aad.encryptArity !== 4 || aad.decryptArity !== 3,
    },
    {
      name: "lineage-revocation-api",
      gap: missingExports.includes("revokeKeyRevision") && !revocation.revocationApiPresent && revocation.oldRevisionStillReadable,
    },
    {
      name: "archive-envelope-api",
      gap: missingExports.includes("wrapArchiveKeyEnvelope") && missingExports.includes("unwrapArchiveKeyEnvelope"),
    },
  ]
  const checksMatch = checks.length === CONTRACT_GAP_CHECKS.length && checks.every((check, index) =>
    check.name === CONTRACT_GAP_CHECKS[index] && check.gap === EXPECTED_GAPS[check.name])
  const status = exportsMatch0101 && installed.version === "0.10.1" &&
    missingExports.length === MISSING_CONTRACT_APIS.length && checksMatch
    ? "gap-confirmed"
    : "contract-changed"
  return {
    status,
    synthetic: true,
    label: VAULT_CONTRACT_PROBE_LABEL,
    upstreamPackage: installed.name,
    upstreamVersion: installed.version,
    exportsMatch0101,
    observedExports,
    missingExports,
    checks,
  }
}

export function assertVaultContractGap(report) {
  const observedExact = Array.isArray(report?.observedExports) &&
    report.observedExports.length === VAULT_0_10_1_EXPORTS.length &&
    VAULT_0_10_1_EXPORTS.every((name, index) => report.observedExports[index] === name)
  const missingExact = Array.isArray(report?.missingExports) &&
    report.missingExports.length === MISSING_CONTRACT_APIS.length &&
    MISSING_CONTRACT_APIS.every(name => report.missingExports.includes(name)) &&
    report.missingExports.every(name => MISSING_CONTRACT_APIS.includes(name))
  const checksExact = Array.isArray(report?.checks) &&
    report.checks.length === CONTRACT_GAP_CHECKS.length &&
    CONTRACT_GAP_CHECKS.every((name, index) =>
      report.checks[index]?.name === name && report.checks[index]?.gap === EXPECTED_GAPS[name])
  const valid = Boolean(report) && report.status === "gap-confirmed" && report.exportsMatch0101 === true &&
    report.upstreamVersion === "0.10.1" && observedExact && missingExact && checksExact
  if (!valid) {
    const changed = (report?.checks ?? []).filter(check => check.gap !== EXPECTED_GAPS[check.name]).map(check => check.name)
    throw new Error(`Upstream Vault contract changed; probe is red (red checks: ${changed.join(", ") || "exports/unknown"}). Review the #461 upstream API decision before proceeding.`)
  }
  return report
}
