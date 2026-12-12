/** Evidence from the local branch pilot only. No bearer token, transcript, patch or real repository. */
export interface PilotWorker {
  slot: "contract" | "consumer"
  workingBranch: string
  turnID: string
  workURL: string
  commit: string
  tree: string
  paths: string[]
  observedContractSHA256: string
  state: "queued"
}

export interface PilotCheck {
  consumerTree?: string
  evidence?: ReturnType<typeof import("../../src/objective-integration").reviewObjectiveIntegration>
  commit: string
  tree: string
  checkerSHA256: string
  contractSHA256: string
  consumerInputSHA256: string
  accepted: boolean
  findings: string[]
}

export interface PilotReceipt {
  kind: "local-objective-pilot"
  runID: string
  repository: string
  baseCommit: string
  goal: string
  workers: PilotWorker[]
  integration: PilotCheck
  history: PilotCheck[]
  coordination: import("./objective-witness").Witness["coordination"]
  recovered: { slot: "contract"; turnID: string; originalAdmissionCount: number; oldGrantRejected: boolean }
  usage: { providerCalls: 0; paidUSD: 0; spendCeilingUSD: 0 }
  publication: "simulated-only"
  limitations: string[]
}
