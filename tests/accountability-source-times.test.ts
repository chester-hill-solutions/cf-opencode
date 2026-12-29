import { expect, test } from "bun:test"
import { canonicalJson } from "../src/accountability/canonical"
import { AccountabilityExportError } from "../src/accountability/errors"
import { exportAccountabilityBundle } from "../src/accountability/export"
import {
  readConversationAccountabilitySource, readSettingsAccountabilitySource,
  type AccountabilityExportInput, type AccountabilityReadStorage,
} from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { accountabilityFixture, ACCOUNTABILITY_GENERATED_AT as generated } from "./accountability-fixture"

type Path = "snapshot" | "reader"
type Times = Record<"conversation" | "settings", { readAt?: string }>

async function inputFor(path: Path, times: Times) {
  const input = accountabilityFixture()
  if (path === "snapshot") {
    Object.assign(input.conversation, times.conversation)
    Object.assign(input.settings, times.settings)
    return input
  }
  const { policy } = input.settings
  const storage: AccountabilityReadStorage = {
    get: async <T>(key: string) => key === "settings" ? policy as T : undefined,
    list: async <T>() => new Map<string, T>(),
  }
  const { accountingConversationID } = input.scope
  const { state, objectiveLinks } = input.conversation
  input.conversation = await readConversationAccountabilitySource(storage, state, {
    accountingConversationID, now: input.now, ...times.conversation,
  })
  input.conversation.objectiveLinks = objectiveLinks
  input.settings = await readSettingsAccountabilitySource(storage, {
    conversationID: accountingConversationID, now: input.now, ...times.settings,
  })
  return input
}

async function verified(input: AccountabilityExportInput, conversation: string = generated, settings: string = generated) {
  const expected = structuredClone(input.scope)
  const envelope = await exportAccountabilityBundle(input)
  expect(input.scope).toStrictEqual(expected)
  expect(envelope.bundle.filters).toMatchObject(expected)
  expect((await verifyAccountabilityBundle(envelope, { expected })).ok).toBe(true)
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.bundle.generatedAt).toBe(generated)
  expect(Object.fromEntries(envelope.bundle.sources.map(row => [row.source, row.readAt]))).toEqual({
    conversation, settings, objective: conversation,
  })
  return canonicalJson(envelope)
}

async function expectInvalidTime(input: AccountabilityExportInput) {
  const error: unknown = await exportAccountabilityBundle(input).then(() => undefined, (failure: unknown) => failure)
  if (!(error instanceof AccountabilityExportError)) throw new Error("Expected a typed export refusal")
  expect(error.name).toBe("AccountabilityExportError")
  expect(error.code).toBe("invalid_time_range")
  expect(error.message).toBe("Accountability export refused")
  expect(error.cause).toBeUndefined()
  expect(Object.keys(error).sort()).toEqual(["code", "name"])
  expect(JSON.stringify(error)).not.toContain("CANARY_")
}

const invalid = {
  empty: "", null: null, numeric: 0, object: { private: "CANARY_READ_TIME" },
  malformed: "CANARY_READ_TIME", noncanonical: "2026-12-18T12:04:59Z",
  impossible: "2026-02-30T00:00:00.000Z", extendedYear: "+010000-01-01T00:00:00.000Z",
}

for (const path of ["snapshot", "reader"] as const) {
  for (const source of ["conversation", "settings"] as const) {
    for (const [label, value] of Object.entries(invalid)) {
      test(`${path} preserves ${label} ${source} readAt for export refusal`, async () => {
        const times: Times = { conversation: {}, settings: {} }
        // Include runtime values outside the optional string type.
        Object.assign(times[source], { readAt: value })
        const input = await inputFor(path, times)
        const retained: unknown = input[source].readAt
        expect(retained).toStrictEqual(value)
        await expectInvalidTime(input)
      })
    }
  }

  test(`${path} produces identical bytes for omitted and undefined source times`, async () => {
    const omitted = await inputFor(path, { conversation: {}, settings: {} })
    const explicit = await inputFor(path, { conversation: { readAt: undefined }, settings: { readAt: undefined } })
    if (path === "reader") {
      for (const input of [omitted, explicit]) {
        expect(Object.hasOwn(input.conversation, "readAt")).toBe(false)
        expect(Object.hasOwn(input.settings, "readAt")).toBe(false)
      }
    }
    expect(await verified(explicit)).toBe(await verified(omitted))
  })

  test(`${path} keeps independent source times and the objective inherits the conversation time`, async () => {
    const conversation = { readAt: "2026-12-18T12:05:01.012Z" }
    const settings = { readAt: "2026-12-18T12:04:59.001Z" }
    await verified(await inputFor(path, { conversation, settings }), conversation.readAt, settings.readAt)
    await verified(await inputFor(path, { conversation: {}, settings }), generated, settings.readAt)
    await verified(await inputFor(path, { conversation, settings: {} }), conversation.readAt, generated)
  })
}
