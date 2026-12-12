import { parseInternetPolicy } from "./internet-policy"
import type { AgentPreferences } from "./agent-preferences"
import { changedPolicy, parseOwnerPolicy } from "./agent-policy"
import { liveModelHeader, providerRevisionHeader } from "./agent-provider-route"
import type { HarnessSettings } from "./settings"
import { isTurnModel } from "./turn-model"
import { settingsAgent } from "./vault"
import { parseWorkspaceBranch, parseWorkspaceRepositoryURL } from "./workspace-repository"

const editable = ["workspaceRepo", "workspaceBranch", "model", "pollSeconds", "streaming"] as const
const allowed = new Set<string>([...editable, "expectedVersion", "policy", "internet"])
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
      internet: current.internet, internetBounds: current.internetBounds }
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

async function applyUpdate(request: Request, { current, view }: { current: HarnessSettings; view: AgentPreferences },
  body: Record<string, unknown>, save: (next: HarnessSettings) => Promise<void>) {
  const revision = String(current.onboarding.providerRevision ?? 0)
  const approved = request.headers.get(providerRevisionHeader) === revision ? request.headers.get(liveModelHeader) : null
  const patch = parseUpdate(body, view, approved)
  if (patch instanceof Response) return patch
  const parsed = body.policy === undefined ? view : parseOwnerPolicy(body.policy, view.policyBounds)
  if ("error" in parsed) return invalid(parsed.error, parsed.field)
  const policy = changedPolicy(parsed, view)
  const sameNetwork = JSON.stringify(view.internet) === JSON.stringify(patch.internet)
  if (sameNetwork && !Object.keys(policy).length && editable.every(key => patch[key] === view[key])) return Response.json(view, { headers })
  const version = current.version + 1
  await save({ ...current, ...patch, ...policy, ownerPolicy: { ...current.ownerPolicy, ...policy }, version, updatedAt: Date.now() })
  return Response.json({ ...view, ...patch, ...policy, version }, { headers })
}
