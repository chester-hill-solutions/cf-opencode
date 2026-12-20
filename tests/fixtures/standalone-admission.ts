import { openStandaloneSessionAdmission, type StandaloneSessionAdmissionOptions } from "../../scripts/standalone-session-admission"

const pending = async () => false
export function unexpected(): never { throw new Error("No live session, provider or accounting call expected") }

export function openAdmission(stateDirectory: string, conversationID: string,
  bindings: Pick<StandaloneSessionAdmissionOptions, "checkpointRetry" | "leaseRenewal" | "idleProbe">,
  settings: StandaloneSessionAdmissionOptions["settings"] = { fetch: unexpected }) {
  return openStandaloneSessionAdmission({
    conversationID, stateDirectory, workspaceDirectory: stateDirectory, ...bindings,
    settings, beforeDispatch: unexpected,
    recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
      workspacePending: pending, providerRepairPending: pending, upgradePending: pending },
    delivery: { event: unexpected, count: unexpected, waitUntil: unexpected },
    openCode: { createSession: unexpected, getSession: unexpected, context: unexpected, prompt: unexpected },
  })
}
