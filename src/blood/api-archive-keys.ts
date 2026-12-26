import { BloodRefusalError, callJson, wasm } from "./runtime.js"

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

// Never write master keys to the reusable Wasm input and output buffers.
// Equal secrets get equal call-local handles. Only retained entries are trimmed.
function masterHandles({ master = "", previous = "" }: ArchiveKeysMastersInput) {
  if (typeof master !== "string" || typeof previous !== "string") throw new BloodRefusalError(-2)
  const handles = new Map<string, string>()
  const values: string[] = []
  function handle(raw: string): string {
    // Match Blood JSON decoding of unpaired UTF-16 surrogates.
    const value = raw.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
    if (!value) return ""
    const known = handles.get(value)
    if (known !== undefined) return known
    const id = String(values.length)
    values.push(value)
    handles.set(value, id)
    return id
  }
  const input = { master: handle(master), previous: previous.split(",").map(entry => handle(entry.trim())).join(",") }
  function resolve(id: string): string {
    const value = values[Number(id)]
    if (value === undefined) throw new Error("archive key selection is out of range")
    return value
  }
  return { input, resolve }
}

export const archiveKeysBackend = {
  archiveConfiguredMasters(input: ArchiveKeysMastersInput): string[] {
    const keys = masterHandles(input)
    return callJson<string[]>(keys.input, wasm.archive_configured_masters).map(keys.resolve)
  },
  archiveKeyRingPlan(input: ArchiveKeysMastersInput): ArchiveKeysRingPlanJson {
    const keys = masterHandles(input)
    const plan = callJson<ArchiveKeysRingPlanJson>(keys.input, wasm.archive_key_ring_plan)
    return { ...plan, masters: plan.masters.map(keys.resolve) }
  },
  archiveSelectKey(input: ArchiveKeysSelectInput): ArchiveKeysSelectJson {
    return callJson(input, (p, l, o, ol) => wasm.archive_select_key(p, l, o, ol))
  },
}
