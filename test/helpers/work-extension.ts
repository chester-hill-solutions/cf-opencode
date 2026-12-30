import { env, runInDurableObject } from "cloudflare:test"
import { expect } from "vitest"
import type { Conversation } from "../../src/conversation"
import type { ConversationScheduler } from "../../src/conversation/scheduler"
import { loadTurnDeadlineClock as load, type TurnDeadlineBinding } from "../../src/conversation/turn-deadline-clock"
import { requestTurnExtension } from "../../src/conversation/turn-deadline-extension"
import type { WorkExtension } from "../../src/questions"
import { browserRequest } from "./agent-switch"
import { AUTH_ORIGIN, browserEnv, type BrowserLogin } from "./isolation-matrix"

const minute = 60_000

interface Dispatch {
  owner: BrowserLogin
  binding: TurnDeadlineBinding
  proposal: { requestID: string; sessionID: string; runtimeGeneration: string; minutes: number }
}

export function stubWorkQuestions(instance: Conversation) {
  const options = Reflect.get(Reflect.get(instance, "controlPlane"), "options")
  options.withWarmClient = (use: (client: unknown) => unknown) => use({
    permission: { list: () => [] }, session: { form: { list: () => [] } },
  })
}

export async function prepareWorkProposal(
  name: string, dispatch: Dispatch, deferObservation: boolean,
  limits = { activeLimitMs: 40 * minute, wallLimitMs: 90 * minute },
) {
  const { owner, proposal, binding } = dispatch
  const fresh = () => env.CONVERSATION.getByName(name)
  const host = browserEnv()
  const path = AUTH_ORIGIN + "/api/conversations/" + encodeURIComponent(name) + "/questions"
  const read = async () => {
    const response = await browserRequest(host, new Request(path, { headers: await owner.headers() }))
    expect(response.status).toBe(200)
    return (await response.json<{ extension: WorkExtension }>()).extension
  }
  await runInDurableObject(fresh(), async (instance, { storage }) => {
    stubWorkQuestions(instance)
    expect(await requestTurnExtension(storage, { binding, input: proposal })).toBe("pending")
  })
  const pending = await read()
  expect(pending).toEqual({ id: expect.stringMatching(/^turn-time-[0-9a-f]{64}$/), turnID: binding.turnID,
    minutes: 15, status: "pending", ...limits })
  const post = async (decision: string, extra = {}, { login = owner, headers = {}, id = pending.id } = {}) =>
    browserRequest(host, new Request(path + "/" + id, {
      method: "POST", headers: await login.headers({ "content-type": "application/json", ...headers }),
      body: JSON.stringify({ turnID: pending.turnID, minutes: pending.minutes, decision, ...extra }),
    }))
  const snapshot = () => runInDurableObject(fresh(), async (instance, { storage }) => {
    const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
    const job = deferObservation ? scheduler.capability.getPayload("turn:observe") : undefined
    if (deferObservation) {
      if (!job) throw new Error("Missing initial turn observation")
      const rows = storage.sql.exec<{ id: string; running: number; time: number; payload: string }>(
        "SELECT id, running, time, payload FROM cf_agents_jobs WHERE capability = ? AND id = ?",
        "conversation-jobs", "turn:observe",
      ).toArray()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: "turn:observe", running: 0, time: job.dueAt })
      expect(JSON.parse(rows[0]?.payload ?? "{}")).toEqual(job)
      expect(await storage.get("conversationJobClaims") ?? {}).not.toHaveProperty("turn:observe")
      const epoch = await storage.get<number>("conversationJobEpoch")
      expect(epoch).toBeGreaterThan(0)
      expect(job).toEqual({
        epoch, dueAt: job.dueAt, reason: "prompt-dispatched", sessionID: proposal.sessionID,
        reservationID: binding.reservationID, reservationDate: binding.reservationDate,
      })
      expect(job.dueAt).toBeGreaterThan(Math.max(Date.now(), binding.runStartedAt + minute))
    }
    return { clock: await load(storage, binding), state: await storage.get("state"), job }
  })
  return { owner, read, post, snapshot, path, host, pending }
}
