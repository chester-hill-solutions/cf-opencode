import { parseInternetPolicy } from "./internet-policy"
import type { AgentPreferences } from "./agent-preferences"
import { changedPolicy, parseOwnerPolicy } from "./agent-policy"
import { liveModelHeader, providerRevisionHeader } from "./agent-provider-route"
import { parseTurnDeadlineOverrides, type TurnDeadlineOverride } from "./turn-deadline"
import type { HarnessSettings } from "./settings"
import { isTurnModel } from "./turn-model"
import { settingsAgent } from "./vault"
import { parseWorkspaceBranch, parseWorkspaceRepositoryURL } from "./workspace-repository"

const editable = ["workspaceRepo", "workspaceBranch", "model", "pollSeconds", "streaming"] as const
const allowed = new Set<string>([...editable, "expectedVersion", "policy", "internet", "turnDeadlineAgent"])
const headers = { "cache-control": "private, no-store" }

function invalid(error: string, field?: string): Response {
  return Response.json({ error, field }, { status: 400, headers })
}

/** Project explicitly. Older deployment defaults may include a Git credential in the URL. */
function snapshot(current: HarnessSettings): AgentPreferences | Response {
  const { model, pollSeconds, streaming, dailyBudgetUSD, maxContainers, version } = current
  const { allow, ask, deny } = current.permissions
  try {
    const workspaceRepo = current.workspaceRepo === "" ? "" : parseWorkspaceRepositoryURL(current.workspaceRepo)
    const workspaceBranch = parseWorkspaceBranch(current.workspaceBranch)
    if (!isTurnModel(model)) throw new Error("invalid model")
    return { workspaceRepo, workspaceBranch, model, pollSeconds, streaming, dailyBudgetUSD, maxContainers,
      permissions: { allow, ask, deny }, version, policyBounds: current.policyBounds,
      internet: current.internet, internetBounds: current.internetBounds,
      ...(current.turnDeadlineAgent !== undefined ? { turnDeadlineAgent: current.turnDeadlineAgent } : {}) }
  } catch {
    return Response.json({ error: "Ask your operator to check this agent’s repository and model defaults." }, { status: 503, headers })
  }
}

function repositoryDefaults(body: Record<string, unknown>) {
  let workspaceRepo: string
  try {
    workspaceRepo = body.workspaceRepo === "" ? "" : parseWorkspaceRepositoryURL(body.workspaceRepo)
  } catch {
    return invalid("Enter a GitHub HTTPS URL without credentials or leave the repository blank.", "workspaceRepo")
  }
  try {
    return { workspaceRepo, workspaceBranch: parseWorkspaceBranch(body.workspaceBranch) }
  } catch {
    return invalid("Enter a branch name such as main or feature/docs.", "workspaceBranch")
  }
}

function parseUpdate(body: Record<string, unknown>, current: AgentPreferences, approved: string | null) {
  if (Object.keys(body).some(key => !allowed.has(key)) || !editable.every(key => Object.hasOwn(body, key)) ||
    !Number.isSafeInteger(body.expectedVersion)) return invalid("Send the five editable preferences and their original version.")
  if (body.expectedVersion !== current.version) {
    return Response.json({ error: "These settings changed elsewhere. Reload the latest version before saving." }, { status: 409, headers })
  }
  const selection = editablePreferences(body, current.model, approved)
  if (selection instanceof Response) return selection
  const internet = body.internet === undefined ? current.internet : parseInternetPolicy(body.internet)
  if (internet && "error" in internet) return invalid(internet.error, "internet")
  return { ...selection, internet }
}

function editablePreferences(body: Record<string, unknown>, currentModel: string, approved: string | null) {
  const { model, pollSeconds, streaming } = body
  if (!isTurnModel(model) || (model !== currentModel && model !== approved)) {
    return invalid("Choose a model from the catalogue.", "model")
  }
  if (typeof streaming !== "boolean") return invalid("Choose whether to stream progress.", "streaming")
  if (typeof pollSeconds !== "number" || !Number.isInteger(pollSeconds) || pollSeconds < 2 || pollSeconds > 60) {
    return invalid("Enter a whole number of seconds from 2 to 60.", "pollSeconds")
  }
  const defaults = repositoryDefaults(body)
  if (defaults instanceof Response) return defaults
  return { ...defaults, model, streaming, pollSeconds }
}

/** Run in the Settings DO's serialized fetch queue alongside operator saves. */
export async function agentPreferencesRoute(request: Request, name: string | undefined, current: HarnessSettings, save: (next: HarnessSettings) => Promise<void>) {
  if (!settingsAgent(name)) return new Response(null, { status: 403, headers })
  const view = snapshot(current)
  if (view instanceof Response) return view
  if (request.method === "GET") return Response.json(view, { headers })
  if (request.method !== "PUT") return new Response(null, { status: 405, headers })
  const body = await request.json<Record<string, unknown>>().catch(() => null)
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("Expected a JSON object.")
  return applyUpdate(request, {current, view}, body, save)
}

function deadlineUpdate(value: unknown, current: HarnessSettings): { changed: boolean; value?: TurnDeadlineOverride } | Response {
  if (value === undefined) return { changed: false }
  if (value === null) return { changed: current.turnDeadlineAgent !== undefined }
  if (!current.turnDeadline?.enabled) return invalid("Ask your operator to enable turn deadlines before setting an override.", "turnDeadlineAgent")
  try {
    const parsed = parseTurnDeadlineOverrides(value, current.turnDeadline)
    return { changed: JSON.stringify(parsed) !== JSON.stringify(current.turnDeadlineAgent), value: parsed }
  } catch (error) {
    if (error instanceof RangeError) return invalid(error.message, "turnDeadlineAgent")
    throw error
  }
}

function unchangedUpdate(view: AgentPreferences, patch: Record<string, unknown>, policy: object) {
  return JSON.stringify(view.internet) === JSON.stringify(patch.internet) &&
    !Object.keys(policy).length && editable.every(key => patch[key] === view[key])
}

type UpdatePlan = {
  patch: Exclude<ReturnType<typeof parseUpdate>, Response>
  policy: ReturnType<typeof changedPolicy>
  deadline: Exclude<ReturnType<typeof deadlineUpdate>, Response>
}

function updatePlan(request: Request, current: HarnessSettings, view: AgentPreferences, body: Record<string, unknown>): UpdatePlan | Response {
  const revision = String(current.onboarding.providerRevision ?? 0)
  const approved = request.headers.get(providerRevisionHeader) === revision ? request.headers.get(liveModelHeader) : null
  const patch = parseUpdate(body, view, approved)
  if (patch instanceof Response) return patch
  const parsed = body.policy === undefined ? view : parseOwnerPolicy(body.policy, view.policyBounds)
  if ("error" in parsed) return invalid(parsed.error, parsed.field)
  const deadline = deadlineUpdate(body.turnDeadlineAgent, current)
  if (deadline instanceof Response) return deadline
  return { patch, policy: changedPolicy(parsed, view), deadline }
}

function applyDeadlineChange(next: HarnessSettings, value: TurnDeadlineOverride | undefined) {
  if (value === undefined) delete next.turnDeadlineAgent
  else next.turnDeadlineAgent = value
}

function buildNext(current: HarnessSettings, plan: UpdatePlan): HarnessSettings {
  const version = current.version + 1
  const next: HarnessSettings = {
    ...current, ...plan.patch, ...plan.policy,
    ownerPolicy: { ...current.ownerPolicy, ...plan.policy }, version, updatedAt: Date.now(),
  }
  if (plan.deadline.changed) applyDeadlineChange(next, plan.deadline.value)
  return next
}

function updatedPreferences(view: AgentPreferences, plan: UpdatePlan, version: number) {
  const { turnDeadlineAgent: _previous, ...baseView } = view
  const nextDeadline = plan.deadline.changed ? plan.deadline.value : view.turnDeadlineAgent
  return {
    ...baseView, ...plan.patch, ...plan.policy,
    ...(nextDeadline ? { turnDeadlineAgent: nextDeadline } : {}), version,
  }
}

async function applyUpdate(request: Request, { current, view }: { current: HarnessSettings; view: AgentPreferences },
  body: Record<string, unknown>, save: (next: HarnessSettings) => Promise<void>) {
  const plan = updatePlan(request, current, view, body)
  if (plan instanceof Response) return plan
  if (!plan.deadline.changed && unchangedUpdate(view, plan.patch, plan.policy)) return Response.json(view, { headers })
  const next = buildNext(current, plan)
  await save(next)
  return Response.json(updatedPreferences(view, plan, next.version), { headers })
}
