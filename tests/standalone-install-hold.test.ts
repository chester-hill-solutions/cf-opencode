import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentSettingsName } from "../src/vault"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { openStandaloneHostStorage } from "../scripts/standalone-host-storage"
import { fixtureAgent, fixtureConversationKey, writeFixtureProfile } from "../scripts/standalone-install/fixture"
import { heldTurn, verifyHeldTurn } from "../scripts/standalone-install/hold-evidence"
import { openFixtureHost } from "../scripts/standalone-install/host"

test("the packaged rehearsal refuses ambiguous evidence before replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "held-turn-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const profile = writeFixtureProfile(directory)
    const key = fixtureConversationKey()
    async function submit() {
      const host = await openFixtureHost(directory, profile)
      try {
        const response = await host.fetch(new Request(`http://127.0.0.1:8787/api/conversations/${encodeURIComponent(key)}/messages`, {
          method: "POST", headers: { authorization: "Bearer " + profile.developerToken, "content-type": "application/json" },
          body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
        }))
        expect(response.status).toBe(200)
        return (await response.json() as { turn: { id: string } }).turn.id
      } finally { await host.close() }
    }
    const turnID = await submit()
    const original = await heldTurn(directory, turnID)
    expect(await submit()).toBe(turnID)
    await verifyHeldTurn(directory, original)
    const ledger = await openStandaloneHostStorage(directory)
    try {
      const settings = ledger.conversation(agentSettingsName(fixtureAgent)).storage
      const conversation = ledger.conversation(key).storage
      const prompt = await conversation.get("fixture:prompt")
      await conversation.put("fixture:prompt", { count: 2 })
      await expect(verifyHeldTurn(directory, original)).rejects.toThrow("repeated synthetic prompt")
      await conversation.put("fixture:prompt", prompt)
      const reservation = "reservation:" + key
      const record = await settings.get<object>(reservation)
      await settings.delete(reservation)
      await expect(verifyHeldTurn(directory, original)).rejects.toThrow("Missing Settings evidence")
      await settings.put(reservation, { ...record, costUSD: 0 })
      await expect(verifyHeldTurn(directory, original)).rejects.toThrow("Unexpected Settings evidence")
      await settings.put(reservation, record)
      await settings.put("usage:unexpected", { costUSD: 0.1 })
      await expect(verifyHeldTurn(directory, original)).rejects.toThrow("Extra Settings evidence")
      await settings.delete("usage:unexpected")
      const wake = await conversation.get<{ payload: object }>("sessionJob:turn:observe")
      if (!wake) throw new Error("Missing wake")
      await conversation.put("sessionJob:turn:observe", { ...wake, payload: { ...wake.payload, reservationID: "foreign" } })
      await expect(verifyHeldTurn(directory, original)).rejects.toThrow("Unverified observation owner")
      await conversation.put("sessionJob:turn:observe", wake)
      await verifyHeldTurn(directory, original)
    } finally { await ledger.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
