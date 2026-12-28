import { jsonForBlood } from "./runtime.js"

// Keep the same detached JSON snapshot as the ABI, including non-finite markers.
// JSON.stringify escapes lone surrogates; skip literal escaped backslashes.
export function credentialSnapshot<T>(input: T): T {
  const json = jsonForBlood(input)
  return JSON.parse(json.replace(/\\\\|\\ud[89a-f][\da-f]{2}/gi, escape => escape.length === 2 ? escape : "\ufffd"))
}

export function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

// The device predicate returns falsy operands verbatim, including missing ones.
export function deviceFacts(entry: unknown, slot = 0) {
  const { integrationID, label, value } = fields(entry)
  const { type, methodID, metadata, expires, access, refresh } = fields(value)
  return { slot, integrationID, label, value: {
    type, methodID, metadata: { server: fields(metadata).server }, expires,
    access: access && true, refresh: refresh && true,
  } }
}

export function credentialSlots(entries: unknown) {
  const records: unknown[] = Array.isArray(entries) ? entries : []
  return {
    projected: Array.isArray(entries) ? records.map(deviceFacts) : null,
    restore(selected: unknown) {
      const { slot } = fields(selected)
      if (typeof slot !== "number" || !Object.hasOwn(records, slot)) throw new Error("Unknown credential slot")
      return records[slot]
    },
  }
}

// Only the designated credential slot is private. Preserve JSON getter order,
// nested fields with the same name, and the absent/empty/nonempty distinction.
export function bearerFacts<T>(document: T, location: "root" | "input") {
  const facts = credentialSnapshot(document)
  const record = fields(location === "root" ? facts : fields(facts).input)
  const token = record.token
  if (typeof token === "string" && token !== "") {
    record.token = "x"
    return { facts, restore: (header: string) => header.slice(0, -1) + token }
  }
  return { facts, restore: (header: string) => header }
}
