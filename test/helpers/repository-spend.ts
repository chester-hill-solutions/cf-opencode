import { expect, it, vi } from "vitest"
import type { RepositoryHost, RepositoryTurn } from "../../src/provider-channel/repository-broker-authority"
import { readSession, recoverRepositoryCall, stopRepositoryBroker, update } from "../../src/provider-channel/repository-broker-calls"
import { reserveModel } from "../../src/provider-channel/model"
import { repositorySpend } from "../../src/provider-channel/repository-spend"

type Start = {
  confirm(): Promise<void>
  call(text?: string, credential?: string, extra?: object): Promise<Response>
}
type Exercise = (run: (fixture: {
  host: RepositoryHost; current: RepositoryTurn; prepare(): Promise<unknown>; start(): Promise<Start>
}) => Promise<void>) => Promise<void>

function response(message: object, input = 100, output = 20) {
  return Response.json({
    choices: [{ message, finish_reason: "tool_calls" in message ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
  })
}

const assistant = { role: "assistant", content: "Done" }
const step = (name: string) => ({
  role: "assistant", content: null,
  tool_calls: [{ id: "call_" + name, type: "function", function: { name, arguments: "{}" } }],
})

function repeatTools(run: Exercise, today: () => Promise<unknown>) {
  it("accounts read, patch and finish across the exact three-call bound without inferring a fourth", () =>
    run(async ({ host, current, start }) => {
      current.snapshot.grant.budgetUSD = current.snapshot.parent.budgetUSD = 0.798
      const { confirm, call } = await start()
      await confirm()
      const messages: object[] = [{ role: "user", content: "sensitive synthetic goal" }]
      const tools = ["read", "patch"].map(name => ({ type: "function", function: { name } }))
      for (const name of ["read", "patch"]) {
        const message = step(name)
        vi.mocked(fetch).mockResolvedValueOnce(response(message))
        expect((await call("", undefined, { messages, tools })).status).toBe(200)
        messages.push(message, { role: "tool", tool_call_id: "call_" + name, content: "sensitive tool output" })
      }
      vi.mocked(fetch).mockResolvedValueOnce(response(assistant, 200, 40))
      expect((await call("", undefined, { messages, tools })).status).toBe(200)
      expect((await call("another")).status).toBe(403)
      const spend = await repositorySpend(host)
      expect(spend).toMatchObject({
        objectiveID: current.intent.objectiveID, turnID: current.turnID, slot: current.intent.slot,
        stop: "call_limit", envelopeUSD: 0.798, costUSD: 0.00008, overEnvelope: false, ledgerConfirmed: true,
        attempts: [{ input: 100, output: 20 }, { input: 100, output: 20 }, { input: 200, output: 40 }],
      })
      expect(JSON.stringify(spend)).not.toContain("sensitive")
      expect(new Set(spend.attempts.map(a => a.reservationID)).size).toBe(3)
      expect(await today()).toMatchObject({ reservedUSD: 0, admittedUSD: spend.costUSD })
      expect(fetch).toHaveBeenCalledTimes(3)
      for (const [outbound] of vi.mocked(fetch).mock.calls) {
        expect(await (outbound as Request).json()).toMatchObject({ max_completion_tokens: 4096, store: false })
      }
    }))
}

export function exerciseSpend(run: Exercise, settings: Pick<Fetcher, "fetch">) {
  const today = async () => (await settings.fetch("https://settings/usage/today")).json()
  repeatTools(run, today)
  it("refuses admission when a parent cannot cover prior spend and all sibling envelopes", () =>
    run(async ({ current, prepare }) => {
      current.snapshot.parent.slots.push("sibling")
      current.snapshot.parent.budgetUSD = 1.69
      current.snapshot.budget.spentUSD = 0.1
      await expect(prepare()).rejects.toThrow()
      current.snapshot.parent.budgetUSD = 1.696
      await prepare()
      expect(fetch).not.toHaveBeenCalled()
    }))

  it("refuses a child below the three-call allowance, including previous commitments", () =>
    run(async ({ current, prepare }) => {
      current.snapshot.grant.budgetUSD = 0.8
      current.snapshot.budget.reservedUSD = 0.003
      await expect(prepare()).rejects.toThrow()
      current.snapshot.budget.reservedUSD = 0.002
      await prepare()
      expect(fetch).not.toHaveBeenCalled()
    }))

  it.each([true, false])("retires an interrupted reservation without opening a new one (acquired=%s)", acquired =>
    run(async ({ host, start }) => {
      const { confirm, call } = await start()
      await confirm()
      const id = crypto.randomUUID()
      const { actor } = await readSession(host)
      await update(host, saved => saved.calls.push({ id, phase: "reserving", digest: "d".repeat(64) }))
      if (acquired) expect(typeof await reserveModel(host.env, actor, id)).toBe("object")
      expect(await today()).toMatchObject({ reservedUSD: acquired ? 0.266 : 0 })
      expect(await repositorySpend(host)).toMatchObject({ ledgerConfirmed: false, unconfirmedReservationUSD: 0.266 })
      await recoverRepositoryCall(host)
      await recoverRepositoryCall({ ...host })
      expect(await repositorySpend(host)).toMatchObject({ stop: "recovery", costUSD: 0, ledgerConfirmed: true })
      expect(await reserveModel(host.env, actor, id)).toBe(409)
      expect(await today()).toMatchObject({ reservedUSD: 0, admittedUSD: 0 })
      expect((await call("replay")).status).toBe(403)
      expect(fetch).not.toHaveBeenCalled()
    }))

  it("records daily refusal without acquiring a phantom hold on recovery", () =>
    run(async ({ host, start }) => {
      const { confirm, call } = await start()
      await confirm()
      vi.mocked(fetch).mockResolvedValueOnce(response(assistant, 300000, 10))
      expect((await call()).status).toBe(200)
      // A different reservation consumes headroom after the first paid step.
      const sibling = { reservationID: "sibling", conversationID: "other", costUSD: 0.7 }
      const hold = await settings.fetch("https://settings/usage/reserve", { method: "POST", body: JSON.stringify(sibling) })
      expect(hold.ok).toBe(true)
      expect((await call("next")).status).toBe(429)
      expect((await recoverRepositoryCall(host))?.phase).toBe("declined")
      expect((await call("again")).status).toBe(403)
      expect(await repositorySpend(host)).toMatchObject({ stop: "budget", costUSD: 0.0600075, ledgerConfirmed: true })
      expect(await today()).toMatchObject({ reservedUSD: 0.7, admittedUSD: 0.7 + 0.0600075 })
      expect(fetch).toHaveBeenCalledTimes(1)
    }))

  it("seals the turn just before outbound send after the hold was obtained", () =>
    run(async ({ host, start }) => {
      const { confirm, call } = await start()
      await confirm()
      const original = host.current
      host.current = async () => {
        if ((await readSession(host)).calls.length) await stopRepositoryBroker(host)
        return original()
      }
      expect((await call()).status).toBe(502)
      host.current = original
      expect((await call("new")).status).toBe(403)
      expect(await repositorySpend(host)).toMatchObject({ stop: "requested", ledgerConfirmed: true, costUSD: 0 })
      expect(await today()).toMatchObject({ reservedUSD: 0, admittedUSD: 0 })
      expect(fetch).not.toHaveBeenCalled()
    }))

  it("blocks a provider request when the exact hold disappears during final authorization", () =>
    run(async ({ host, start }) => {
      const { confirm, call } = await start()
      await confirm()
      const original = host.current
      host.current = async () => {
        const hold = (await readSession(host)).calls[0]?.hold
        if (hold) await settings.fetch("https://settings/usage/release", { method: "POST", body: JSON.stringify(hold) })
        return original()
      }
      expect((await call()).status).toBe(502)
      expect(await repositorySpend(host)).toMatchObject({ stop: "refused", costUSD: 0, ledgerConfirmed: true })
      expect(fetch).not.toHaveBeenCalled()
    }))

  it("accounts a late provider charge after a stop without returning tool output or reopening", () =>
    run(async ({ host, start }) => {
      const { confirm, call } = await start()
      await confirm()
      vi.mocked(fetch).mockImplementationOnce(async () => {
        await stopRepositoryBroker(host)
        await stopRepositoryBroker(host)
        expect(await repositorySpend(host)).toMatchObject({ stop: "requested", costUSD: null, ledgerConfirmed: false })
        return response(step("patch"))
      })
      const result = await call()
      expect(result.status).toBe(403)
      expect(await result.text()).toBe("")
      await recoverRepositoryCall({ ...host })
      expect((await call("later")).status).toBe(403)
      expect(await repositorySpend(host)).toMatchObject({ stop: "requested", costUSD: 0.00002, ledgerConfirmed: true })
      expect(await today()).toMatchObject({ reservedUSD: 0, admittedUSD: 0.00002 })
      expect(fetch).toHaveBeenCalledTimes(1)
    }))

  it.each([200, 429])("preserves known charges and uncertainty on missing usage (status %i)", status =>
    run(async ({ host, start }) => {
      const { confirm, call } = await start()
      await confirm()
      vi.mocked(fetch).mockResolvedValueOnce(response(assistant))
        .mockResolvedValueOnce(Response.json({}, { status }))
      expect((await call()).status).toBe(200)
      expect((await call("next")).status).toBe(502)
      expect((await recoverRepositoryCall(host))?.phase).toBe("uncertain")
      expect((await call("later")).status).toBe(403)
      expect(await repositorySpend(host)).toMatchObject({
        stop: "unknown", knownUSD: 0.00002, costUSD: null, ledgerConfirmed: false, overEnvelope: null,
      })
      expect(await today()).toMatchObject({ reservedUSD: 0.266, admittedUSD: 0.266 + 0.00002 })
      expect(fetch).toHaveBeenCalledTimes(2)
    }))
}
