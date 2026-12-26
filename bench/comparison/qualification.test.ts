import { expect, test } from "bun:test"
import mutations from "./mutations.json"
import { validateCases, verifyResult } from "./qualification"

test("every task needs a unique, named negative control", () => {
  validateCases(mutations)
  expect(() => validateCases(mutations.filter(m => m.task !== "Q1"))).toThrow("Missing mutations for Q1")
  expect(() => validateCases([...mutations, ...mutations])).toThrow("repeated mutation")
  expect(() => validateCases(mutations.map(m => ({ ...m, id: "base" })))).toThrow("Invalid")
})

test("a task-specific rejection is required, even if the process fails", () => {
  const reject = (reason: string, taskID = "Q1") => ({
    code: 2, out: JSON.stringify({ taskID, passed: false, reason }), err: "",
  })
  const expected = reject("concurrency")
  verifyResult("Q1", "concurrency", expected)
  for (const result of [
    reject("different-check"), reject("concurrency", "Q3"),
    { ...expected, code: 124 }, { ...expected, code: 1 }, { ...expected, out: "" },
    { code: 0, out: JSON.stringify({ taskID: "Q1", passed: true }), err: "" },
  ]) expect(() => verifyResult("Q1", "concurrency", result)).toThrow()
})

test("the reference must return a real pass and the broken base must fail an assertion", () => {
  const pass = { code: 0, out: JSON.stringify({ taskID: "Q1", passed: true }), err: "" }
  verifyResult("Q1", "reference", pass)
  expect(() => verifyResult("Q1", "reference", { ...pass, out: "" })).toThrow()
  const base = (reason: string) => ({ code: 2, out: JSON.stringify({ taskID: "Q1", passed: false, reason }), err: "" })
  verifyResult("Q1", "base", base("release-slot"))
  expect(() => verifyResult("Q1", "base", base("concurrency"))).toThrow()
  expect(() => verifyResult("Q1", "base", pass)).toThrow()
  expect(() => verifyResult("Q1", "base", { code: 1, out: "", err: "compile failed" })).toThrow()
})
