// Disposable host process. The only communication after create is a one-way
// test witness, never a container handle or a controller acknowledgement.
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { writeSync } from "node:fs"
import { join } from "node:path"
import { openObjectiveReader } from "../../bench/hybrid/storage/objective-stow.mjs"
import { openStandaloneConversationStorage, type StandaloneConversationStorage } from "../../scripts/standalone-conversation-storage"
import { createStandaloneNativeLifecycle, PODMAN_CREATE_INTENT, type PodmanAuthorization } from "../../scripts/standalone-native-lifecycle"
import { boundWorkspaceTransaction, openStandaloneWorkspaceOwnership } from "../../scripts/standalone-workspace-ownership"
import { EMBEDDED_MARKER, SESSION_OWNER_KEY } from "../../src/conversation/session-owner"
import type { ConversationState } from "../../src/state"
import { withOfflineImage } from "../standalone-podman-fixture"

export const owner: ConversationState = {
  phase: "running", turnID: "turn_active", sessionID: "session_active",
  budgetReservation: { reservationID: "hold_active", date: "2026-12-03", dispatched: true },
  seen: [], pending: {},
}

type Intent = NonNullable<ReturnType<PodmanAuthorization>>

export async function prepareTurn(original: StandaloneConversationStorage, intent: Intent) {
  await original.transaction(async tx => {
    await tx.put(SESSION_OWNER_KEY, EMBEDDED_MARKER)
    await tx.put("conversationJobEpoch", intent.epoch)
    await tx.put("state", { ...owner, turns: [{ id: intent.turnID, sessionID: intent.sessionID,
      reservationID: intent.operationID, state: "running", startedAt: 1 }] })
  })
  return openStandaloneWorkspaceOwnership({
    fence: original.fence,
    transaction: (run, current, fence) => original.transaction(tx => run(tx), current, fence),
  })
}

export function sha(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

export function pinnedPlan(stowWorkspaceID: string, stowRevision: string, identity: { executionID: string; imageDigest: string; generation: string }) {
  const plan = { ...identity, stowWorkspaceID, stowRevision,
    turnID: "turn_active", sessionID: "session_active", operationID: "hold_active", epoch: 3 }
  return { ...plan, phase: "create_requested" as const, planDigest: `sha256:${sha(JSON.stringify(plan))}` }
}

async function crash(root: string, workspaceID: string, { executionID, digest }: { executionID: string; digest: string },
  create?: (generation: string) => Promise<string>) {
  const handle = await openStandaloneConversationStorage(join(root, "controller"), workspaceID)
  const stow = await openObjectiveReader(root, workspaceID)
  const intent = pinnedPlan(workspaceID, await stow.head(), { executionID, imageDigest: digest, generation: "1" })
  await stow.read(intent.stowRevision)
  await stow.close()
  const workspace = await prepareTurn(handle, intent)
  const { turnID, sessionID, operationID } = intent
  await workspace.bindTurn({ turnID, sessionID, operationID })
  const lifecycle = createStandaloneNativeLifecycle({ store: { get: async () => owner }, current: () => true,
    bound: boundWorkspaceTransaction(handle), authorizePodman: () => intent })
  assert.equal(await lifecycle.recordNativeCreate(), "recorded")
  assert.deepEqual(await handle.storage.get(PODMAN_CREATE_INTENT), intent)
  // The SQLite transaction has committed. Stop at the return boundary inside
  // the creator: no handle reaches the host, and its lease is not closed.
  const witness = create ? sha(await create(intent.generation)) : null
  writeSync(1, JSON.stringify({ executionID, digest, witness }))
  process.kill(process.pid, "SIGKILL")
}

if (import.meta.main) {
  const [, , root, workspaceID, mode] = process.argv
  assert.ok(root && workspaceID)
  if (mode === "stopped") await withOfflineImage((id, digest, create) => crash(root, workspaceID, { executionID: id, digest }, create))
  else if (mode === "ledger-only") await crash(root, workspaceID, { executionID: randomUUID(), digest: `sha256:${"b".repeat(64)}` })
  else throw new Error("Unknown creator fixture mode")
}
