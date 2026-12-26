import { agentToolEnvironment, type AgentToolEnv } from "../agent-tool-config"
import { z } from "zod"
import { readBoundedJsonResponse } from "../http-json"
import type { ConversationTransactionStorage } from "./mutation"
import { dispatchPromptID, type UseSession } from "./session-host"
import { proveInvocation } from "./slack-dispatch-proof"
import { currentClock, extensionRequest, stateBinding } from "./turn-deadline-clock"
import { requestTurnExtension } from "./turn-deadline-extension"
import { workspaceCheckRequestID } from "./workspace-check-dispatcher"
import type { ConversationState } from "../state"

const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,256}$/)
const invocation = z.strictObject({ sessionID: id, messageID: id, callID: id, minutes: extensionRequest.shape.minutes })

export interface ExtensionHost {
  env: AgentToolEnv
  key?: string
  storage: ConversationTransactionStorage
  warm: UseSession
  generation(): string | undefined
}

function active(state: ConversationState, generation: string) {
  const turn = state.turns?.find(item => item.id === state.turnID)
  if (turn?.runtimeGeneration !== generation || turn.executionBaseline === undefined ||
      turn.delivery !== "queue" || turn.state !== "running" || turn.cancellation?.requested) return
  return { baseline: turn.executionBaseline, digest: turn.digest }
}

async function dispatch(storage: ConversationTransactionStorage, sessionID: string, generation: string) {
  return storage.transaction(async tx => {
    const state = await tx.get<ConversationState>("state")
    const binding = state && stateBinding(state)
    if (!binding?.turnID || state?.sessionID !== sessionID || state.phase !== "running") return
    const turn = active(state, generation)
    if (!turn) return
    const current = await currentClock(tx, binding)
    if (!current?.clock.maxActiveMs) return
    return { binding, ...turn, promptID: dispatchPromptID(binding.reservationID) }
  })
}

/** Only a live call in the warm host's own log can propose. No caller-supplied dispatch or authority. */
export async function proposeTurnExtension(host: ExtensionHost, request: Request, token?: string) {
  if (!agentToolEnvironment(host.env, host.key, token).ABOITEAU_TOOL_TOKEN) return false
  const parsed = invocation.safeParse(await readBoundedJsonResponse(new Response(request.body), 2048, 5000))
  if (!parsed.success) return false
  const { minutes, ...call } = parsed.data
  return host.warm(async client => {
    const runtimeGeneration = host.generation()
    if (!runtimeGeneration) return false
    const original = await dispatch(host.storage, call.sessionID, runtimeGeneration)
    if (!original) return false
    const { binding } = original
    const requestID = await workspaceCheckRequestID("turn-extension-v1", JSON.stringify([
      binding.turnID, binding.reservationID, runtimeGeneration, call.sessionID, call.messageID, call.callID,
    ]))
    await proveInvocation(client, call, original, minutes)
    if (host.generation() !== runtimeGeneration) return false
    const input = { minutes, requestID, runtimeGeneration, sessionID: call.sessionID }
    return await requestTurnExtension(host.storage, { binding, input }) === "pending"
  })
}
