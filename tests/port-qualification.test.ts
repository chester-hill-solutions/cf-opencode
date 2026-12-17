import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs, type StandaloneSessionWake } from "../scripts/standalone-session-jobs"
import { unresolvedDispatch } from "../scripts/standalone-session-recovery"
import { ConversationStore } from "../src/state"
import type { TurnRecord } from "../src/turns"
import { input, responseReader, sessionRequest } from "./fixtures/fetch-session"
import { accepted, launch, token } from "./fixtures/port-host"

async function interrupt(directory: string, mode: "submit" | "interrupt") {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install",
    join(import.meta.dir, "fixtures/port-host.ts"), directory, mode], { env: {}, stderr: "inherit", stdout: "ignore" })
  const timeout = setTimeout(() => child.kill("SIGTERM"), 15_000)
  try {
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
  } finally { clearTimeout(timeout) }
}

async function waitForOutcome(store: ConversationStore, mode: "unknown" | "settle") {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const state = await store.get()
    if (mode === "settle" ? state.turns?.[0]?.state === "completed" : unresolvedDispatch(state)) return state
    await Bun.sleep(50)
  }
  throw new Error("No autonomous " + mode + " outcome: " + JSON.stringify(await store.get()))
}

for (const mode of ["settle", "unknown"] as const) {
  test("private Fetch: committed queue → process loss → autonomous " + mode + " → reconnect", async () => {
    const directory = await mkdtemp(join(tmpdir(), "port-join-"))
    let host
    try {
      await provisionStandaloneConversationStorage(directory)
      await interrupt(directory, "submit")
      for (const tenant of ["default", "second"]) {
        expect(await Bun.file(accepted(directory, tenant)).exists()).toBe(false)
      }
      if (mode === "unknown") await interrupt(directory, "interrupt")
      const current = host = await launch(directory, mode)
      // Read-only witnesses. Neither actor gets traffic until both outcomes exist.
      const outcomes = await Promise.all(current.scopes.map(async scope => {
        const { tenant, actor } = scope
        const { turn, wake } = JSON.parse(await readFile(join(directory, tenant + ".receipt"), "utf8")) as {
          turn: TurnRecord; wake: StandaloneSessionWake
        }
        const store = new ConversationStore(actor.storage)
        const state = await waitForOutcome(store, mode)
        expect(state.turns).toHaveLength(1)
        expect(state.turns?.[0]).toMatchObject({ id: turn.id, digest: turn.digest })
        const operation = (await readFile(join(directory, tenant + ".reserved"), "utf8")).trim()
        expect(operation).toMatch(/^\S+$/)
        expect(await readFile(accepted(directory, tenant), "utf8")).toBe("msg_" + operation + "\n")
        if (mode === "unknown") {
          expect(unresolvedDispatch(state)).toMatchObject({ operationID: operation, outcome: "unknown" })
        } else {
          expect((await store.readTurnOutput(turn.id))?.reply).toBe(tenant + " final")
        }
        return { ...scope, turn, wake, operation }
      }))
      expect(new Set(outcomes.map(o => o.turn.id)).size).toBe(2)
      expect(new Set(outcomes.map(o => o.operation)).size).toBe(2)
      for (const { tenant, address, actor, ledger, turn, wake, operation } of outcomes) {
        const other = tenant === "default" ? "second" : "default"
        const send = (action: string, body?: unknown) =>
          current.fetch(sessionRequest(tenant, token(tenant), action, { body, headers: { "last-event-id": "0" } }))
        expect((await current.fetch(sessionRequest(tenant, token(other), "turns/" + turn.id))).status).toBe(401)
        const late = actor.transaction(async tx => {
          const jobs = standaloneSessionJobs(tx)
          const before = await jobs.pending()
          expect(await jobs.acknowledge(wake.kind, wake.token)).toBe(false)
          expect(await jobs.pending()).toEqual(before)
        })
        const [replay, retry, events] = await Promise.all([send("messages/replay", input), send("messages", input), send("events"), late])
        for (const response of [replay, retry]) {
          expect(await response.json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
        }
        const stream = responseReader(events)
        let text = ""
        try {
          while (!text.includes(": connected")) {
            const chunk = await stream.read()
            if (chunk.done) throw new Error("Missing reconnect")
            text += new TextDecoder().decode(chunk.value)
          }
        } finally { await stream.cancel() }
        expect(text).not.toContain(other + " final")
        const holds = await ledger.transaction(tx => tx.list({ prefix: "reservation:" }))
        const usage = await ledger.transaction(tx => tx.list({ prefix: "usage:" }))
        if (mode === "settle") {
          expect(text.match(/event: settled/g)).toHaveLength(1)
          expect(text).toContain(turn.id)
          expect(text).toContain(tenant + " final")
          expect(holds.size).toBe(0)
          expect([...usage.values()]).toEqual([expect.objectContaining({ costUSD: 0.01, input: 2, output: 1 })])
          expect([...usage.keys()][0]).toEndWith(":" + address)
        } else {
          expect(text).not.toContain("event: settled")
          expect([...holds.values()]).toEqual([expect.objectContaining({ conversationID: address, reservationID: operation })])
          expect(usage.size).toBe(0)
        }
        expect(await readFile(accepted(directory, tenant), "utf8")).toBe("msg_" + operation + "\n")
        expect(await readFile(join(directory, tenant + ".reserved"), "utf8")).toBe(operation + "\n")
      }
    } finally {
      await host?.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 35_000)
}
