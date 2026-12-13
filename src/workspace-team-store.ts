import { slackPolicyStore } from "./slack-policy-store"
import type { Env } from "./env"
import { assertProductRoles, emailsMatch, generateOpaqueToken, hashOpaqueToken, invitationalRolesFor, normalizeEmail, verifyOpaqueToken } from "@chester-hill-solutions/auth"
import { canDelegate, hasWorkspacePermission } from "./workspace-permissions"
import { logEvent } from "./log"
import { accessResponse } from "./agent-access-grant"
import type { DelegatedRole, TeamRole, WorkspaceTeam } from "./workspace-team"
import { validTenantID, type TenancyDatabase } from "./tenancy"
import type { SettingsEnv } from "./vault"

// Keep CHS delegation checks and the displayed role matrix in agreement.
// The single-agent compatibility grant is never a workspace membership.
const roles = (["owner", "admin", "member"] as const).map((id, index) => ({
  id, rank: 3 - index,
  invites: ["admin", "member"].filter(target => canDelegate(id, target)),
}))
assertProductRoles(roles)

type Person = { userID: string; email: string; created: number }
type Member = Person & { role: DelegatedRole; incarnation: string }
type Invitation = WorkspaceTeam["invitations"][number] & { hash: string; issuer: string; issuerCreated?: number; recipient?: string }
type Projection = { workspaceName: string; workspaceID: string; ownerID: string | null; created: number; ownerEmail: string | null }
type Directory = { stamp: string; revision: string; members: Member[]; invitations: Invitation[] }
type Authority = { who: Person; workspace: Projection; directory: Directory; role?: TeamRole; member?: Member }
type Input = Record<string, unknown>
type Context = { db: TenancyDatabase; storage: DurableObjectStorage; env: SettingsEnv; authority: Authority; body: Input }

const denied = () => accessResponse({ error: "Workspace access denied" }, 403)
const invalid = () => accessResponse({ error: "Check the workspace request." }, 400)
const stale = () => accessResponse({ error: "Workspace changed. Reload before continuing." }, 409)
const expires = () => Date.now() + 7 * 86400000
const slot = "team-directory"
const inner = "https://settings/agent-access/team/"
const directoryName = (id: string) => "workspace-directory:" + id
const hintName = (id: string) => "user-workspaces:" + id
export const workspaceDirectory = (env: SettingsEnv, id: string) => env.SETTINGS.getByName(directoryName(id))
export const workspaceAction = (action: string) => inner + action

function inactive(invite: Invitation) { return invite.expiresAt <= Date.now() }
function exact(input: Input, ...keys: string[]) { return Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key)) }
function delegates(role: TeamRole | undefined, target: unknown): target is DelegatedRole {
  return typeof target === "string" && Boolean(role && invitationalRolesFor(role, roles).includes(target))
}

function verifiedPerson(db: TenancyDatabase, user: string) {
  return db.prepare('SELECT id userID, email, created_at created FROM "user" WHERE id=?1 AND email_verified=1').bind(user).first<Person>()
}

async function authority(storage: DurableObjectStorage, db: TenancyDatabase, tenant: string, user: string | null): Promise<Authority | null> {
  const [workspace, who, saved] = await Promise.all([
    db.prepare(`SELECT t.id workspaceID, t.name workspaceName, t.owner_user_id ownerID, t.created_at created, u.email ownerEmail
      FROM tenants t LEFT JOIN "user" u ON u.id=t.owner_user_id WHERE t.id=?1`).bind(tenant).first<Projection>(),
    user === null ? { userID: "", email: "", created: 0 } : verifiedPerson(db, user),
    storage.get<Directory>(slot),
  ])
  if (!workspace || !who || (user === null && workspace.ownerID !== null)) return null
  return resolveAuthority(workspace, who, saved, user)
}

function resolveAuthority(workspace: Projection, who: Person, saved: Directory | undefined, user: string | null): Authority | null {
  const stamp = JSON.stringify([workspace.workspaceID, workspace.ownerID, workspace.created])
  const directory = saved ?? { stamp, revision: "initial", members: [], invitations: [] }
  if (stamp !== directory.stamp) return null
  const member = directory.members.find(item => item.userID === user && item.created === who.created)
  if (member && !delegates("owner", member.role)) return null
  // Null is the internal bootstrap principal, accepted only on the ownerless
  // path below. Its directory view is owner-shaped for operator compatibility.
  const role = workspace.ownerID === user ? "owner" : member?.role
  return { who, workspace, directory, member, role }
}

function view({ directory, role, workspace }: Authority): WorkspaceTeam {
  const { workspaceID, workspaceName, ownerID, ownerEmail } = workspace
  const base = { workspaceID, workspaceName, revision: directory.revision, role: role ?? "legacy" as const }
  if (!hasWorkspacePermission(role, "members.manage")) return { ...base, members: [], invitations: [] }
  const members: WorkspaceTeam["members"] = directory.members.map(({ userID, role, email }) => ({ userID, role, email }))
  if (ownerID && ownerEmail) members.unshift({ userID: ownerID, role: "owner", email: ownerEmail })
  const invitations = directory.invitations.filter(i => !inactive(i) && !i.recipient)
    .map(({ email, invitationID, role, expiresAt }) => ({ email, invitationID, role, expiresAt }))
  return { ...base, members, invitations }
}

type Change = "invite" | "cancel" | "edit" | "remove" | "accept"
async function commit({ storage, authority: { who, workspace, directory } }: Context,
  action: Change, targetID: string, role: DelegatedRole) {
  directory.revision = crypto.randomUUID()
  directory.invitations = directory.invitations.filter(i => !inactive(i))
  await storage.put(slot, directory)
  // Only server identifiers and role. Never log request bodies, emails or invitation credentials.
  logEvent("workspace.membership.changed", { action, workspaceID: workspace.workspaceID,
    actorID: who.userID || null, targetID, role, revision: directory.revision })
}

function invitationUnavailable({ workspace, directory }: Authority, email: string) {
  if (workspace.ownerEmail && emailsMatch(email, workspace.ownerEmail)) return true
  if (directory.members.some(m => emailsMatch(email, m.email))) return true
  const active = directory.invitations.filter(i => !inactive(i))
  return active.length >= 100 || active.some(i => !i.recipient && emailsMatch(i.email, email))
}

async function invite(ctx: Context) {
  const { authority: { who, role, workspace, directory }, body } = ctx
  if (!exact(body, "email", "role", "expectedRevision") || typeof body.email !== "string") return invalid()
  if (!delegates(role, body.role)) return denied()
  if (!who.userID && body.role !== "admin") return denied()
  const email = normalizeEmail(body.email)
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return invalid()
  if (invitationUnavailable(ctx.authority, email)) return stale()
  const token = generateOpaqueToken()
  const receipt = { workspaceID: workspace.workspaceID, invitationID: crypto.randomUUID(), expiresAt: expires() }
  directory.invitations.push({ ...receipt, role: body.role, issuer: who.userID, issuerCreated: who.created, email, hash: hashOpaqueToken(token) })
  await commit(ctx, "invite", receipt.invitationID, body.role)
  return accessResponse({ ...receipt, token })
}

async function cancel(ctx: Context) {
  const { authority: { directory, role }, body } = ctx
  if (!exact(body, "invitationID", "expectedRevision")) return invalid()
  const target = directory.invitations.find(i => i.invitationID === body.invitationID)
  if (!target || target.recipient || !delegates(role, target.role)) return denied()
  directory.invitations = directory.invitations.filter(i => i !== target)
  await commit(ctx, "cancel", target.invitationID, target.role)
  return accessResponse(view(ctx.authority))
}

async function update(ctx: Context, remove: boolean) {
  const { authority: { directory, role }, body } = ctx
  if (!exact(body, "userID", "expectedRevision", ...remove ? [] : ["role"])) return invalid()
  const target = directory.members.find(m => m.userID === body.userID)
  if (!target || !delegates(role, target.role)) return denied()
  if (remove) directory.members = directory.members.filter(m => m !== target)
  else {
    if (!delegates(role, body.role)) return denied()
    target.role = body.role
    target.incarnation = crypto.randomUUID()
  }
  directory.invitations = directory.invitations.filter(i => i.recipient !== target.userID && i.issuer !== target.userID)
  await commit(ctx, remove ? "remove" : "edit", target.userID, target.role)
  return accessResponse(view(ctx.authority))
}

function validateInvitation(ctx: Context) {
  const { authority: { who, workspace, directory }, body } = ctx
  if (!exact(body, "workspaceID", "invitationID", "token") || workspace.workspaceID !== body.workspaceID || typeof body.token !== "string") return invalid()
  const target = directory.invitations.find(i => i.invitationID === body.invitationID)
  if (!target || !emailsMatch(who.email, target.email) || !verifyOpaqueToken(body.token, target.hash)) return denied()
  if (inactive(target)) return accessResponse({ error: "Invitation expired" }, 410)
  return target
}

// A pending token is delegated authority. Recheck its issuer even when the
// directory has not changed (e.g. a verified account was disabled in D1).
async function currentIssuer({ db, authority: { directory, workspace } }: Context, target: Invitation) {
  if (target.issuer === "") return workspace.ownerID === null && target.role === "admin"
  const issuer = await verifiedPerson(db, target.issuer)
  if (!issuer || (target.issuerCreated !== undefined && issuer.created !== target.issuerCreated)) return false
  const current = resolveAuthority(workspace, issuer, directory, issuer.userID)
  return delegates(current?.role, target.role)
}

async function join(ctx: Context, preview: boolean) {
  const target = validateInvitation(ctx)
  if (target instanceof Response) return target
  const { who, workspace, directory, role } = ctx.authority
  const receipt = { workspaceID: workspace.workspaceID, workspaceName: workspace.workspaceName }
  if (target.recipient) {
    if (target.recipient !== who.userID || role !== target.role) return denied()
    return accessResponse(preview ? { ...receipt, role, expiresAt: target.expiresAt } : receipt)
  }
  if (role || directory.members.length >= 100) return stale()
  if (!await currentIssuer(ctx, target)) return denied()
  if (preview) return accessResponse({ ...receipt, role: target.role, expiresAt: target.expiresAt })
  return enroll(ctx, target, receipt)
}

async function enroll(ctx: Context, target: Invitation, receipt: { workspaceID: string; workspaceName: string }) {
  const { who, workspace, directory } = ctx.authority
  // An index is only a discovery hint. Write before the authoritative commit to
  // avoid an accepted invitation becoming invisible on a response failure.
  const hint = await ctx.env.SETTINGS.getByName(hintName(who.userID)).fetch(inner + "index", {
    method: "POST", body: JSON.stringify({ tenant: workspace.workspaceID }),
  })
  if (!hint.ok) return stale()
  if (inactive(target)) return accessResponse({ error: "Invitation expired" }, 410)
  target.recipient = who.userID
  directory.members.push({ ...who, role: target.role, incarnation: crypto.randomUUID() })
  await commit(ctx, "accept", who.userID, target.role)
  return accessResponse(receipt)
}

async function manage(ctx: Context, action: string) {
  const { authority: auth, body } = ctx
  if (action === "accept" || action === "preview") return join(ctx, action === "preview")
  if (action === "access") return accessResponse({ role: auth.role, incarnation: auth.member?.incarnation, workspaceName: auth.workspace.workspaceName })
  if (action === "people") return accessResponse(view(auth))
  if (!hasWorkspacePermission(auth.role, "members.manage")) return denied()
  if (body.expectedRevision !== auth.directory.revision) return stale()
  return mutation(ctx, action)
}

async function mutation(ctx: Context, action: string) {
  if (action === "invite") return invite(ctx)
  if (action === "cancel") return cancel(ctx)
  if (action === "edit" || action === "remove") return update(ctx, action === "remove")
  return denied()
}

async function index(request: Request, storage: DurableObjectStorage) {
  const ids = await storage.get<string[]>("workspace-hints") ?? []
  if (request.method === "GET") return accessResponse(ids)
  const { tenant } = await request.json<{ tenant: string }>()
  if (!validTenantID(tenant)) return invalid()
  if (!ids.includes(tenant)) await storage.put("workspace-hints", [...ids, tenant])
  return accessResponse({ ok: true })
}

export async function workspaceHints(env: SettingsEnv, user: string) {
  const response = await env.SETTINGS.getByName(hintName(user)).fetch(inner + "index")
  if (!response.ok) throw new Error("Workspace list unavailable")
  return response.json<string[]>()
}

/** The enclosing Settings queue serializes all membership checks and writes. */
export async function teamStore(request: Request, ctx: DurableObjectState, env: Env) {
  const action = new URL(request.url).pathname.slice("/agent-access/team/".length)
  const name = ctx.id.name
  if (action === "index" && name?.startsWith("user-workspaces:")) return index(request, ctx.storage)
  const tenant = name?.slice("workspace-directory:".length)
  if (!env.TENANCY || !validTenantID(tenant) || !tenant || directoryName(tenant) !== name) return denied()
  return serveDirectory({ db: env.TENANCY, storage: ctx.storage, env, tenantID: tenant }, action, request)
}

async function serveDirectory(target: { db: TenancyDatabase; storage: DurableObjectStorage; env: Env; tenantID: string }, action: string, request: Request) {
  const { db, storage, env, tenantID } = target
  if (action === "slack-check") {
    const { agentID } = await request.json<{ agentID: string }>()
    return slackPolicyStore(target, agentID, { internal: true })
  }
  const { userID, body } = await request.json<{ userID: string | null; body: Input }>()
  if (userID === null && !["people", "invite", "cancel", "remove"].includes(action)) return denied()
  const auth = await authority(storage, db, tenantID, userID)
  if (action === "slack" && auth && typeof body.agentID === "string") {
    return slackPolicyStore(target, body.agentID, { role: auth.role, value: body.value })
  }
  return auth ? manage({ db, storage, authority: auth, body, env }, action) : denied()
}
