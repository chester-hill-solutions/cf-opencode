import { join } from "node:path"

/** The product rehearsal passes only workspaceRoot to the agent session. */
export function controllerPaths(root: string) {
  const providerState = join(root, "provider-state")
  return {
    workspaceRoot: join(root, "checkout"),
    providerState,
    ledgerStateDirectory: join(providerState, "workspace-ledger"),
    stateDirectory: join(providerState, "conversation"),
    settingsDirectory: join(providerState, "settings"),
  }
}
