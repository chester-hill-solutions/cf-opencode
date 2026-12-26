import { STATE_METADATA_FIELDS, type ConversationState } from "../conversation-state.js"
import { hasBenignSlackControlHistory } from "../state-events.js"
import {
  parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryImportIdentity, sameWorkspaceRepositorySelection,
  type WorkspaceRepositoryBinding, type WorkspaceRepositoryImportIdentity, type WorkspaceRepositoryReceipt,
  type WorkspaceRepositorySelection,
} from "../workspace-repository.js"
import { callOut, wasm } from "./runtime.js"
import type { AckFact, FreshFact } from "./wasm-state-repository.js"

const fields = callOut(wasm.state_repository_fields).split(",")
const freshFacts: Record<Exclude<FreshFact, 2>, (state: ConversationState) => boolean> = {
  3: state => state.phase === undefined,
  4: state => state.phase === "idle",
  5: state => state.seen.length === 0,
  6: state => Object.keys(state.pending).length === 0,
  7: state => (state.queue?.length ?? 0) === 0,
  8: state => Object.keys(state.permissionNotifications ?? {}).length === 0,
  9: state => (state.announcedForms?.length ?? 0) === 0,
  10: state => state.slackEngaged !== true,
  11: state => state.slackControlHistory === undefined,
  12: state => state.containerStarts === undefined,
  13: state => state.containerStarts === 0,
}

export function freshWorkspaceRepositoryState(state: ConversationState): boolean {
  const allowed = new Set([...STATE_METADATA_FIELDS, ...fields])
  const benign = hasBenignSlackControlHistory(state)
  const known = !Object.entries(state).some(([key, value]) => value !== undefined && !allowed.has(key))
  let step = wasm.state_repository_fresh(2, known, benign)
  while (step !== 0 && step !== 1) step = wasm.state_repository_fresh(step, freshFacts[step](state), benign)
  return step === 1
}

function storedBinding(state: ConversationState): WorkspaceRepositoryBinding | undefined {
  try { return parseWorkspaceRepositoryBinding(state.workspaceRepository) }
  catch { return undefined }
}

export function repositorySelection(state: ConversationState, canonical: WorkspaceRepositorySelection, candidate: WorkspaceRepositoryBinding) {
  const stage = wasm.state_repository_select(0, state.workspaceRepository !== undefined)
  if (stage === 5) {
    const binding = storedBinding(state)
    const action = wasm.state_repository_select(stage, binding !== undefined && sameWorkspaceRepositorySelection(binding, canonical))
    const kind: "existing" | "conflict" = action === 1 ? "existing" : "conflict"
    return { result: binding ? { kind, binding } : { kind } }
  }
  if (wasm.state_repository_select(2, freshWorkspaceRepositoryState(state)) === 4) {
    return { next: { ...state, workspaceRepository: candidate }, result: { kind: "selected" as const, binding: candidate } }
  }
  return { result: { kind: "busy" as const } }
}

interface Evidence {
  state: ConversationState
  binding: WorkspaceRepositoryBinding | undefined
  receipt: WorkspaceRepositoryReceipt
  identity?: WorkspaceRepositoryImportIdentity
}

const ackFacts: Record<AckFact, (input: Evidence) => boolean> = {
  3: ({ binding, receipt }) => binding?.bindingID === receipt.bindingID,
  4: ({ binding, receipt }) => binding !== undefined && sameWorkspaceRepositorySelection(binding, receipt),
  5: ({ binding, receipt }) => binding?.baseCommit === receipt.baseCommit,
  6: ({ identity, receipt }) => identity?.bindingID === receipt.bindingID,
  7: ({ identity, receipt }) => identity?.commit === receipt.baseCommit,
  8: ({ state }) => state.workspaceRepositoryImport === undefined,
  9: ({ state, identity }) => {
    let prior: WorkspaceRepositoryImportIdentity
    try { prior = parseWorkspaceRepositoryImportIdentity(state.workspaceRepositoryImport) }
    catch { return false }
    return JSON.stringify(prior) === JSON.stringify(identity)
  },
}

export function repositoryAcknowledgement(state: ConversationState, receipt: WorkspaceRepositoryReceipt, identity?: WorkspaceRepositoryImportIdentity) {
  const binding = storedBinding(state)
  const input = { state, binding, receipt, identity }
  let step: AckFact | 0 | 1 | 2 = 3
  while (step !== 0 && step !== 1 && step !== 2) {
    step = wasm.state_repository_ack(identity !== undefined, binding?.status === "bound", step, ackFacts[step](input))
  }
  if (step !== 1) return { result: step === 2 }
  const next = { ...state, workspaceRepository: receipt, ...(identity ? { workspaceRepositoryImport: identity } : {}) }
  return { next, result: true }
}
