import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { openStandaloneHostStorage } from "../scripts/standalone-host-storage"
import { standaloneMemory } from "../scripts/standalone-memory"

test("checked Settings notes stay isolated across tenant and agent boundaries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-notes-"))
  const agent = { tenantID: "north", agentID: "one" }
  try {
    await provisionStandaloneConversationStorage(directory)
    const host = await openStandaloneHostStorage(directory)
    try {
      const notes = standaloneMemory(host, agent)
      expect((await notes.remember("user", "private", "U1")).ok).toBe(true)
      expect((await notes.remember("team", "shared")).ok).toBe(true)
      for (const peer of [{ ...agent, tenantID: "south" }, { ...agent, agentID: "two" }]) {
        expect(await standaloneMemory(host, peer).context("U1")).toEqual({ team: [], user: [] })
      }
    } finally { await host.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
