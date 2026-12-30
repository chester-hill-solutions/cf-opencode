import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentSettingsName } from "../src/vault"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { openStandaloneHostStorage } from "../scripts/standalone-host-storage"
import { fixtureAgent, fixtureConversationKey, writeFixtureProfile } from "../scripts/standalone-install/fixture"
import { heldTurn, verifyHeldTurn } from "../scripts/standalone-install/hold-evidence"
import { pendingTrial, terminalTrial } from "../scripts/standalone-install/recovery-trial"
import { openFixtureHost } from "../scripts/standalone-install/host"

async function submit(directory: string, profile: ReturnType<typeof writeFixtureProfile>) {
  const key = fixtureConversationKey()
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

test("the packaged rehearsal refuses ambiguous evidence before replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "held-turn-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const profile = writeFixtureProfile(directory)
    const key = fixtureConversationKey()
    const turnID = await submit(directory, profile)
    const original = await heldTurn(directory, turnID)
    expect(await submit(directory, profile)).toBe(turnID)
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
      let starts = 0
      for (const trial of [pendingTrial, terminalTrial]) {
        await expect(trial(directory, original, async () => { starts++ })).rejects.toThrow("Missing Settings evidence")
      }
      expect(starts).toBe(0)
      await settings.put(reservation, { ...record, costUSD: 0 })
      await expect(verifyHeldTurn(directory, original)).rejects.toThrow("Unexpected Settings evidence")
      await settings.put(reservation, record)
      await settings.put("usage:unexpected", { costUSD: 0.1 })
      await expect(verifyHeldTurn(directory, original)).rejects.toThrow("Extra Settings evidence")
      await settings.delete("usage:unexpected")
      const wake = await conversation.get<{ payload: object }>("sessionJob:turn:observe")
      if (!wake) throw new Error("Missing wake")
      await conversation.put("sessionJob:turn:observe", { ...wake, payload: { ...wake.payload, reservationID: "foreign" } })
      await expect(pendingTrial(directory, original, async () => { starts++ })).rejects.toThrow("Unverified observation owner")
      expect(starts).toBe(0)
      await conversation.put("sessionJob:turn:observe", wake)
      await verifyHeldTurn(directory, original)
    } finally { await ledger.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

for (const trial of [pendingTrial, terminalTrial]) {
  test(trial.name + " reopens the checked ledger and consumes only the intended observation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "due-turn-"))
    try {
      await provisionStandaloneConversationStorage(directory)
      const profile = writeFixtureProfile(directory)
      const turnID = await submit(directory, profile)
      await trial(directory, await heldTurn(directory, turnID), async observationMode => {
        const reopened = await openFixtureHost(directory, profile, { observationMode })
        await reopened.close()
      })
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
}

test("a changed usage source blocks the second terminal launch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reported-turn-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const profile = writeFixtureProfile(directory)
    const original = await heldTurn(directory, await submit(directory, profile))
    const starts: string[] = []
    await expect(terminalTrial(directory, original, async observationMode => {
      starts.push(observationMode)
      const reopened = await openFixtureHost(directory, profile, { observationMode })
      await reopened.close()
      const ledger = await openStandaloneHostStorage(directory)
      try {
        await ledger.conversation(agentSettingsName(fixtureAgent)).transaction(async tx => {
          const sources = await tx.list<object>({ prefix: "usage-source:" })
          for (const [key, row] of sources) await tx.put(key, { ...row, costUSD: 0.02 })
        })
      } finally { await ledger.close() }
    })).rejects.toThrow("Unexpected Settings evidence: reported")
    expect(starts).toEqual(["lose-ack"])
  } finally { await rm(directory, { recursive: true, force: true }) }
})
