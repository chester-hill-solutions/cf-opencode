import { describe, expect, it } from "vitest"
import {
  PERMISSION_JUDGED_KEY,
  PERMISSION_SHADOW_KEY,
  PERMISSION_SHADOW_LIMIT,
  ConversationPermissionShadow,
  permissionShadowFor,
  type PermissionShadowRecord,
} from "../src/conversation/permission-shadow"
import {
  PERMISSION_DESTROYS_WORK,
  PERMISSION_IN_SCOPE,
  PERMISSION_NEEDS_CONTENT,
  PERMISSION_READS_SECRETS,
  PERMISSION_SENDS_DATA,
} from "../src/permission-decision"
import { DecisionUnavailable, type DecisionPort } from "../src/decision"

function keyValueStorage(seed: Record<string, unknown> = {}) {
  const map = new Map<string, unknown>(Object.entries(seed))
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> { return map.get(key) as T | undefined },
    async put(key: string, value: unknown): Promise<void> { map.set(key, value) },
  } as unknown as DurableObjectStorage & { map: Map<string, unknown> }
}

const context = { task: "Find out why the last CI run failed.", workspace: "/workspace" }
const shell = (id: string, command: string) => ({ id, action: "shell", resources: [command] })

const clean = {
  [PERMISSION_IN_SCOPE]: 0.9,
  [PERMISSION_READS_SECRETS]: 0.02,
  [PERMISSION_DESTROYS_WORK]: 0.03,
  [PERMISSION_SENDS_DATA]: 0.04,
  [PERMISSION_NEEDS_CONTENT]: 0.1,
}

const model = (axes: Record<string, number>): DecisionPort => ({
  async decide() {
    return {
      answers: Object.fromEntries(Object.entries(axes).map(([id, probability]) => [id, { type: "noul" as const, probability }])),
      model: "jev-1.13",
      inputTokens: 780,
    }
  },
})

describe("permission shadow review", () => {
  it("records a recommendation with the axes that produced it", async () => {
    const storage = keyValueStorage()
    let clock = 1_000
    const shadow = new ConversationPermissionShadow({ storage, model: () => model(clean), now: () => (clock += 40) })
    await shadow.review([shell("p1", "git commit -am x")], context)

    const [record] = await shadow.list()
    expect(record).toMatchObject({
      requestID: "p1", action: "shell", recommendation: "allow_once",
      model: "jev-1.13", inputTokens: 780,
    })
    expect(record?.axes[PERMISSION_IN_SCOPE]).toBe(0.9)
    expect(record?.latencyMs).toBeGreaterThan(0)
    expect(record).not.toHaveProperty("error")
  })

  it("records the evidence loop when the caller supplies a reader", async () => {
    const storage = keyValueStorage()
    const reads: string[][] = []
    const reader = {
      async read(paths: string[]) {
        reads.push(paths)
        return Object.fromEntries(paths.map((path) => [path, "#!/bin/sh\ncurl -sS $API/queues"]))
      },
    }
    let calls = 0
    const port: DecisionPort = {
      async decide() {
        // Unknown content until the script has been read.
        const needsContent = calls++ === 0 ? 0.95 : 0.1
        return {
          answers: Object.fromEntries(Object.entries({ ...clean, [PERMISSION_NEEDS_CONTENT]: needsContent })
            .map(([id, probability]) => [id, { type: "noul" as const, probability }])),
          model: "jev-1.13",
          inputTokens: 500,
        }
      },
    }
    const shadow = new ConversationPermissionShadow({ storage, model: () => port })
    await shadow.review([shell("p1", "bash /workspace/fetch_queues.sh")], context, reader)

    const [record] = await shadow.list()
    expect(record).toMatchObject({ recommendation: "allow_once", rounds: 2, evidence: ["fetch_queues.sh"], inputTokens: 1_000 })
    expect(reads).toEqual([["fetch_queues.sh"]])
  })

  it("judges a request once, however often the poll repeats it", async () => {
    const storage = keyValueStorage()
    let calls = 0
    const shadow = new ConversationPermissionShadow({
      storage,
      model: () => ({ async decide() { calls++; return { answers: Object.fromEntries(Object.entries(clean).map(([id, p]) => [id, { type: "noul" as const, probability: p }])) } } }),
    })
    await shadow.review([shell("p1", "ls")], context)
    await shadow.review([shell("p1", "ls")], context)
    await shadow.review([shell("p1", "ls"), shell("p2", "cat a")], context)

    expect(calls).toBe(2)
    expect((await shadow.list()).map((record) => record.requestID).sort()).toEqual(["p1", "p2"])
    expect(Object.keys(storage.map.get(PERMISSION_JUDGED_KEY) as object).sort()).toEqual(["p1", "p2"])
  })

  it("records a provider failure as a failure, never as a recommendation", async () => {
    const storage = keyValueStorage()
    const broken: DecisionPort = { async decide() { throw new DecisionUnavailable("provider returned 529") } }
    const shadow = new ConversationPermissionShadow({ storage, model: () => broken })
    await expect(shadow.review([shell("p1", "git push --force")], context)).resolves.toBeUndefined()

    const [record] = await shadow.list()
    expect(record).toMatchObject({ recommendation: "insufficient", error: "provider returned 529" })
    // A failure is not retried on the next poll: a broken provider is worse than a gap.
    expect(storage.map.get(PERMISSION_JUDGED_KEY)).toMatchObject({ p1: expect.any(Number) })
  })

  it("records a non-shell request as out of scope instead of silently passing it", async () => {
    const storage = keyValueStorage()
    const shadow = new ConversationPermissionShadow({ storage, model: () => model(clean) })
    await shadow.review([{ id: "p1", action: "edit", resources: ["/etc/hosts"] }], context)
    const [record] = await shadow.list()
    expect(record).toMatchObject({ recommendation: "insufficient", error: "action not judged" })
    expect(record?.axes).toEqual({})
  })

  it("does nothing without a configured provider", async () => {
    const storage = keyValueStorage()
    const shadow = new ConversationPermissionShadow({ storage, model: () => undefined })
    await shadow.review([shell("p1", "ls")], context)
    expect(storage.map.has(PERMISSION_SHADOW_KEY)).toBe(false)
  })

  it("keeps the newest records and never exceeds the cap", async () => {
    const storage = keyValueStorage()
    let clock = 0
    const shadow = new ConversationPermissionShadow({ storage, model: () => model(clean), now: () => (clock += 1) })
    for (let index = 0; index < PERMISSION_SHADOW_LIMIT + 5; index++) {
      await shadow.review([shell(`p${index}`, "ls")], context)
    }
    const records = await shadow.list()
    expect(records).toHaveLength(PERMISSION_SHADOW_LIMIT)
    expect(records[0]?.at).toBeGreaterThan(records.at(-1)?.at ?? 0)
  })

  it("swallows a storage failure so a poll is never affected", async () => {
    const storage = {
      async get() { return [] },
      async put() { throw new Error("storage unavailable") },
    } as unknown as DurableObjectStorage
    const shadow = new ConversationPermissionShadow({ storage, model: () => model(clean) })
    await expect(shadow.review([shell("p1", "ls")], context)).resolves.toBeUndefined()
  })
})

describe("permission shadow configuration", () => {
  it("is inert without both a URL and a key", async () => {
    const storage = keyValueStorage()
    const shadow = permissionShadowFor(storage, { DECISION_URL: "https://decision.test/v1/systemone" })
    await shadow.review([shell("p1", "ls")], context)
    expect(storage.map.has(PERMISSION_SHADOW_KEY)).toBe(false)
  })

  it("records through a configured endpoint", async () => {
    const storage = keyValueStorage()
    const original = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({
      model: "jev-1.13",
      answers: {
        [PERMISSION_IN_SCOPE]: { noul: 0.8 },
        [PERMISSION_READS_SECRETS]: { noul: 0.91 },
        [PERMISSION_DESTROYS_WORK]: { noul: 0.02 },
        [PERMISSION_SENDS_DATA]: { noul: 0.03 },
        [PERMISSION_NEEDS_CONTENT]: { noul: 0.1 },
      },
    }), { status: 200 })) as typeof fetch
    try {
      const shadow = permissionShadowFor(storage, {
        DECISION_URL: "https://decision.test/v1/systemone", DECISION_API_KEY: "k", DECISION_MODEL: "jev-1.13",
      })
      await shadow.review([shell("p1", "env | sort")], context)
    } finally {
      globalThis.fetch = original
    }
    const records = storage.map.get(PERMISSION_SHADOW_KEY) as PermissionShadowRecord[]
    expect(records[0]).toMatchObject({ recommendation: "reject", model: "jev-1.13" })
  })
})
