import type { Env } from "./env"
import { workspaceProjectSetupRoutesBackend as backend } from "./blood/api-workspace-project-setup-routes"
import { parseWorkspaceProjectSetupApproval, workspaceProjectSetupApprovalSHA256, type WorkspaceProjectSetupApproval } from "./workspace-project-setup-report"

export interface WorkspaceProjectSetupConfig { collectorID: string; approval: WorkspaceProjectSetupApproval; approvalSHA256: string }

export function workspaceProjectSetupConfig(env: Env): WorkspaceProjectSetupConfig | undefined {
  const { CHECK_COLLECTOR_TOKEN: token, CHECK_COLLECTOR_ID: collectorID, CHECK_PROJECT_SETUP_APPROVAL: value } = env
  if (!token || !collectorID || !value) return
  const aliases = token === env.OPERATOR_TOKEN
  if (!backend.workspaceSetupPolicy(token, aliases, collectorID, new TextEncoder().encode(value).byteLength)) return
  try {
    const approval = parseWorkspaceProjectSetupApproval(JSON.parse(value))
    if (!backend.workspaceSetupPlatform(approval.profile.checker.platform, env.CHECK_RUNNER_PLATFORM)) return
    return { collectorID, approval, approvalSHA256: workspaceProjectSetupApprovalSHA256(approval) }
  } catch { return undefined }
}
