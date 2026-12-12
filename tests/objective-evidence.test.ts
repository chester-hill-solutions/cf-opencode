import { describe, expect, test } from "bun:test"
import {
  assessObjectiveEvidence, objectiveEvidenceLimits,
  type ObjectiveEvidenceFact, type ObjectiveEvidenceReceipt, type ObjectiveEvidenceSnapshot,
} from "../src/objective-evidence"

const ref = (id: string, revision = "v1") => ({ id, revision })
const output = (id: string, revision = "v1") => ({ ...ref(id, revision), kind: "output" as const })
const input = (id: string, revision: string | null = "v1") => ({ id, revision, kind: "input" as const })

function record(id: string, target: string, builtFrom: ReturnType<typeof ref>[],
  source: ObjectiveEvidenceReceipt["source"] = "verified"): ObjectiveEvidenceReceipt {
  return { id, output: ref(target), builtFrom, source }
}

function inspect(snapshot: ObjectiveEvidenceSnapshot, id: string) {
  const match = assessObjectiveEvidence(snapshot).outputs.find(entry => entry.id === id)
  if (!match) throw new Error("Missing test output")
  return match
}

const facts = [input("policy.json", "v2"), output("consumer.ts"), output("integration")]
const proof = record("original", "consumer.ts", [ref("policy.json")])
const combined = record("combined", "integration", [ref("consumer.ts")])
const refreshed = record("recheck", "consumer.ts", [ref("policy.json", "v2")])

describe("versioned objective evidence", () => {
  test("disjoint worker edits contradict a declared data dependency without an import or path overlap", () => {
    const snapshot = { facts, history: [{ ...proof, source: "declared" as const }, combined] }
    expect(inspect(snapshot, "consumer.ts")).toMatchObject({
      status: "stale", source: "declared", reason: "input_changed", path: ["consumer.ts", "policy.json"],
      expectedRevision: "v1", actualRevision: "v2", receiptID: "original",
    })
    expect(inspect(snapshot, "integration")).toMatchObject({
      status: "stale", source: "verified", path: ["integration", "consumer.ts", "policy.json"],
      receiptID: "combined", causeReceiptID: "original", expectedRevision: "v1", actualRevision: "v2",
    })
  })

  test("only a successful recheck can refresh unchanged bytes and preserve the historical contradiction", () => {
    const before = assessObjectiveEvidence({ facts, history: [proof, combined] })
    const history = [...before.history, record("copy", "consumer.ts", [], "declared")]
    expect(inspect({ facts, history }, "consumer.ts")).toMatchObject({
      status: "stale", receiptID: "copy", causeReceiptID: "original",
    })
    const after = assessObjectiveEvidence({ facts, history: [...history, refreshed] })
    expect(after.schemaVersion).toBe(1)
    expect(after.history).toEqual([...history, refreshed])
    expect(after.outputs.map(item => [item.id, item.revision, item.status, item.path])).toEqual([
      ["consumer.ts", "v1", "current", []], ["integration", "v1", "current", []],
    ])
    expect(before.outputs.map(item => item.status)).toEqual(["stale", "stale"])
    expect(assessObjectiveEvidence(JSON.parse(JSON.stringify(before)))).toEqual(before)
  })

  test("a changed output needs its own evidence and its old consumers remain stale", () => {
    const next = [input("policy.json", "v2"), output("consumer.ts", "v2"), output("integration")]
    const snapshot = { facts: next, history: [refreshed, combined] }
    expect(inspect(snapshot, "consumer.ts")).toMatchObject({ status: "unknown", reason: "output_changed" })
    expect(inspect(snapshot, "integration")).toMatchObject({
      status: "stale", path: ["integration", "consumer.ts"], expectedRevision: "v1", actualRevision: "v2",
    })
    const now = { ...refreshed, id: "proof-v2", output: ref("consumer.ts", "v2") }
    expect(inspect({ facts: next, history: [...snapshot.history, now] }, "integration").status).toBe("stale")
    expect(inspect({ facts, history: [...snapshot.history, now] }, "consumer.ts").status).toBe("unknown")
  })

  test("distinguishes observed gaps, explicitly missing inputs and uncovered outputs", () => {
    const snapshot = { facts: facts.slice(1), history: [proof, combined] }
    expect(inspect(snapshot, "integration")).toMatchObject({
      status: "unknown", reason: "input_uncovered", path: ["integration", "consumer.ts", "policy.json"],
    })
    const missing = { ...snapshot, facts: [...snapshot.facts, input("policy.json", null)] }
    expect(inspect(missing, "integration")).toMatchObject({ status: "stale", reason: "input_missing" })
    expect(inspect({ facts, history: [combined] }, "consumer.ts")).toMatchObject({
      status: "unknown", reason: "output_uncovered", receiptID: null,
    })
    expect(inspect({ facts, history: [combined] }, "integration").status).toBe("unknown")
  })

  test("observations and declarations never certify the checked tree, even for matching inputs", () => {
    for (const source of ["unknown", "observed", "declared"] as const) {
      const snapshot = { facts, history: [{ ...refreshed, source }, combined] }
      expect(inspect(snapshot, "consumer.ts")).toMatchObject({ source, status: "unknown", reason: "unverified" })
      expect(inspect(snapshot, "integration")).toMatchObject({ status: "unknown", causeReceiptID: "recheck" })
    }
  })

  test("uses shortest deterministic causes across cycles and prefers contradictions to gaps", () => {
    const graph = [input("changed", "v2"), output("a"), output("b"), output("c"), output("d")]
    const history = [
      record("1", "a", [ref("changed"), ref("d")]),
      record("2", "b", [ref("a")]),
      record("3", "c", [ref("a"), ref("b"), ref("gap")]),
      record("4", "d", [ref("c"), ref("b")]),
    ]
    const first = assessObjectiveEvidence({ facts: graph, history })
    const second = assessObjectiveEvidence({ facts: [...graph].reverse(), history: history.map(item =>
      ({ ...item, builtFrom: [...item.builtFrom].reverse() })) })
    expect(first.outputs).toEqual(second.outputs)
    expect(first.outputs.map(item => item.path)).toEqual([
      ["a", "changed"], ["b", "a", "changed"], ["c", "a", "changed"], ["d", "b", "a", "changed"],
    ])
    expect(first.outputs.every(item => item.status === "stale")).toBe(true)
  })

  test("chooses the closest unknown even when a longer input gap sorts first", () => {
    const graph = [output("a"), output("b"), output("z")]
    const history = [record("a1", "a", [ref("unobserved")]), record("z1", "z", [ref("a"), ref("b")])]
    expect(inspect({ facts: graph, history }, "z")).toMatchObject({
      status: "unknown", reason: "output_uncovered", path: ["z", "b"],
    })
  })

  test("a cycle without contradictory evidence does not fabricate stale revisions", () => {
    const cycle = [output("a"), output("b")]
    const history = [record("a1", "a", [ref("b")]), record("b1", "b", [ref("a")])]
    expect(assessObjectiveEvidence({ facts: cycle, history }).outputs.map(item => item.status)).toEqual(["current", "current"])
    expect(inspect({ facts: cycle, history: history.slice(0, 1) }, "a").status).toBe("unknown")
  })

  test("walks a maximum-size cyclic chain without recursing, truncating or repeating a node", () => {
    const count = objectiveEvidenceLimits.facts - 1
    const chain: ObjectiveEvidenceFact[] = [input("root", "v2")]
    const history: ObjectiveEvidenceReceipt[] = []
    for (let i = 0; i < count; i++) {
      chain.push(output(String(i)))
      const dependencies = i ? [ref(String(i - 1))] : [ref("root"), ref(String(count - 1))]
      history.push(record("e" + i, String(i), dependencies))
    }
    const end = inspect({ facts: chain, history }, String(count - 1))
    expect(end.status).toBe("stale")
    expect(end.path).toHaveLength(count + 1)
    expect(new Set(end.path).size).toBe(count + 1)
  })

  test("does not alias the caller's history or lose evidence on replay", () => {
    const original = structuredClone({ facts, history: [proof, combined] })
    const report = assessObjectiveEvidence(original)
    original.history.splice(0, 1)
    original.facts.splice(0, 1)
    expect(report.history).toEqual([proof, combined])
    expect(report.history[0]?.builtFrom).not.toBe(proof.builtFrom)
    expect(report.facts).toHaveLength(3)
  })

  test("rejects invalid, ambiguous or oversized graphs as a whole", () => {
    const many = (count: number) => Array.from({ length: count + 1 }, (_, i) => String(i))
    const bad = [
      { schemaVersion: 2, facts, history: [proof] },
      { facts: [...facts, facts[0]], history: [proof] },
      { facts, history: [proof, proof] },
      { facts, history: [record("dup", "consumer.ts", [ref("x"), ref("x", "v2")])] },
      { facts, history: [{ ...proof, source: "passed" }] },
      { facts, history: [{ ...proof, builtFrom: null }] },
      { facts, history: [{ ...proof, builtFrom: [{ id: "policy.json" }] }] },
      { facts, history: [record("control\u0000", "consumer.ts", [])] },
      { facts: [output("consumer.ts", "")], history: [proof] },
      { facts: [{ id: "a", kind: "output", revision: null }], history: [] },
      { facts: many(objectiveEvidenceLimits.facts).map(id => output(id)), history: [] },
      { facts, history: many(objectiveEvidenceLimits.history).map(id => record(id, "consumer.ts", [])) },
      { facts, history: [record("too-many", "consumer.ts", many(objectiveEvidenceLimits.inputs).map(id => ref(id)))] },
    ]
    for (const snapshot of bad) {
      expect(() => assessObjectiveEvidence(snapshot as ObjectiveEvidenceSnapshot)).toThrow("invalid_objective_evidence")
    }
  })
})

// Independent oracle for the two worker outputs and one integration output.
// A shortest simple route to a contradiction in three nodes takes at most two hops.
const nodes = ["a", "b", "c"]
const edge = (graph: number, from: number, to: number) => Boolean(graph & (1 << (3 * from + to)))
const moved = (mask: number, node: number) => Boolean(mask & (1 << node))

function expectedPathLength(graph: number, changes: number, start: number) {
  if (moved(changes, start)) return 2
  const via = nodes.flatMap((_, next) => edge(graph, start, next) ? [next] : [])
  if (via.some(next => moved(changes, next))) return 3
  const reachesChanged = via.some(next => nodes.some((_, end) => edge(graph, next, end) && moved(changes, end)))
  return reachesChanged ? 4 : 0
}

test("all 512 three-output graphs match an independent path oracle for each of eight input change sets", () => {
  const inventory = [input("policy", "v2"), ...nodes.map(id => output(id))]
  for (let graph = 0; graph < 512; graph++) {
    for (let changes = 0; changes < 8; changes++) {
      const history = nodes.map((id, from) => {
        const inputs = nodes.flatMap((name, to) => edge(graph, from, to) ? [ref(name)] : [])
        if (moved(changes, from)) inputs.push(ref("policy"))
        return record("proof-" + id, id, inputs)
      })
      const { outputs } = assessObjectiveEvidence({ facts: inventory, history })
      expect(outputs.map(entry => [entry.status, entry.path.length])).toEqual(nodes.map((_, start) => {
        const length = expectedPathLength(graph, changes, start)
        return [length ? "stale" : "current", length]
      }))
    }
  }
})
