import { scriptedFixturePlugin } from "./provider"
import { workspaceCode } from "./workspace-fixture"
export { ledgerWorkspaceFiles } from "./workspace-fixture"

export function workspaceFixturePlugin(countCall: () => Promise<void>) {
  return scriptedFixturePlugin(countCall, workspaceCode)
}
