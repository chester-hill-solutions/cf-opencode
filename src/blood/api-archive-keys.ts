import { callJson, wasm } from "./runtime.js"

export interface ArchiveKeysMastersInput {
  master: string
  previous: string
}

export interface ArchiveKeysSelectInput {
  ids: string[]
  keyId: string
}

export interface ArchiveKeysRingPlanJson {
  ok: boolean
  error: string
  masters: string[]
}

export interface ArchiveKeysSelectJson {
  ok: boolean
  error: string
  index: number
}

export const archiveKeysBackend = {
  archiveConfiguredMasters(input: ArchiveKeysMastersInput): string[] {
    return callJson(input, (p, l, o, ol) => wasm.archive_configured_masters(p, l, o, ol))
  },
  archiveKeyRingPlan(input: ArchiveKeysMastersInput): ArchiveKeysRingPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.archive_key_ring_plan(p, l, o, ol))
  },
  archiveSelectKey(input: ArchiveKeysSelectInput): ArchiveKeysSelectJson {
    return callJson(input, (p, l, o, ol) => wasm.archive_select_key(p, l, o, ol))
  },
}
