import { turnExecutionBackend as turn } from "../src/blood/api-turn-execution"
import { expect, test } from "bun:test"
import { wasm } from "../src/blood/runtime"
import { callStoredTextJson, callDecodedJson, decodeStoredJson, encodeBloodUndefined, UNDEFINED_MARKER } from "../src/blood/stored-json"
import { readinessBackend } from "../src/blood/api-readiness"
import { response } from "./fixtures/blood-response"

test("stored JSON portals preserve markers, escaped keys and ordinary nested data", () => {
  const marker = `{"${UNDEFINED_MARKER}":true}`
  const row = { id: 2, data: ["東京", null], [UNDEFINED_MARKER]: true }
  for (const text of [marker, marker.replace("_", "\\u005f")]) {
    const invoke = response(`[${JSON.stringify(row)},{"optional":${text}},${text}]`)
    for (const result of [callDecodedJson({}, invoke), callStoredTextJson("{}", invoke)]) {
      expect(result).toStrictEqual([row, { optional: undefined }, undefined])
    }
  }
  const plain = response('{"data":[1,null,{"key":"value"}]}')
  const first = callDecodedJson<{ data: unknown[] }>({}, plain)
  first.data.pop()
  expect(callDecodedJson({}, plain)).toEqual({ data: [1, null, { key: "value" }] })
  expect(callDecodedJson({}, response(marker))).toBeUndefined()
})

test("stored and readiness values preserve own data properties and ordinary prototypes", () => {
  const settings = { ["__proto__"]: { label: "own" }, constructor: 3, nested: [{ ["__proto__"]: null }] }
  const text = JSON.stringify(settings)
  const encoded = encodeBloodUndefined({ ...settings, optional: undefined })
  const isolated = readinessBackend.readinessIsolatedSettingsResult({
    settings, brokerModel: "broker/m", proofRevisionPresent: true, proofRevision: 2,
    settingsRevisionPresent: true, settingsRevision: 2, brokerToken: null,
  })
  const configured = readinessBackend.readinessConfigureBody({
    settings, brokerToken: null, repository: null, bindingOnly: false, githubToken: null,
  })
  for (const result of [
    encoded, decodeStoredJson(encoded), configured, isolated.settings,
    callDecodedJson({}, response(text)), callDecodedJson({}, response(text.replace("_", "\\u005f"))),
  ]) {
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(result, "__proto__")).toEqual({
      value: { label: "own" }, writable: true, enumerable: true, configurable: true,
    })
    expect(result).toMatchObject({ constructor: 3 })
    const nested = (result as typeof settings).nested[0]
    expect(Object.getPrototypeOf(nested)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(nested, "__proto__")?.value).toBeNull()
  }
  expect(Object.hasOwn(decodeStoredJson(encoded) as object, "optional")).toBe(true)
})

test("projected turn decisions match full Blood inputs including custom serializers", () => {
  const observed = { reply: "hello 🦀", settled: false, failurePresent: false, pending: { id: "test" } }
  const budgetReservation = { dispatched: true, date: "2026-12-28", reservationID: "r" }
  const states = [
    {}, { lastReply: observed.reply }, { lastReply: "different", budgetReservation, runStartedAt: 1 },
    { budgetReservation: { dispatched: 1 } }, { budgetReservation: { dispatched: true } },
    { toJSON: () => ({ lastReply: observed.reply, budgetReservation, runStartedAt: 1 }) },
    Object.defineProperty({}, "lastReply", { value: observed.reply, enumerable: false }),
  ]
  for (const state of states) {
    const now = 1_800_000_000_000
    const sessionID = "s"
    expect(turn.turnExecutionPumpContinuation({ state, observed })).toStrictEqual(
      callDecodedJson({ state, observed }, wasm.turn_execution_pump_continuation))
    expect(turn.turnExecutionStalledSettlement({ state, now })).toBe(
      callDecodedJson({ state, now }, wasm.turn_execution_stalled_settlement))
    expect(turn.turnExecutionStreamEndPlan({ state, now, sessionID })).toStrictEqual(
      callDecodedJson({ state, now, sessionID }, wasm.turn_execution_stream_end_plan))
  }
})
