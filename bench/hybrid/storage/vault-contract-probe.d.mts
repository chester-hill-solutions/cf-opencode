// Declarations for the upstream Vault 0.10.1 contract gap probe (#461 T12).
export const VAULT_CONTRACT_PROBE_LABEL: string
export const VAULT_0_10_1_EXPORTS: readonly string[]
export const MISSING_CONTRACT_APIS: readonly string[]
export const CONTRACT_GAP_CHECKS: readonly string[]

export interface VaultContractCheck {
  name: string
  gap: boolean
}

export interface VaultContractProbeReport {
  status: "gap-confirmed" | "contract-changed"
  synthetic: true
  label: string
  upstreamPackage: string
  upstreamVersion: string
  exportsMatch0101: boolean
  observedExports: string[]
  missingExports: string[]
  checks: VaultContractCheck[]
}

export function probeVaultContract(): Promise<VaultContractProbeReport>
export function assertVaultContractGap(report: VaultContractProbeReport | null): VaultContractProbeReport
