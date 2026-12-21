import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { openStandaloneHostStorage } from "../scripts/standalone-host-storage"
import { standaloneMemory } from "../scripts/standalone-memory"
import { exerciseNoteTransactions } from "./fixtures/memory-transactions"

test("checked Settings notes survive cold restart with original IDs and no deleted entry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-notes-"))
  const agent = { tenantID: "north", agentID: "one" }
  try {
    await provisionStandaloneConversationStorage(directory)
    const host = await openStandaloneHostStorage(directory)
    const notes = standaloneMemory(host, agent)
    const retained = await exerciseNoteTransactions(notes).finally(() => host.close())
    const reopened = await openStandaloneHostStorage(directory)
    try {
      await expect(notes.remember("team", "stale")).rejects.toThrow()
      expect(await standaloneMemory(reopened, agent).context("U1")).toEqual(retained)
      for (const peer of [{ ...agent, tenantID: "south" }, { ...agent, agentID: "two" }]) {
        expect(await standaloneMemory(reopened, peer).context("U1")).toEqual({ team: [], user: [] })
      }
    } finally { await reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
