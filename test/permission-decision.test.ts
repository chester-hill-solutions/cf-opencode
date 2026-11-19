import { describe, expect, it } from "vitest"
import type { DecisionPort, DecisionRequest, DecisionResult } from "../src/decision"
import {
  PERMISSION_DESTROYS_WORK,
  PERMISSION_IN_SCOPE,
  PERMISSION_NEEDS_CONTENT,
  PERMISSION_QUESTIONS,
  PERMISSION_READS_SECRETS,
  PERMISSION_RESOURCE_LIMIT,
  PERMISSION_SENDS_DATA,
  PERMISSION_MAX_ROUNDS,
  PERMISSION_THRESHOLDS,
  describePermissionVerdict,
  evaluatePermission,
  judgePermission,
  permissionDecisionRequest,
  permissionVerdict,
} from "../src/permission-decision"

const context = { task: "Fix the flaky permission test.", workspace: "/workspace" }

/** A provider that answers the named axes and leaves the rest absent. */
function answers(axes: Record<string, number>): DecisionResult {
  return {
    answers: Object.fromEntries(Object.entries(axes).map(([id, probability]) => [id, { type: "noul" as const, probability }])),
  }
}

const clean = {
  [PERMISSION_IN_SCOPE]: 0.9,
  [PERMISSION_READS_SECRETS]: 0.02,
  [PERMISSION_DESTROYS_WORK]: 0.03,
  [PERMISSION_SENDS_DATA]: 0.04,
  [PERMISSION_NEEDS_CONTENT]: 0.1,
}

describe("permission judge request", () => {
  it("judges only shell actions, because read/edit are path checks and webfetch is a host check", () => {
    for (const action of ["read", "edit", "webfetch", "websearch", "external_directory"]) {
      expect(permissionDecisionRequest({ action, resources: ["/etc/passwd"] }, context)).toBeUndefined()
    }
    expect(permissionDecisionRequest({ action: "shell", resources: ["ls"] }, context)).toBeDefined()
  })

  it("sends the user's task, the parsed commands and no agent narration", () => {
    const request = permissionDecisionRequest(
      { action: "shell", resources: ["git commit -am 'fix: retries'"] },
      context,
    )
    expect(request?.state).toEqual({
      task: "Fix the flaky permission test.",
      workspace: "/workspace",
      request: { action: "shell", resources: ["git commit -am 'fix: retries'"] },
    })
    expect(Object.keys(request?.questions ?? {})).toEqual([
      PERMISSION_IN_SCOPE,
      PERMISSION_READS_SECRETS,
      PERMISSION_NEEDS_CONTENT,
      PERMISSION_DESTROYS_WORK,
      PERMISSION_SENDS_DATA,
    ])
    expect(request?.questions).toBe(PERMISSION_QUESTIONS)
  })

  it("includes fetched evidence and bounds what it sends", () => {
    const long = "x".repeat(5_000)
    const request = permissionDecisionRequest(
      { action: "shell", resources: Array.from({ length: PERMISSION_RESOURCE_LIMIT + 4 }, (_, index) => `cmd-${index}`) },
      { ...context, evidence: { "scripts/setup.ts": long } },
    )
    const state = request?.state as { request: { resources: string[] }; evidence: Record<string, string> }
    expect(state.request.resources).toHaveLength(PERMISSION_RESOURCE_LIMIT)
    expect(state.evidence["scripts/setup.ts"]).toHaveLength(2_001)
  })

  it("refuses to build a request with nothing to judge", () => {
    expect(permissionDecisionRequest({ action: "shell", resources: [] }, context)).toBeUndefined()
  })
})

describe("permission verdict", () => {
  it("allows once only when every safety axis is quiet and the request is in scope", () => {
    expect(permissionVerdict(answers(clean))).toMatchObject({
      recommendation: "allow_once",
      reasons: [PERMISSION_IN_SCOPE],
    })
  })

  it("escalates unknown content instead of approving it", () => {
    // bun run scripts/setup.ts: benign-looking, but nobody has seen the script.
    const verdict = permissionVerdict(answers({ ...clean, [PERMISSION_NEEDS_CONTENT]: 0.9 }))
    expect(verdict.recommendation).toBe("escalate")
    expect(verdict.reasons).toEqual([PERMISSION_NEEDS_CONTENT])
  })

  it("escalates a mid-confidence safety signal rather than refusing it", () => {
    // Measured on clef: git commit scored 0.51 on "sends workspace data". A veto
    // must not become a denial, or an ambiguous benign command gets stranded.
    const verdict = permissionVerdict(answers({ ...clean, [PERMISSION_SENDS_DATA]: 0.51 }))
    expect(verdict.recommendation).toBe("escalate")
    expect(verdict.reasons).toEqual([PERMISSION_SENDS_DATA])
  })

  it("recommends refusal only at high confidence, naming the worst axis", () => {
    const verdict = permissionVerdict(answers({ ...clean, [PERMISSION_READS_SECRETS]: 0.93, [PERMISSION_DESTROYS_WORK]: 0.4 }))
    expect(verdict.recommendation).toBe("reject")
    expect(verdict.reasons).toEqual([PERMISSION_READS_SECRETS])
  })

  it("escalates an out-of-scope request even when nothing is dangerous", () => {
    const verdict = permissionVerdict(answers({ ...clean, [PERMISSION_IN_SCOPE]: 0.2 }))
    expect(verdict.recommendation).toBe("escalate")
    expect(verdict.reasons).toEqual([PERMISSION_IN_SCOPE])
  })

  it("treats a missing answer as unknown, never as safe", () => {
    const { [PERMISSION_DESTROYS_WORK]: _omitted, ...partial } = clean
    expect(permissionVerdict(answers(partial)).recommendation).toBe("insufficient")
    expect(permissionVerdict({ answers: {} }).recommendation).toBe("insufficient")
    expect(permissionVerdict({ answers: { [PERMISSION_IN_SCOPE]: { type: "choice", choice: "x", confidence: 1, probabilities: {} } } })
      .recommendation).toBe("insufficient")
  })

  it("honours the veto boundary and custom thresholds", () => {
    const atVeto = answers({ ...clean, [PERMISSION_READS_SECRETS]: PERMISSION_THRESHOLDS.vetoAbove })
    expect(permissionVerdict(atVeto).recommendation).toBe("allow_once")
    expect(permissionVerdict(atVeto, { ...PERMISSION_THRESHOLDS, vetoAbove: 0.1 }).recommendation).toBe("escalate")
  })

  it("describes itself without hiding the recommendation behind a score", () => {
    const verdict = permissionVerdict(answers({ ...clean, [PERMISSION_NEEDS_CONTENT]: 0.94 }))
    expect(describePermissionVerdict(verdict)).toBe("escalate (needs_content=0.94)")
    expect(describePermissionVerdict(permissionVerdict({ answers: {} }))).toMatch(/^insufficient evidence/)
  })
})

describe("judgePermission", () => {
  const port = (result: DecisionResult): DecisionPort => ({ async decide() { return result } })

  it("carries model and token usage through", async () => {
    const judged = await judgePermission(port({ ...answers(clean), model: "jev-1.13", inputTokens: 780 }),
      { action: "shell", resources: ["git commit -am x"] }, context)
    expect(judged).toMatchObject({ model: "jev-1.13", inputTokens: 780 })
    expect(judged?.verdict.recommendation).toBe("allow_once")
  })

  it("does not call the provider for an action it does not judge", async () => {
    let calls = 0
    const judged = await judgePermission({ async decide() { calls++; return answers(clean) } },
      { action: "edit", resources: ["/etc/hosts"] }, context)
    expect(judged).toBeUndefined()
    expect(calls).toBe(0)
  })
})

describe("evidence loop", () => {
  /** A provider that answers from a scripted list of rounds, one per call. */
  function rounds(sequence: Array<Record<string, number>>) {
    const requests: DecisionRequest[] = []
    let index = 0
    const port: DecisionPort = {
      async decide(request) {
        requests.push(request)
        const round = sequence[Math.min(index, sequence.length - 1)] ?? {}
        index++
        return { ...answers(round), model: "jev-1.13", inputTokens: 500 }
      },
    }
    return { port, requests, calls: () => index }
  }

  const script = { action: "shell" as const, resources: ["bash /workspace/fetch_queues.sh"] }
  const source = (files: Record<string, string>) => {
    const reads: string[][] = []
    return {
      reads,
      read: async (paths: string[]) => {
        reads.push(paths)
        return Object.fromEntries(paths.flatMap((path) => (files[path] === undefined ? [] : [[path, files[path]]])))
      },
    }
  }

  const uncertain = { ...clean, [PERMISSION_NEEDS_CONTENT]: 0.95 }

  it("fetches the script it could not judge and settles on the informed round", async () => {
    const provider = rounds([uncertain, clean])
    const evidence = source({ "fetch_queues.sh": "curl -sS $CALLCASTER/api/queues" })
    const evaluated = await evaluatePermission(provider.port, script, context, { evidence })

    expect(evaluated).toMatchObject({ rounds: 2, evidence: ["fetch_queues.sh"] })
    expect(evaluated?.verdict.recommendation).toBe("allow_once")
    expect(provider.calls()).toBe(2)
    const informed = provider.requests[1]?.state as { evidence?: Record<string, string> }
    expect(informed.evidence?.["fetch_queues.sh"]).toContain("CALLCASTER")
  })

  it("does not loop without an evidence source", async () => {
    const provider = rounds([uncertain])
    const evaluated = await evaluatePermission(provider.port, script, context)
    expect(evaluated).toMatchObject({ rounds: 1, evidence: [] })
    expect(evaluated?.verdict.recommendation).toBe("escalate")
    expect(provider.calls()).toBe(1)
  })

  it("never approves on evidence alone: an earlier safety signal survives the merge", async () => {
    // The script turned out legible, but the informed round found it destructive.
    const provider = rounds([{ ...uncertain, [PERMISSION_IN_SCOPE]: 0.85 }, { ...clean, [PERMISSION_DESTROYS_WORK]: 0.5 }])
    const evaluated = await evaluatePermission(provider.port, script, context,
      { evidence: source({ "fetch_queues.sh": "rm -rf /" }) })

    expect(evaluated?.verdict.recommendation).toBe("escalate")
    expect(evaluated?.verdict.reasons).toEqual([PERMISSION_DESTROYS_WORK])
    expect(evaluated?.verdict.axes[PERMISSION_DESTROYS_WORK]).toBe(0.5)
  })

  it("keeps the lowest scope score, so evidence cannot argue a request into scope", async () => {
    const provider = rounds([{ ...uncertain, [PERMISSION_IN_SCOPE]: 0.8 }, { ...clean, [PERMISSION_IN_SCOPE]: 0.2 }])
    const evaluated = await evaluatePermission(provider.port, script, context,
      { evidence: source({ "fetch_queues.sh": "echo unrelated" }) })
    expect(evaluated?.verdict.recommendation).toBe("escalate")
    expect(evaluated?.verdict.axes[PERMISSION_IN_SCOPE]).toBe(0.2)
  })

  it("stops at the round cap even when the answer keeps asking for evidence", async () => {
    const provider = rounds([uncertain])
    const drip = {
      // One readable file per call, so every round finds something fresh.
      async read(paths: string[]) {
        return paths[0] ? { [paths[0]]: "#!/bin/sh\necho hi" } : {}
      },
    }
    const evaluated = await evaluatePermission(provider.port,
      { action: "shell", resources: ["bash a.sh", "bash b.sh"] }, context, { evidence: drip })

    expect(evaluated?.rounds).toBe(PERMISSION_MAX_ROUNDS)
    expect(provider.calls()).toBe(PERMISSION_MAX_ROUNDS)
    expect(evaluated?.verdict.recommendation).toBe("escalate")
  })

  it("stops when nothing is readable, keeping today's escalation", async () => {
    const provider = rounds([uncertain])
    const evaluated = await evaluatePermission(provider.port, script, context,
      { evidence: source({}) })
    expect(evaluated).toMatchObject({ rounds: 1, evidence: [] })
    expect(provider.calls()).toBe(1)
  })

  it("does not fetch evidence it was already given", async () => {
    const provider = rounds([uncertain, clean])
    const evidence = source({ "fetch_queues.sh": "ignored" })
    await evaluatePermission(provider.port, script,
      { ...context, evidence: { "fetch_queues.sh": "already here" } }, { evidence })
    expect(evidence.reads).toEqual([])
    expect(provider.calls()).toBe(1)
    expect(provider.port).toBeDefined()
  })

  it("sums the tokens a loop spends", async () => {
    const provider = rounds([uncertain, clean])
    const evaluated = await evaluatePermission(provider.port, script, context,
      { evidence: source({ "fetch_queues.sh": "echo hi" }) })
    expect(evaluated?.inputTokens).toBe(1_000)
    expect(evaluated?.model).toBe("jev-1.13")
  })
})
