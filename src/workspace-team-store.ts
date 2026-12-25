import { slackPolicyStore } from "./slack-policy-store"
import type { Env } from "./env"
import { generateOpaqueToken, hashOpaqueToken, verifyOpaqueToken } from "@chester-hill-solutions/auth"
import { accessResponse } from "./agent-access-grant"
import type { DelegatedRole, TeamRole, WorkspaceTeam } from "./workspace-team"
import type { TenancyDatabase } from "./tenancy"
import type { SettingsEnv } from "./vault"
import { backend } from "./blood/backend"

type Person = { userID: string; email: string; created: number }
type Member = Person & { role: DelegatedRole; incarnation: string }
type Invitation = WorkspaceTeam["invitations"][number] & { hash: string; issuer: string; recipient?: string }
type Projection = { workspaceName: string; workspaceID: string; ownerID: string | null; created: number; ownerEmail: string | null }
type Directory = { stamp: string; revision: string; members: Member[]; invitations: Invitation[] }
type Authority = { who: Person; workspace: Projection; directory: Directory; role?: TeamRole; member?: Member }
type Input = Record<string, unknown>
type Context = { storage: DurableObjectStorage; env: SettingsEnv; authority: Authority; body: Input }

const team = backend.workspaceTeamConstants()

function failurePlan(plan: { status: number; error: string }) {
  return accessResponse({ error: plan.error }, plan.status)
}
function failure(kind: "invalid" | "denied" | "stale" | "expired") {
  return failurePlan(backend.workspaceTeamError({ kind }))
}
const denied = () => failure("denied")
const stale = () => failure("stale")

// Malformed internal payloads surface the same JavaScript property/key errors
// as the original handler instead of inventing a validation response.
function throwKeys(input: object): never {
  const keys = Object.keys(input)
  throw new Error(String(keys))
}
function throwRevision(body: Input): never {
  const value = body.expectedRevision
  throw new Error(String(value))
}
function throwAgentID(body: Input): never {
  const value = body.agentID
  throw new Error(String(value))
}
function throwBoundary(target: "keys" | "revision" | "agentID", body: Input): never {
  if (target === "keys") return throwKeys(body)
  if (target === "agentID") return throwAgentID(body)
  return throwRevision(body)
}

export const workspaceDirectory = (env: SettingsEnv, id: string) =>
  env.SETTINGS.getByName(backend.workspaceTeamNames({ id }).directoryName)
export const workspaceAction = (action: string) => backend.workspaceTeamAction({ action }).url

function view(authority: Authority): WorkspaceTeam {
  return backend.workspaceTeamView({
    workspace: authority.workspace,
    directory: authority.directory,
    role: authority.role,
    now: Date.now(),
  }) as WorkspaceTeam
}

async function authority(storage: DurableObjectStorage, db: TenancyDatabase, tenant: string, user: string | null): Promise<Authority | null> {
  const [workspace, who, saved] = await Promise.all([
    db.prepare(`SELECT t.id workspaceID, t.name workspaceName, t.owner_user_id ownerID, t.created_at created, u.email ownerEmail
      FROM tenants t LEFT JOIN "user" u ON u.id=t.owner_user_id WHERE t.id=?1`).bind(tenant).first<Projection>(),
    user === null ? Promise.resolve<Person>({ userID: "", email: "", created: 0 }) : db.prepare('SELECT id userID, email, created_at created FROM "user" WHERE id=?1 AND email_verified=1').bind(user).first<Person>(),
    storage.get<Directory>(team.slot),
  ])
  if (!workspace) return null
  const plan = backend.workspaceTeamAuthority({
    user,
    workspace,
    who: who ?? null,
    saved: saved ?? null,
  })
  if (!plan.ok) return null
  const directory = plan.directory as Directory
  const memberIndex = plan.memberIndex ?? -1
  const member = memberIndex >= 0 ? directory.members[memberIndex] : undefined
  return {
    who: plan.who as Person,
    workspace,
    directory,
    role: plan.role as TeamRole | undefined,
    member,
  }
}

async function commit(ctx: Context) {
  const revision = crypto.randomUUID()
  const plan = backend.workspaceTeamCommit({
    directory: ctx.authority.directory,
    now: Date.now(),
    revision,
  })
  const directory = plan.directory as Directory
  ctx.authority.directory = directory
  await ctx.storage.put(team.slot, directory)
}

async function invite(ctx: Context) {
  const { authority: { who, role, workspace, directory }, body } = ctx
  const plan = backend.workspaceTeamInvite({
    workspace,
    who,
    directory,
    role,
    body,
    now: Date.now(),
  })
  if (plan.action !== "proceed") return failurePlan(plan)
  const token = generateOpaqueToken()
  const receipt = { workspaceID: workspace.workspaceID, invitationID: crypto.randomUUID(), expiresAt: Date.now() + team.invitationLifetimeMs }
  directory.invitations.push({ ...receipt, role: plan.role, issuer: who.userID, email: plan.email, hash: hashOpaqueToken(token) })
  await commit(ctx)
  return accessResponse({ ...receipt, token })
}

async function cancel(ctx: Context) {
  const { authority: { directory, role }, body } = ctx
  const plan = backend.workspaceTeamCancel({ directory, role, body })
  if (plan.action !== "proceed") return failurePlan(plan)
  ctx.authority.directory = plan.directory as Directory
  await commit(ctx)
  return accessResponse(view(ctx.authority))
}

async function update(ctx: Context, remove: boolean) {
  const { authority: { directory, role }, body } = ctx
  const plan = backend.workspaceTeamUpdate({ directory, role, body, remove })
  if (plan.action !== "proceed" && plan.action !== "edit") return failurePlan(plan)
  if (plan.action === "proceed") {
    ctx.authority.directory = plan.directory as Directory
  } else {
    const incarnation = crypto.randomUUID()
    const applied = backend.workspaceTeamUpdateApply({
      directory,
      memberIndex: plan.memberIndex,
      role: plan.role,
      incarnation,
    })
    ctx.authority.directory = applied.directory as Directory
  }
  await commit(ctx)
  return accessResponse(view(ctx.authority))
}

function validateInvitation(ctx: Context): Response | { index: number } {
  const { authority: { who, workspace, directory }, body } = ctx
  const plan = backend.workspaceTeamInvitation({ who, workspace, directory, body })
  if (plan.action === "throw") return throwBoundary(plan.target, body)
  if (plan.action !== "verify") return failurePlan(plan)
  const target = directory.invitations[plan.targetIndex]
  if (!target || !verifyOpaqueToken(plan.token, target.hash)) return denied()
  if (backend.workspaceTeamInactive({ invite: target, now: Date.now() }).inactive) return failure("expired")
  return { index: plan.targetIndex }
}

async function join(ctx: Context, preview: boolean) {
  const validated = validateInvitation(ctx)
  if (validated instanceof Response) return validated
  const { who, workspace, directory, role } = ctx.authority
  const plan = backend.workspaceTeamJoin({
    who,
    workspace,
    directory,
    role,
    targetIndex: validated.index,
    preview,
  })
  if (plan.action !== "reply" && plan.action !== "hint") return failurePlan(plan)
  if (plan.action === "reply") return accessResponse(plan.body)
  const hintName = backend.workspaceTeamNames({ id: who.userID }).hintName
  const hintURL = backend.workspaceTeamAction({ action: "index" }).url
  // An index is only a discovery hint. Write before the authoritative commit to
  // avoid an accepted invitation becoming invisible on a response failure.
  const hint = await ctx.env.SETTINGS.getByName(hintName).fetch(hintURL, {
    method: "POST", body: JSON.stringify(plan.hintBody),
  })
  if (!hint.ok) return stale()
  const incarnation = crypto.randomUUID()
  const accepted = backend.workspaceTeamJoinAccept({
    who,
    directory,
    targetIndex: validated.index,
    incarnation,
  })
  ctx.authority.directory = accepted.directory as Directory
  await commit(ctx)
  return accessResponse(plan.body)
}

async function manage(ctx: Context, action: string) {
  const { authority, body } = ctx
  const plan = backend.workspaceTeamManage({
    action,
    workspace: authority.workspace,
    directory: authority.directory,
    role: authority.role,
    member: authority.member,
    body,
  })
  if (plan.action === "throw") return throwBoundary(plan.target, body)
  if (plan.action === "join") return join(ctx, plan.preview)
  if (plan.action === "reply") return accessResponse(plan.body)
  if (plan.action === "view") return accessResponse(view(authority))
  if (plan.action === "invite") return invite(ctx)
  if (plan.action === "cancel") return cancel(ctx)
  if (plan.action === "update") return update(ctx, plan.remove)
  return failurePlan(plan)
}

async function index(request: Request, storage: DurableObjectStorage) {
  const ids = await storage.get<string[]>("workspace-hints") ?? []
  if (request.method === "GET") {
    const plan = backend.workspaceTeamIndex({ method: request.method, ids })
    if (plan.action === "invalid") return failurePlan(plan)
    return accessResponse(plan.body, plan.status)
  }
  const { tenant } = await request.json<{ tenant: string }>()
  const plan = backend.workspaceTeamIndex({ method: request.method, ids, tenant })
  if (plan.action === "invalid") return failurePlan(plan)
  if (plan.store) await storage.put("workspace-hints", plan.hints as string[])
  return accessResponse(plan.body, plan.status)
}

export async function workspaceHints(env: SettingsEnv, user: string) {
  const hintName = backend.workspaceTeamNames({ id: user }).hintName
  const hintURL = backend.workspaceTeamAction({ action: "index" }).url
  const response = await env.SETTINGS.getByName(hintName).fetch(hintURL)
  if (!response.ok) throw new Error("Workspace list unavailable")
  return response.json<string[]>()
}

/** The enclosing Settings queue serializes all membership checks and writes. */
export async function teamStore(request: Request, ctx: DurableObjectState, env: Env) {
  const pathname = new URL(request.url).pathname
  const name = ctx.id.name
  const plan = backend.workspaceTeamRoute({ pathname, name: name ?? null, hasTenancy: Boolean(env.TENANCY) })
  if (plan.kind === "index") return index(request, ctx.storage)
  if (plan.kind === "denied") return failurePlan(plan)
  if (!env.TENANCY) return failure("denied")
  return serveDirectory({ db: env.TENANCY, storage: ctx.storage, env, tenantID: plan.tenant }, plan.action, request)
}

async function serveDirectory(target: { db: TenancyDatabase; storage: DurableObjectStorage; env: Env; tenantID: string }, action: string, request: Request) {
  const { db, storage, env, tenantID } = target
  const phase = backend.workspaceTeamServePhase({ action })
  if (phase.kind === "slack-check") {
    const { agentID } = await request.json<{ agentID: string }>()
    return slackPolicyStore(target, agentID, { internal: true })
  }
  const { userID, body } = await request.json<{ userID: string | null; body: Input }>()
  const gate = backend.workspaceTeamDirectoryGate({ action, userID })
  if (!gate.allowed) return failurePlan(gate)
  const auth = await authority(storage, db, tenantID, userID)
  const dispatch = backend.workspaceTeamDirectoryDispatch({ action, auth: auth ?? null, body })
  if (dispatch.kind === "throw") return throwBoundary(dispatch.target, body)
  if (dispatch.kind === "denied") return failurePlan(dispatch)
  if (dispatch.kind === "slack") {
    return slackPolicyStore(target, dispatch.agentID, {
      role: dispatch.rolePresent ? dispatch.role as TeamRole : undefined,
      value: dispatch.valuePresent ? dispatch.value : undefined,
    })
  }
  if (!auth) return failure("denied")
  return manage({ storage, authority: auth, body, env }, action)
}
