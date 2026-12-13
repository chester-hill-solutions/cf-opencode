import { expect, test } from "bun:test"
import { resumeGoal, resumeURL } from "../integrations/harness/objective-resume"
import { objectiveLink, objectivePath } from "../src/objective-link"
import { makeDraft, readGoal, sameIntent, writeGoal } from "../web/objective/goal-data"

const id = "15eb6b88-2249-4577-98c4-bba4e908728b"
const origin = "https://work.example.invalid"
const path = "/workspace/?objective=" + id
const agent = { tenantID: "one", agentID: "two" }
const plan = { goal: "Check intent", context: "Source", acceptanceCriteria: "Include proof", constraints: "No sends" }
const current = { workOrder: plan, revision: 1, recordedAt: 10, spendCeilingUSD: 0, unresolvedDecisions: ["Why?"] }
const record = { ...agent, objectiveID: id, schemaVersion: 1 as const, current, history: [] }

test("same ID in CLI, Work and copied link without a session, goal or client-controlled path", async () => {
  const opened: string[] = []
  const open = async (url: string) => { opened.push(url) }
  expect(await resumeGoal([origin, id], open)).toEqual(origin + path)
  expect(opened).toEqual([])
  expect(await resumeGoal([origin + "/", id, "--open"], open)).toEqual(origin + path)
  expect(opened).toEqual([origin + path])
  expect(resumeURL("http://127.0.0.1:8080", id)).toEqual("http://127.0.0.1:8080" + path)
  expect(objectivePath(id)).toEqual(path)
  expect(objectiveLink(new URL(origin + path).search)).toEqual(id)
  expect(objectiveLink("?new=1")).toBeUndefined()
  for (const search of ["?objective", "?objective=wrong", "?objective=" + id + "&new=1", "?objective=" + id + "&objective=" + id]) {
    expect(objectiveLink(search)).toBeNull()
  }
})

test("invalid handoff rejects ambiguous destinations, options and malformed IDs without echoing arguments", async () => {
  const opened: string[] = []
  const open = async (url: string) => { opened.push(url) }
  for (const url of ["https://user@work.invalid", "https://work.invalid@elsewhere.invalid/", origin + "/admin",
    origin + "?x", origin + "#y", "javascript:run()", "http://work.invalid", "http://localhost.invalid", origin + "\n"]) {
    await expect(resumeGoal([url, id, "--open"], open)).rejects.toThrow()
  }
  for (const input of [[origin, id, "--open", "more"], [origin, id, "--shell"], [origin, id.toUpperCase()], [origin, id + "/.."]]) {
    await expect(resumeGoal(input, open)).rejects.toThrow()
  }
  expect(opened).toEqual([])
  const marker = "synthetic-do-not-print"
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/objective-resume.ts", origin, marker])
  expect(result.exitCode).toEqual(1)
  expect(result.stdout.toString() + result.stderr.toString()).not.toContain(marker)
})

test("do not display a different agent, incomplete history, or contradictory acceptance", () => {
  expect(readGoal(record, id, agent)).toEqual(record)
  for (const patch of [{ tenantID: "elsewhere" }, { agentID: "elsewhere" }, { objectiveID: crypto.randomUUID() },
    { current: { ...current, revision: 2 } }, { history: [current] }, { decision: { accepted: true } }]) {
    expect(() => readGoal({ ...record, ...patch }, id, agent)).toThrow()
  }
})

test("reconcile only identical budget, criteria and open questions and reject malformed plans", () => {
  const draft = makeDraft(current)
  const write = writeGoal(draft, 0)
  expect(write).toEqual({ schemaVersion: 1, expectedRevision: 0, workOrder: plan, spendCeilingUSD: 0, unresolvedDecisions: ["Why?"] })
  if (!write) throw new Error("Missing plan")
  expect(sameIntent(current, write)).toBe(true)
  expect(sameIntent({ ...current, spendCeilingUSD: 1 }, write)).toBe(false)
  expect(sameIntent({ ...current, workOrder: { ...plan, acceptanceCriteria: "Changed" } }, write)).toBe(false)
  expect(sameIntent({ ...current, unresolvedDecisions: [] }, write)).toBe(false)
  expect(writeGoal(makeDraft(), 0)).toBeUndefined()
  for (const invalid of [{ ceiling: "" }, { ceiling: "-1" }, { ceiling: "Infinity" }, { questions: ["? ", "?"] },
    { questions: [""] }, { acceptanceCriteria: " " }, { goal: "g".repeat(2001) }]) {
    expect(writeGoal({ ...draft, ...invalid }, 1)).toBeUndefined()
  }
})
