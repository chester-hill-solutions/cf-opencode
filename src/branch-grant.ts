import { z } from "zod"
import { branchAuthorization } from "./blood/api-branch-mcp"
import { backend } from "./blood/backend"
import { constantTimeEqual, sha256Hex } from "./control-auth"
import { agentBelongsToTenant, tenancyMode, validTenantID, type TenancyEnv } from "./tenancy"
import { validBaseCommit } from "./workspace-repository"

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

export type BranchScope = {
  runID: string
  repository: string
  baseBranch: string
  expectedBaseCommit: string
  branches: Array<{
    slot: string
    key: string
    selection: { repository: string; baseBranch: string; workingBranch: string; expectedBaseCommit?: string }
  }>
  expiresAt: string
}

export type BranchTarget = BranchScope["branches"][number]

function unwrap<T>(result: { ok: boolean; error: string; value: T | null }): T {
  if (!result.ok || result.value === null) throw new Error(result.error)
  return result.value
}

function grantFields(grant: Omit<z.infer<typeof branchGrant>, "tokenSHA256" | "expiresAt">) {
  return {
    runID: grant.runID,
    tenantID: grant.tenantID,
    agentID: grant.agentID,
    repository: grant.repository,
    baseBranch: grant.baseBranch,
    expectedBaseCommit: grant.expectedBaseCommit,
    slots: grant.slots,
  }
}

/** Deterministic identities only. A target never substitutes for the live grant.
 * Computed in blood/backend/branch_grant.blood. */
export async function branchTargets(grant: Omit<z.infer<typeof branchGrant>, "tokenSHA256" | "expiresAt">) {
  return unwrap(backend.branchTargets<Omit<BranchScope, "expiresAt">>(grantFields(grant)))
}

export async function branchScope(grant: z.infer<typeof branchGrant>) {
  return unwrap(backend.branchScope<BranchScope>({
    ...grantFields(grant),
    tokenSHA256: grant.tokenSHA256,
    expiresAt: grant.expiresAt,
  }))
}

interface GrantEnv extends TenancyEnv {
  API_TOKEN?: string
  MCP_TOKEN?: string
  BRANCH_MCP_GRANTS?: string
}

async function authorize(request: Request, env: GrantEnv, config: string) {
  const authorization = request.headers.get("authorization")
  const token = backend.branchBearerToken(authorization)
  if (token === null || !backend.branchTokenAllowed(authorization, env.API_TOKEN ?? null, env.MCP_TOKEN ?? null)) {
    return undefined
  }
  const digest = await sha256Hex(token)
  const grants = z.array(branchGrant).max(branchAuthorization.limit).parse(JSON.parse(config))
  const matches = grants.filter(grant => constantTimeEqual(digest, grant.tokenSHA256))
  const grant = matches[0]
  if (!branchAuthorization.unique(matches.length) || !grant || branchAuthorization.expired(grant.expiresAt)) return undefined
  const siblings = grants.filter(item => item.runID === grant.runID)
  if (!siblings.every(item => sameRun(item, grant))) return undefined
  return grant
}

export function sameRun(left: z.infer<typeof branchGrant>, right: z.infer<typeof branchGrant>) {
  return backend.sameRun(left, right)
}

export async function resolveBranchScope(request: Request, env: GrantEnv): Promise<BranchScope | Response> {
  if (!env.BRANCH_MCP_GRANTS) return new Response(null, { status: branchAuthorization.status({ hasGrants: false }) })
  try {
    const grant = await authorize(request, env, env.BRANCH_MCP_GRANTS)
    if (!grant) return new Response(null, { status: branchAuthorization.status({}) })
    if (!env.TENANCY) return new Response(null, { status: branchAuthorization.status({ authorized: true }) })
    const facts = { authorized: true, tenancyPresent: true, tenancyMode: tenancyMode(env) }
    // Only query D1 if a positive lookup could authorize this request.
    const preflight = branchAuthorization.status({ ...facts, agentBelongs: true })
    if (preflight !== 200) return new Response(null, { status: preflight })
    const status = branchAuthorization.status({ ...facts, agentBelongs: await agentBelongsToTenant(env.TENANCY, grant) })
    if (status !== 200) return new Response(null, { status })
    return await branchScope(grant)
  } catch {
    return new Response(null, { status: branchAuthorization.status({ failed: true }) })
  }
}
