import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verifySessionOwner } from "../../src/conversation/session-owner"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../scripts/standalone-conversation-storage"
import { openDisposableIdleService } from "../../scripts/standalone-idle-service"
import { openStandaloneWorkspaceOwnership } from "../../scripts/standalone-workspace-ownership"

export const turn = { turnID: "turn", sessionID: "ses_1", operationID: "operation" }
export const idle = { phase: "idle", sessionID: turn.sessionID, pending: {}, seen: [] }

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "idle-service-"))
  await provisionStandaloneConversationStorage(root)
  const open = () => openStandaloneConversationStorage(root, "idle-service")
  const handle = await open()
  await verifySessionOwner(handle, true)
  const workspace = await openStandaloneWorkspaceOwnership(handle)
  await workspace.bindTurn(turn)
  await handle.storage.put("state", idle)
  const service = await openDisposableIdleService(handle, turn, 5)
  return { root, handle, workspace, service, open, async [Symbol.asyncDispose]() {
    await service[Symbol.asyncDispose]()
    await handle.close()
    await rm(root, { recursive: true, force: true })
  } }
}

export async function health(origin: string) {
  const response = await fetch(origin + "/health", { keepalive: false })
  return response.text()
}
