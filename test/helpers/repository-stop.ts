import { readStopObservation } from "../../src/conversation/turn-observation"
import { runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { Env } from "../../src/env"
import { objectiveDecisionPacket } from "../../src/objective-acceptance"
import { readSession, recoverRepositoryCall } from "../../src/provider-channel/repository-broker-calls"
import { repositorySpend } from "../../src/provider-channel/repository-spend"
import { ConversationStore } from "../../src/state"
import type { AgentRef } from "../../src/tenancy"
import { browser } from "./agent-switch"
import { repositoryFixture } from "./repository-fixture"

type Owner = Parameters<typeof browser>[1] & AgentRef
async function prepare(env: Env, owner: Owner) {
  const client = browser(env, owner)
  const view = await client.read()
  const fixture = await repositoryFixture(owner)
  const { current, stub } = fixture
  const { call, confirm } = await fixture.start()
  await confirm()
  const path = "/api/conversations/" + encodeURIComponent(current.key) + "/turns/" + current.turnID + "/cancel"
  const stop = () => client.call(view, path, {})
  const restart = () => expect(runInDurableObject(stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  const readTurn = () => runInDurableObject(stub(), (_, ctx) => new ConversationStore(ctx.storage).getTurn(current.turnID))
  return { ...fixture, call, client, view, stop, path, restart, readTurn }
}

export function registerBoundStops(environment: () => Env, login: () => Promise<Owner>) {
  it("shows already_started without private coding details and refuses public text dispatch", async () => {
    const owner = await login()
    const client = browser({ ...environment(), PROVIDER_CHANNEL_MODES: "brokered-both" }, owner)
    const view = await client.read()
    try {
      const { goal, admit } = await repositoryFixture(owner)
      const path = "/api/objectives/" + goal.record.objectiveID
      expect(await (await client.call(view, path)).json()).toMatchObject({ availability: "ready" })
      expect((await admit()).created).toBe(true)
      const response = await client.call(view, path)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ...goal.record, availability: "already_started", execution: null,
        decision: await objectiveDecisionPacket(goal.record) })
      const body = { schemaVersion: 1, profile: "one-response-v1", expectedRevision: 1 }
      expect((await client.call(view, path + "/dispatch", body)).status).toBe(409)
      expect(await (await goal.settings().fetch("https://settings/usage/today")).json()).toMatchObject({ costUSD: 0, reservedUSD: 0 })
      expect(fetch).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it("seals a cold private broker through the selected Work turn without inventing observed stop or settlement", async () => {
    const env = environment()
    const owner = await login()
    const other = browser(env, await login())
    try {
      const { client, view, stop, path, restart, readTurn, host, call } = await prepare(env, owner)
      expect((await other.call(await other.read(), path, {})).status).toBe(403)
      expect((await client.call({ ...view, csrfToken: "wrong" }, path, {})).status).toBe(403)
      const missing = await client.call(view, path.replace("turn_synthetic", "turn_unknown"), {})
      expect(missing.status).toBe(404)
      expect((await call("before")).status).toBe(200)
      await restart()
      const result = await stop()
      expect(result.status).toBe(202)
      expect(await result.json()).toEqual({ ok: true,
        cancellation: { requested: true, observedStop: false, queuedCleared: false, settled: false } })
      await restart()
      expect((await stop()).status).toBe(409)
      expect((await call("next")).status).toBe(403)
      expect((await readTurn())?.cancellation).toMatchObject({ requested: true, observedStop: false, settled: false })
      expect(await repositorySpend(host)).toMatchObject({ stop: "requested", knownUSD: expect.closeTo(0.0000019, 15), ledgerConfirmed: true })
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })

  it.each([true, false])("seals in-flight private broker work and recovers known=%s after restart", async known => {
    try {
      const { stop, call, restart, readTurn, host, stub, current, client, view, path } = await prepare(environment(), await login())
      vi.mocked(fetch).mockImplementationOnce(async () => {
        expect((await stop()).status).toBe(202)
        if (!known) throw new Error("Provider acknowledgement lost")
        return Response.json({
          choices: [{ message: { role: "assistant", content: "late" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        })
      })
      const late = await call("sent")
      expect(late.status).toBe(known ? 403 : 502)
      expect(await late.text()).toBe("")
      await restart()
      await recoverRepositoryCall(host)
      expect((await readSession(host)).stop).toBe("requested")
      expect((await readTurn())?.cancellation).toMatchObject({ requested: true, observedStop: false, settled: false })
      expect(await repositorySpend(host)).toMatchObject({
        costUSD: known ? 0.00002 : null, ledgerConfirmed: known, unconfirmedReservationUSD: known ? 0 : 0.266,
      })
      // Closing the ordinary Work turn must not hide a pending private hold.
      await runInDurableObject(stub(), async (_instance, ctx) => {
        const store = new ConversationStore(ctx.storage)
        await store.settleTurnRecord(current.turnID, true)
        await store.patch({ phase: "idle" })
        expect((await readStopObservation(ctx.storage, store))?.settled).toBe(known ? true : null)
      })
      await restart()
      const status = await client.call(view, path.slice(0, -"/cancel".length))
      expect(status.status).toBe(200)
      expect(await status.json()).toMatchObject({ turn: {
        id: current.turnID, cancellation: { requested: true, observedStop: false, settled: known },
        accounting: { state: known ? "settled" : "unknown" },
      } })
      expect((await readTurn())?.cancellation).toMatchObject({ requested: true, observedStop: false, settled: known })
      expect((await call("different request")).status).toBe(403)
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })
}
