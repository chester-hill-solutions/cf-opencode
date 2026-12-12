import { z } from "zod"
import { constantTimeEqual, sha256Hex } from "./control-auth"
import { agentBelongsToTenant, conversationKey, tenancyMode, validTenantID, type TenancyEnv } from "./tenancy"
import { parseWorkspaceRepositorySelection, validBaseCommit } from "./workspace-repository"

export const branchSlot = z.string().regex(/^[a-z][a-z0-9-]{0,27}$/)
const identity = z.string().refine(validTenantID)
export const branchGrant = z.strictObject({
  tokenSHA256: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime(),
  runID: z.uuid(),
  tenantID: identity,
  agentID: identity,
  repository: z.string(),
  baseBranch: z.string(),
  expectedBaseCommit: z.string().refine(validBaseCommit),
  slots: z.array(branchSlot).min(1).max(8).refine(values => new Set(values).size === values.length),
})

/** Deterministic identities only. A target never substitutes for the live grant. */
export async function branchTargets(grant: Omit<z.infer<typeof branchGrant>, "tokenSHA256" | "expiresAt">) {
  const { runID, tenantID, agentID, slots, expectedBaseCommit } = grant
  const { repository, baseBranch } = parseWorkspaceRepositorySelection({
    repository: grant.repository, baseBranch: grant.baseBranch, workingBranch: `aboiteau/${runID}/${slots[0]}`,
  })
  // A changed pin must conflict with an existing slot, never create a second turn on retry.
  const scope = await sha256Hex(JSON.stringify([runID, tenantID, agentID, repository, baseBranch]))
  const branches = slots.map(slot => ({
    slot, key: conversationKey(grant, `branch:${scope}:${slot}`),
    selection: parseWorkspaceRepositorySelection({ repository, baseBranch, expectedBaseCommit, workingBranch: `aboiteau/${scope}/${slot}` }),
  }))
  return { runID, repository, baseBranch, expectedBaseCommit, branches }
}

export async function branchScope(grant: z.infer<typeof branchGrant>) {
  return { ...await branchTargets(grant), expiresAt: grant.expiresAt }
}

export type BranchScope = Awaited<ReturnType<typeof branchScope>>
export type BranchTarget = BranchScope["branches"][number]

interface GrantEnv extends TenancyEnv {
  API_TOKEN?: string
  MCP_TOKEN?: string
  BRANCH_MCP_GRANTS?: string
}

async function authorize(request: Request, env: GrantEnv, config: string) {
  const token = /^Bearer ([a-zA-Z0-9_-]{32,128})$/.exec(request.headers.get("authorization") ?? "")?.[1]
  if (!token || token === env.API_TOKEN || token === env.MCP_TOKEN) return undefined
  const digest = await sha256Hex(token)
  const grants = z.array(branchGrant).max(32).parse(JSON.parse(config))
  const matches = grants.filter(grant => constantTimeEqual(digest, grant.tokenSHA256))
  const grant = matches[0]
  if (matches.length !== 1 || !grant || Date.parse(grant.expiresAt) <= Date.now()) return undefined
  const siblings = grants.filter(item => item.runID === grant.runID)
  if (!siblings.every(item => sameRun(item, grant))) return undefined
  return grant
}

export function sameRun(left: z.infer<typeof branchGrant>, right: z.infer<typeof branchGrant>) {
  return left.runID === right.runID && left.tenantID === right.tenantID && left.agentID === right.agentID &&
    left.repository === right.repository && left.baseBranch === right.baseBranch && left.expectedBaseCommit === right.expectedBaseCommit
}

export async function resolveBranchScope(request: Request, env: GrantEnv): Promise<BranchScope | Response> {
  if (!env.BRANCH_MCP_GRANTS) return new Response(null, { status: 404 })
  try {
    const grant = await authorize(request, env, env.BRANCH_MCP_GRANTS)
    if (!grant) return new Response(null, { status: 401 })
    if (!env.TENANCY || tenancyMode(env) !== "strict") return new Response(null, { status: 503 })
    if (!await agentBelongsToTenant(env.TENANCY, grant)) return new Response(null, { status: 403 })
    return await branchScope(grant)
  } catch {
    return new Response(null, { status: 503 })
  }
}
