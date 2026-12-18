// Red contract probe for upstream @chester-hill-solutions/vault 0.9.0 gaps (#461 T12).
// The probe passes only while the documented gaps are present; any upstream API/behavior change
// turns it into a failing contract test. No vendored package or production code is modified.
import * as vaultCore from "@chester-hill-solutions/vault/core"

export const VAULT_CONTRACT_PROBE_LABEL = "synthetic-upstream-contract-probe-vault-0.9.0"
export const VAULT_0_9_0_EXPORTS = Object.freeze([
  "CIPHERTEXT_VERSION", "VAULT_D1_DDL", "Vault", "VaultAccessError", "VaultError", "VaultFormatError",
  "VaultKeyError", "VaultNotFoundError", "createCredentialOperation", "createCredentialRedactor",
  "createD1VaultStore", "createInMemoryVaultStore", "createKeyValueVaultStore", "createMemoryAuditSink",
  "createNoopAuditSink", "createRedactor", "createSecretIntake", "createSecretPolicy", "createVault",
  "decrypt", "deriveWorkspaceKey", "encrypt", "keyFingerprint", "parseCiphertext", "parseMasterKey",
])
export const MISSING_CONTRACT_APIS = Object.freeze([
  "setSecretWithRevision", "setSecretIfRevision", "getSecretWithRevision", "reencryptSecretIfRevision",
  "readKeyLineage", "revokeKeyRevision", "rotateKeyRevision", "wrapArchiveKeyEnvelope", "unwrapArchiveKeyEnvelope",
])

const MASTER_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const MASTER_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"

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

async function checkKeyNameAad() {
  const storage = memoryStorage()
  const vault = new vaultCore.Vault(vaultCore.createKeyValueVaultStore(storage), MASTER_A)
  const marker = "probe-value-not-bound-to-key-name"
  await vault.setSecret("workspace-probe", "original.key", marker)
  const tuple = JSON.stringify(["vault:", "workspace-probe", "original.key"])
  const record = storage.entries.get(tuple)
  storage.entries.delete(tuple)
  storage.entries.set(JSON.stringify(["vault:", "workspace-probe", "renamed.key"]), { ...record, key: "renamed.key" })
  let readableUnderRenamedKey = false
  try {
    readableUnderRenamedKey = (await vault.getSecret("workspace-probe", "renamed.key")) === marker
  } catch {
    readableUnderRenamedKey = false
  }
  return readableUnderRenamedKey
}

async function checkRevisionCas() {
  const storage = memoryStorage()
  const vault = new vaultCore.Vault(vaultCore.createKeyValueVaultStore(storage), MASTER_B)
  let staleOverwriteAccepted = false
  try {
    await vault.setSecret("workspace-probe", "cas.key", "first", { expectedRevision: "rev-1" })
    await vault.setSecret("workspace-probe", "cas.key", "second", { expectedRevision: "rev-stale" })
    staleOverwriteAccepted = (await vault.getSecret("workspace-probe", "cas.key")) === "second"
  } catch {
    staleOverwriteAccepted = false
  }
  return {
    staleOverwriteAccepted,
    setSecretArity: vaultCore.Vault.prototype.setSecret.length,
    reencryptSecretArity: vaultCore.Vault.prototype.reencryptSecret.length,
    encryptArity: vaultCore.encrypt.length,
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
  const revocationApiPresent = MISSING_CONTRACT_APIS.some(name =>
    ["revokeKeyRevision", "rotateKeyRevision"].includes(name) && Object.hasOwn(vaultCore, name))
  return { oldRevisionStillReadable, revocationApiPresent }
}

export async function probeVaultContract() {
  const observedExports = Object.keys(vaultCore).sort()
  const exportsMatch09 = observedExports.length === VAULT_0_9_0_EXPORTS.length &&
    observedExports.every((name, index) => name === VAULT_0_9_0_EXPORTS[index])
  const missingExports = MISSING_CONTRACT_APIS.filter(name => !Object.hasOwn(vaultCore, name))
  const keyNameReadable = await checkKeyNameAad()
  const cas = await checkRevisionCas()
  const revocation = await checkRevocationAbsent()
  const checks = [
    { name: "revision-cas-api", gap: missingExports.includes("setSecretIfRevision") && cas.setSecretArity <= 3 && cas.staleOverwriteAccepted },
    { name: "revision-cas-storage", gap: cas.reencryptSecretArity <= 2 },
    { name: "key-name-purpose-aad", gap: keyNameReadable && cas.encryptArity === 3 },
    { name: "lineage-revocation-api", gap: missingExports.includes("revokeKeyRevision") && !revocation.revocationApiPresent && revocation.oldRevisionStillReadable },
  ]
  const status = exportsMatch09 && checks.every(check => check.gap) && missingExports.length === MISSING_CONTRACT_APIS.length
    ? "gap-confirmed"
    : "contract-changed"
  return {
    status,
    synthetic: true,
    label: VAULT_CONTRACT_PROBE_LABEL,
    upstreamPackage: "@chester-hill-solutions/vault",
    upstreamVersion: "0.9.0",
    exportsMatch09,
    observedExports,
    missingExports,
    checks: checks.map(check => ({ name: check.name, gap: check.gap })),
  }
}

export function assertVaultContractGap(report) {
  const valid = Boolean(report) && report.status === "gap-confirmed" && report.exportsMatch09 === true &&
    Array.isArray(report.checks) && report.checks.length > 0 &&
    report.checks.every(check => check.gap === true) &&
    Array.isArray(report.missingExports) && report.missingExports.length === MISSING_CONTRACT_APIS.length
  if (!valid) {
    const changed = (report?.checks ?? []).filter(check => !check.gap).map(check => check.name)
    throw new Error(`Upstream Vault contract changed; probe is red (red checks: ${changed.join(", ") || "exports/unknown"}). Review the #461 upstream API decision before proceeding.`)
  }
  return report
}
