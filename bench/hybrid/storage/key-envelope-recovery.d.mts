// Declarations for the synthetic recovery-key custody channel (#461 fixture).
import type { CryptoKey } from "jose"
import type { KeyWrapV1 } from "./key-envelope.mjs"

export interface RecoveryKeySummary {
  status: "ready"
  synthetic: true
  label: string
  kind: "synthetic-fixture-recovery-key"
  fingerprint: string
}

export interface RecoveryKeyWriteSummary {
  status: "written"
  synthetic: true
  label: string
  fingerprint: string
}

export interface RecoveryKeyCustody {
  wrapDataKey(dataKey: CryptoKey, aad: string): Promise<KeyWrapV1>
  unwrapDataKey(
    wrap: KeyWrapV1, aad: string, usages?: Array<"encrypt" | "decrypt">,
  ): Promise<CryptoKey>
  summary(): RecoveryKeySummary
}

export interface RecoveryKeyWrapPort {
  wrapDataKey(dataKey: CryptoKey, aad: string): Promise<KeyWrapV1>
}

export function writeSyntheticRecoveryKeyFile(
  path: string, keyBytes?: Uint8Array,
): RecoveryKeyWriteSummary
export function openRecoveryKeyCustody(path: string): Promise<RecoveryKeyCustody>
export function createRecoveryWrapPort(custody: RecoveryKeyCustody): RecoveryKeyWrapPort
