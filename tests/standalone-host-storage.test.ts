import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  openHostScope, openStandaloneHostStorage,
} from "../scripts/standalone-host-storage"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { StandaloneLedgerStaleGenerationError } from "../scripts/standalone-workspace-ledger"

test("disposable host scopes share one fenced transaction owner and remain isolated", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-host-storage-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const host = await openStandaloneHostStorage(directory)
    const conversation = host.conversation("conversation:one")
    const settings = host.settings("settings:agent")
    const peer = host.conversation("conversation:two")
    expect(conversation.fence).toEqual(host.fence)
    expect(settings).toBeDefined()
    await expect(openHostScope(directory + "-wrong", "conversation:one", host)).rejects.toThrow("directory mismatch")
    await expect(openHostScope(directory, "conversation:one", { ...host })).rejects.toThrow("directory mismatch")

    await conversation.transaction(async tx => {
      await tx.put("state", { turnID: "turn-original" })
      await tx.put("wake", { turnID: "turn-original" })
    }, undefined, host.fence)
    await peer.storage.put("state", { turnID: "peer" })
    expect(await conversation.storage.get("state")).toEqual({ turnID: "turn-original" })
    expect(await peer.storage.get("state")).toEqual({ turnID: "peer" })

    await expect(peer.transaction(async tx => {
      await tx.put("state", "late")
      await peer.close()
    })).rejects.toThrow()
    await expect(peer.storage.put("state", "retired")).rejects.toThrow("retired")
    expect(await host.conversation("conversation:two").storage.get("state")).toEqual({ turnID: "peer" })
    await host.close()
    await expect(conversation.storage.put("after-close", true)).rejects.toThrow()
    const next = await openStandaloneHostStorage(directory)
    await expect(next.conversation("conversation:one").transaction(tx => tx.put("stale", true), undefined, host.fence))
      .rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    expect(await next.conversation("conversation:one").storage.get("state"))
      .toEqual({ turnID: "turn-original" })
    await next.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
