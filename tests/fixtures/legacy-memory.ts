import { MEMORY_KEY, type MemoryStore, type SerializedLegacyMemoryKey } from "../../src/memory"

/** Stable redacted values shared by standalone and SQLite/PGlite parity tests. */
export const legacyMemoryStore = {
  team: [{ id: "legacy-team-id", text: "Builds use the checked local toolchain.", at: 1_700_000_001_234, by: "UOWNER1" }],
  users: {
    ULEGACY1: [{ id: "legacy-user-id", text: "Prefers concise summaries.", at: 1_700_000_005_678, by: "UAUTHOR1" }],
  },
} satisfies MemoryStore

export function serializeLegacyMemory(value: unknown = legacyMemoryStore): string {
  const source: SerializedLegacyMemoryKey = {
    schemaVersion: 1,
    settingsName: "global",
    key: MEMORY_KEY,
    value,
  }
  return JSON.stringify(source)
}

/** Duplicate raw JSON properties must be rejected before JSON.parse collapses them. */
export const duplicateActorLegacyMemory =
  '{"schemaVersion":1,"settingsName":"global","key":"memory","value":{"team":[],"users":{"ULEGACY1":[],"ULEGACY1":[]}}}'

/** Case-fold collisions are ambiguous actor mappings even though JSON keys differ. */
export const caseCollisionLegacyMemory =
  '{"schemaVersion":1,"settingsName":"global","key":"memory","value":{"team":[],"users":{"ULEGACY1":[],"ulegacy1":[]}}}'

export const unsafeActorLegacyMemory = serializeLegacyMemory({
  team: [],
  users: { "U1/../other": [] },
})

export const noncanonicalActorLegacyMemory = serializeLegacyMemory({
  team: [],
  users: { " ULEGACY1": [] },
})
