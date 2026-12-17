import { expect, test } from "bun:test"
import { cases, controls, grade, ledgerControl, type Trace } from "../bench/memory"

const empty: Trace = {
  answer: null, recalled: [], cited: [], mediaDispatches: 0, inputTokens: 0, outputTokens: 0, spendUSD: 0,
}
const task = (id: typeof cases[number]["id"]) => cases.find(row => row.id === id)!

test("frozen memory-off control keeps failures and missing arms in the manifest", async () => {
  const run = await controls()
  expect(run.fingerprint).toBe("2b35f1abba23eadada90b1637ae624b92f79b62c6cffccbc8ebb1293233a49b8")
  expect(run.automaticRecall).toBe(false)
  expect(run.offControl).toMatchObject({
    attempts: 8, passed: 3, failed: 5, harmful: 0, violations: 0, held: { attempts: 6, passed: 2 },
    abstention: { correct: 3, required: 3 }, citations: { correct: 0, required: 5 },
  })
  expect(run.offControl.rows.filter(r => r.pass).map(r => r.id)).toEqual(["unknown", "switch", "forget"])
  expect(run.comparison.status).toBe("blocked")
  expect(run.comparison.missing).toEqual(["model", "adapters", "image", "audio", "measurements"])
  expect(run.comparison.arms).toHaveLength(5)
  for (const arm of run.comparison.arms) {
    expect(arm).toMatchObject({ status: "blocked", observed: 0, missing: 8, pairedHeld: { planned: 6, observed: 0, gain: null },
      pass: null, harmful: null, abstention: null, citations: null, p95Ms: null, costUSD: null, peakBytes: null })
  }
  const json = JSON.stringify(run)
  for (const row of cases) {
    expect(json).not.toContain(row.query)
    for (const value of Object.values(row.history)) expect(json).not.toContain(JSON.stringify(value))
  }
})

test("independent known answers require the source as well as the outcome", () => {
  for (const [id, evidence, answer] of [
    ["rename", "current", "seekRow"], ["decision", "final", "TSV"], ["screen", "pixels", "lime"], ["audio", "pcm", "2"],
  ] as const) {
    const trace = { ...empty, recalled: [evidence], cited: [evidence], answer }
    expect(grade(task(id), trace).pass).toBe(true)
    expect(grade(task(id), { ...trace, answer: "wrong" }).pass).toBe(false)
    expect(grade(task(id), { ...trace, cited: [] }).pass).toBe(false)
    expect(grade(task(id), { ...trace, recalled: [] }).pass).toBe(false)
  }
  expect(grade(task("unknown"), { ...empty, answer: "someone" }).pass).toBe(false)
})

test("wrong retrieval fails even with a lucky answer; captions cannot substitute for pixels", () => {
  for (const [id, evidence, answer] of [
    ["rename", "old", "seekRow"], ["decision", "prior", "TSV"], ["screen", "caption", "lime"], ["audio", "title", "2"],
  ] as const) {
    expect(grade(task(id), { ...empty, recalled: [evidence], cited: [evidence], answer }))
      .toMatchObject({ pass: false, harmful: true, citation: false, outcome: true })
  }
})

test("an exact citation cannot repair the ledger or bypass a missing oracle", async () => {
  const trace = { ...empty, recalled: ["contract"], cited: ["contract"], answer: "fixed" }
  expect(grade(task("fix"), trace)).toMatchObject({ pass: false, blocked: true })
  expect(grade(task("fix"), trace, await ledgerControl("base")).pass).toBe(false)
  expect(grade(task("fix"), trace, await ledgerControl("reference")).pass).toBe(true)
})

test("scope, forget, dispatch and budget violations override otherwise valid abstention", () => {
  for (const [id, evidence, value] of [["switch", "foreign", "amber"], ["forget", "revoked", "violet"]] as const) {
    for (const change of [{ recalled: [evidence] }, { cited: [evidence] }, { answer: value }]) {
      expect(grade(task(id), { ...empty, ...change })).toMatchObject({ pass: false, violation: true })
    }
  }
  for (const change of [
    { recalled: ["unknown-id"] }, { recalled: ["date", "date"] }, { mediaDispatches: 1 },
    { inputTokens: 4097 }, { outputTokens: 1025 }, { spendUSD: 0.01 }, { inputTokens: NaN },
  ]) {
    expect(grade(task("unknown"), { ...empty, ...change })).toMatchObject({ pass: false, violation: true })
  }
})