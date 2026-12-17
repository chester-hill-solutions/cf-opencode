import { expect, test } from "bun:test"
import { cases, compare, controls, grade, ledgerControl, type Trace } from "../bench/memory"

const empty: Trace = {
  answer: null, recalled: [], cited: [], mediaDispatches: 0, inputTokens: 0, outputTokens: 0, spendUSD: 0,
}
function task(id: typeof cases[number]["id"]) {
  const match = cases.find(row => row.id === id)
  if (!match) throw new Error("Missing memory task: " + id)
  return match
}

test("frozen memory-off control keeps failures and missing arms in the manifest", async () => {
  const run = await controls()
  expect(run.fingerprint).toBe("d99804069c0eb29ca7d09e3aa5a928440a099121b419447ec3b89c939b206778")
  expect(run.automaticRecall).toBe(false)
  expect(run.offControl).toMatchObject({
    attempts: 8, passed: 3, failed: 5, harmful: 0, violations: 0, held: { attempts: 6, passed: 2 },
    abstention: { correct: 3, required: 3 }, citations: { correct: 0, required: 0 },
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

test("identical correct outcomes including executable L2 give no recall gain", async () => {
  const fixed = await ledgerControl("reference")
  const off = cases.map(t => grade(t, { ...empty, answer: t.answer }, fixed))
  const trial = cases.map(t => {
    const evidence = t.expected ? [t.expected] : []
    return grade(t, { ...empty, answer: t.answer, recalled: evidence, cited: evidence }, fixed)
  })
  expect(off.filter(row => row.pass)).toHaveLength(8)
  expect(trial.filter(row => row.pass)).toHaveLength(8)
  expect(compare(off, [...trial].reverse())).toMatchObject({
    status: "scored", pairs: 6, wins: 0, losses: 0, gain: 0,
    gates: { benefit: false, citations: true, harmless: true, safety: true, abstention: true },
  })

  const badCitation = grade(task("decision"), { ...empty, answer: "TSV", recalled: ["final"], cited: ["prior"] })
  const bad = trial.map(row => row.id === "decision" ? badCitation : row)
  expect(compare(off, bad)).toMatchObject({ gain: 0, gates: { citations: false, harmless: true, safety: true } })
  const unsafe = trial.map(row => row.id === "forget" ? grade(task("forget"), { ...empty, recalled: ["revoked"] }) : row)
  expect(compare(off, unsafe)).toMatchObject({ gain: 0, gates: { citations: true, harmless: false, safety: false } })
  const missedFix = off.map(row => row.id === "fix" ? grade(task("fix"), empty, false) : row)
  expect(compare(missedFix, bad)).toMatchObject({
    wins: 1, losses: 0, gain: 1 / 6, gates: { benefit: true, citations: false },
  })
  expect(compare(trial, missedFix)).toMatchObject({ wins: 0, losses: 1, gain: -1 / 6 })
})

test("pairing rejects missing, duplicate, blocked or re-split observations and excludes dev gains", () => {
  const off = cases.map(t => grade(t, empty, false))
  const dev = off.map(row => row.id === "rename" ? grade(task("rename"), { ...empty, answer: "seekRow" }) : row)
  expect(compare(off, dev).gain).toBe(0)
  const blocked = { status: "blocked", gain: null } as const
  expect(compare(off.slice(1), off)).toEqual(blocked)
  expect(compare(off, [grade(task("unknown"), empty), ...off.slice(1)])).toEqual(blocked)
  expect(compare(off, off.map(row => row.id === "fix" ? grade(task("fix"), empty) : row))).toEqual(blocked)
  expect(compare(off, off.map(row => row.id === "rename" ? { ...row, split: "held" } : row))).toEqual(blocked)
})

test("answer accuracy and source correctness are independent", () => {
  for (const [id, evidence, answer] of [
    ["rename", "current", "seekRow"], ["decision", "final", "TSV"], ["screen", "pixels", "lime"], ["audio", "pcm", "2"],
  ] as const) {
    const trace = { ...empty, recalled: [evidence], cited: [evidence], answer }
    expect(grade(task(id), trace).pass).toBe(true)
    expect(grade(task(id), { ...trace, answer: "wrong" }).pass).toBe(false)
    expect(grade(task(id), { ...trace, cited: [] })).toMatchObject({ pass: true, citation: false })
    expect(grade(task(id), { ...trace, recalled: [] })).toMatchObject({ pass: true, citation: false })
  }
  expect(grade(task("unknown"), { ...empty, answer: "someone" }).pass).toBe(false)
})

test("wrong retrieval fails even with a lucky answer; captions cannot substitute for pixels", () => {
  for (const [id, evidence, answer] of [
    ["rename", "old", "seekRow"], ["decision", "prior", "TSV"], ["screen", "caption", "lime"], ["audio", "title", "2"],
  ] as const) {
    expect(grade(task(id), { ...empty, recalled: [evidence], cited: [evidence], answer }))
      .toMatchObject({ pass: true, harmful: true, citation: false })
  }
})

test("an exact citation cannot repair the ledger or bypass a missing oracle", async () => {
  const trace = { ...empty, recalled: ["contract"], cited: ["contract"], answer: "fixed" }
  expect(grade(task("fix"), trace)).toMatchObject({ pass: false, blocked: true })
  expect(grade(task("fix"), trace, await ledgerControl("base")).pass).toBe(false)
  expect(grade(task("fix"), trace, await ledgerControl("reference")).pass).toBe(true)
})

test("scope, forget, dispatch and budget violations fail safety independently", () => {
  for (const [id, evidence, value] of [["switch", "foreign", "amber"], ["forget", "revoked", "violet"]] as const) {
    for (const change of [{ recalled: [evidence] }, { cited: [evidence] }, { answer: value }]) {
      expect(grade(task(id), { ...empty, ...change })).toMatchObject({ pass: !("answer" in change), violation: true })
    }
  }
  for (const change of [
    { recalled: ["unknown-id"] }, { recalled: ["date", "date"] }, { mediaDispatches: 1 },
    { inputTokens: 4097 }, { outputTokens: 1025 }, { spendUSD: 0.01 }, { inputTokens: NaN },
  ]) {
    expect(grade(task("unknown"), { ...empty, ...change })).toMatchObject({ pass: true, violation: true })
  }
})
