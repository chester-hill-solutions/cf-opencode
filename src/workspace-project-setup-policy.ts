import type { Env } from "./env"
import { CHECK_UUID } from "./workspace-check-dispatch"
import { parseWorkspaceProjectSetupApproval, workspaceProjectSetupApprovalSHA256, type WorkspaceProjectSetupApproval } from "./workspace-project-setup-report"

export interface WorkspaceProjectSetupConfig { collectorID: string; approval: WorkspaceProjectSetupApproval; approvalSHA256: string }

function invalidTokenCharacter(character: string): boolean {
  const code = character.charCodeAt(0)
  return code < 32 || code === 127 || /\s/.test(character)
}

function projectCollectorID(env: Env): string | undefined {
  const { CHECK_COLLECTOR_TOKEN: token, CHECK_COLLECTOR_ID: collectorID } = env
  if (!token || token.length < 32 || token === env.API_TOKEN || token === env.MCP_TOKEN || [...token].some(invalidTokenCharacter)) return
  return collectorID && CHECK_UUID.test(collectorID) ? collectorID : undefined
}

export function workspaceProjectSetupConfig(env: Env): WorkspaceProjectSetupConfig | undefined {
  const collectorID = projectCollectorID(env), value = env.CHECK_PROJECT_SETUP_APPROVAL
  if (!collectorID || !value || new TextEncoder().encode(value).byteLength > 8192) return
  try {
    const approval = parseWorkspaceProjectSetupApproval(JSON.parse(value))
    if (approval.profile.checker.platform !== (env.CHECK_RUNNER_PLATFORM ?? "linux/amd64")) return
    return { collectorID, approval, approvalSHA256: workspaceProjectSetupApprovalSHA256(approval) }
  } catch { return undefined }
}
