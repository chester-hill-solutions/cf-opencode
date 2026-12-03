import { createHash } from "node:crypto"

/**
 * A token for the agent's own publish tools, derived from the container's
 * control token. It grants only `/api/agent/*`, never the control plane, and
 * both sides can compute it synchronously.
 */
export function agentToolToken(controlToken: string): string {
  return createHash("sha256").update(`aboiteau-agent-tools:v1\0${controlToken}`).digest("hex")
}

export function workspaceStatusToken(controlToken: string): string {
  return createHash("sha256").update(`aboiteau-workspace-status:v1\0${controlToken}`).digest("hex")
}
