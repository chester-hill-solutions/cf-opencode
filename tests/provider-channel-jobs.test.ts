import { expect, spyOn, test } from "bun:test"
import { backend } from "../src/blood/backend"

const { providerAlarm } = await import("../src/provider-channel/jobs" as string) as {
  providerAlarm(storage: object, env: object): Promise<boolean>
}
const model = await import("../src/provider-channel/model" as string) as {
  settleModel(env: object, agent: object, hold: object, charge: object): Promise<void>
}
const result = { content: "synthetic reply", finishReason: "content_filter" }
const charge = { input: 3, output: 2, costUSD: 0.0000013 }
const hold = { date: "2026-01-01", conversationID: "conversation", reservationID: "reservation" }
const agent = { tenantID: "tenant", agentID: "agent" }
const record = { status: "in_progress", created: Math.floor(Date.now() / 1000), extra: "retained" }
const job = {
  record, grant: { mode: "model", agent, hash: "synthetic hash" }, execution: "execution", digest: "synthetic digest",
  expiresAt: Date.now() + 86_400_000, submitted: true, hold, settlement: { result, charge },
}

function fixture(cancel: boolean) {
  const calls: unknown[] = []
  const storage = {
    async get(key: string) {
      calls.push(key)
      return key === "cancel" ? cancel : structuredClone(job)
    },
    async setAlarm(time: number) { calls.push(time === job.expiresAt ? "expiry" : "alarm") },
    async put(key: string, value: object) { calls.push([key, value]) },
    async transaction(write: (txn: object) => Promise<void>) {
      calls.push("begin")
      await write(storage)
      calls.push("commit")
    },
  }
  return { storage, calls }
}

test("recovered report settles before cancellation and removes only owned fields", async () => {
  const settlement = spyOn(model, "settleModel")
  try {
    for (const cancel of [true, false]) {
      const { calls, storage } = fixture(cancel)
      settlement.mockImplementation(async (...args) => { calls.push(["settle", ...args]) })
      expect(await providerAlarm(storage, {})).toBe(true)
      const { hold: _hold, settlement: _report, ...saved } = job
      const final = cancel ? { ...record, status: "cancelled" } : { ...record, status: "incomplete", result }
      expect(calls).toStrictEqual(["provider-job", "alarm", ["settle", {}, agent, hold, charge], "cancel",
        "begin", ["provider-job", { ...saved, record: final }], "expiry", "commit"])
    }
  } finally {
    settlement.mockRestore()
  }
})

test("settlement failure leaves the report durable and only arms recovery", async () => {
  const { calls, storage } = fixture(false)
  const settlement = spyOn(model, "settleModel").mockRejectedValue(new Error("ledger unavailable"))
  try {
    expect(await providerAlarm(storage, {})).toBe(true)
    expect(calls).toEqual(["provider-job", "alarm", "alarm"])
    expect(settlement).toHaveBeenCalledTimes(1)
  } finally {
    settlement.mockRestore()
  }
})

test("a denied model dispatch checkpoints a rejection before releasing the hold", () => {
  const { channelJobPlan } = backend
  for (const facts of [{ stage: "dispatch", cancelled: true }, { stage: "recheck", ok: false }] as const) {
    expect(channelJobPlan(facts)).toMatchObject({ effects: ["reject", "save", "settle"], delay: 2000 })
  }
  expect(channelJobPlan({ stage: "inferred", outcome: "unknown" })).toMatchObject({
    effects: ["failed"], code: "usage_unknown",
  })
})
