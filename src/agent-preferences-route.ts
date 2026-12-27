import { agentPreferencesBackend as backend } from "./blood/api-agent-preferences"
import { parseInternetPolicy } from "./internet-policy"
import type { AgentPreferences } from "./agent-preferences"
import { changedPolicy, parseOwnerPolicy } from "./agent-policy"
import { liveModelHeader, providerRevisionHeader } from "./agent-provider-route"
import { parseTurnDeadlineOverrides, type TurnDeadlineOverride } from "./turn-deadline"
import type { HarnessSettings } from "./settings"
import { isTurnModel } from "./turn-model"
import { settingsAgent } from "./vault"
import { parseWorkspaceBranch, parseWorkspaceRepositoryURL } from "./workspace-repository"

const headers = { "cache-control": "private, no-store" }

function reply({ status, body }: { status: number; body: unknown }): Response {
  return body === null ? new Response(null, { status, headers }) : Response.json(body, { status, headers })
}

/** Project explicitly. Older deployment defaults may include a Git credential in the URL. */
function snapshot(current: HarnessSettings): AgentPreferences | undefined {
  const { model, pollSeconds, streaming, dailyBudgetUSD, maxContainers, version } = current
  const { allow, ask, deny } = current.permissions
  try {
    const workspaceRepo = current.workspaceRepo === "" ? "" : parseWorkspaceRepositoryURL(current.workspaceRepo)
    const workspaceBranch = parseWorkspaceBranch(current.workspaceBranch)
    if (!isTurnModel(model)) return undefined
    return { workspaceRepo, workspaceBranch, model, pollSeconds, streaming, dailyBudgetUSD, maxContainers,
      permissions: { allow, ask, deny }, version, policyBounds: current.policyBounds,
      internet: current.internet, internetBounds: current.internetBounds,
      ...(current.turnDeadlineAgent !== undefined ? { turnDeadlineAgent: current.turnDeadlineAgent } : {}) }
  } catch {
    return undefined
  }
}

function repositoryDefaults(body: Record<string, unknown>) {
  let workspaceRepo: string
  try {
    workspaceRepo = body.workspaceRepo === "" ? "" : parseWorkspaceRepositoryURL(body.workspaceRepo)
  } catch {
    return reply(backend.preferencesInvalid("repository"))
  }
  try {
    return { workspaceRepo, workspaceBranch: parseWorkspaceBranch(body.workspaceBranch) }
  } catch {
    return reply(backend.preferencesInvalid("branch"))
  }
}

function readPreferences(request: Request, name: string | undefined, current: HarnessSettings) {
  const agent = Boolean(settingsAgent(name))
  const view = agent ? snapshot(current) : undefined
  // Preserve the GET short circuit and the separate PUT method read.
  const method = view && (request.method === "GET" ? "GET" : request.method)
  const gate = backend.preferencesGate(agent, Boolean(view), method)
  if (gate.action === "reply") return reply(gate)
  if (!view) throw new Error("Missing preferences snapshot")
  if (gate.action === "view") return Response.json(view, { headers })
  return view
}

/** Run in the Settings DO's serialized fetch queue alongside operator saves. */
export async function agentPreferencesRoute(request: Request, name: string | undefined, current: HarnessSettings, save: (next: HarnessSettings) => Promise<void>) {
  const view = readPreferences(request, name, current)
  if (view instanceof Response) return view
  const body = await request.json<Record<string, unknown>>().catch(() => null)
  const patch = preferencesPatch(request, current, view, body)
  if (patch instanceof Response) return patch
  const { policyInput, ...changes } = patch
  const parsed = policyInput === undefined ? view : parseOwnerPolicy(policyInput, view.policyBounds)
  if ("error" in parsed) return reply({ status: 400, body: parsed })
  const deadline = deadlineUpdate(body?.turnDeadlineAgent, current)
  if (deadline instanceof Response) return deadline
  const policy = changedPolicy(parsed, view)
  const sameNetwork = JSON.stringify(view.internet) === JSON.stringify(changes.internet)
  const finish = backend.preferencesFinish(view, changes, sameNetwork, deadline.changed || Boolean(Object.keys(policy).length))
  if (finish.action === "view") return Response.json(view, { headers })
  const { version } = finish
  const next = { ...current, ...changes, ...policy, ownerPolicy: { ...current.ownerPolicy, ...policy }, version, updatedAt: Date.now() }
  const result = { ...view, ...changes, ...policy, version }
  if (deadline.changed) {
    applyDeadlineChange(next, deadline.value)
    applyDeadlineChange(result, deadline.value)
  }
  await save(next)
  return Response.json(result, { headers })
}

function applyDeadlineChange(next: Pick<AgentPreferences, "turnDeadlineAgent">, value: TurnDeadlineOverride | undefined) {
  if (value === undefined) delete next.turnDeadlineAgent
  else next.turnDeadlineAgent = value
}

function deadlineUpdate(value: unknown, current: HarnessSettings): { changed: boolean; value?: TurnDeadlineOverride } | Response {
  const invalid = (error: string) => reply({ status: 400, body: { error, field: "turnDeadlineAgent" } })
  if (value === undefined) return { changed: false }
  if (value === null) return { changed: current.turnDeadlineAgent !== undefined }
  if (!current.turnDeadline?.enabled) return invalid("Ask your operator to enable turn deadlines before setting an override.")
  try {
    const parsed = parseTurnDeadlineOverrides(value, current.turnDeadline)
    return { changed: JSON.stringify(parsed) !== JSON.stringify(current.turnDeadlineAgent), value: parsed }
  } catch (error) {
    if (error instanceof RangeError) return invalid(error.message)
    throw error
  }
}

function jsonObject(body: Record<string, unknown> | null) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : null
}

function preferencesPatch(request: Request, current: HarnessSettings, view: AgentPreferences, body: Record<string, unknown> | null) {
  const record = jsonObject(body)
  const approved = record && approvedModel(request, current)
  const { turnDeadlineAgent: _deadline, ...fields } = record ?? {}
  const selection = backend.preferencesSelection(record && fields, view, approved)
  if (selection.action === "reply") return reply(selection)
  if (!record) throw new Error("Missing preferences body")
  const defaults = repositoryDefaults(record)
  if (defaults instanceof Response) return defaults
  const { model, streaming, pollSeconds } = selection
  const internet = record.internet === undefined ? view.internet : parseInternetPolicy(record.internet)
  if (internet && "error" in internet) return reply({ status: 400, body: { error: internet.error, field: "internet" } })
  return { ...defaults, model, streaming, pollSeconds, internet, policyInput: record.policy }
}

function approvedModel(request: Request, current: HarnessSettings) {
  const revision = String(current.onboarding.providerRevision ?? 0)
  const { readModel } = backend.preferencesRevision(revision, request.headers.get(providerRevisionHeader))
  return readModel ? request.headers.get(liveModelHeader) : null
}
