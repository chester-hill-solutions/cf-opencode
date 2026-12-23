import { backend } from "./blood/backend"
import { parseWorkspaceDiscardRecord, WORKSPACE_UUID, type WorkspaceProfile } from "./workspace-profile"
import type { PublicationRequest } from "./workspace-publication"
import type { WorkspaceCheckRequest } from "./workspace-check"
import type { SlackWorkspaceReview } from "./workspace-review"

/** Callbacks delegate to the same guarded services as the authenticated HTTP API. */
export interface SlackWorkspaceCommandServices {
  workspace?(request: Request): Promise<Response>
  discardRequestID?(): Promise<string>
  repository(request: Request): Promise<Response>
  publish?(input: PublicationRequest): Promise<Response>
  publishStatus?(): Promise<Response>
  publishReviewed?(requestID: string): Promise<Response>
  publishRequestID?(): Promise<string>
  review?(): Promise<SlackWorkspaceReview>
  check(argv: string[], target?: WorkspaceCheckRequest["target"]): Promise<string>
  checks(): Promise<string>
}

type WorkspaceService = NonNullable<SlackWorkspaceCommandServices["workspace"]>
type PublishService = NonNullable<SlackWorkspaceCommandServices["publish"]>
type DiscardRecord = ReturnType<typeof parseWorkspaceDiscardRecord>
type PriorState = { kind: "unavailable" } | { kind: "complete" } | { kind: "prior"; prior: DiscardRecord | null }
type DiscardContext =
  | { kind: "reply"; reply: string }
  | { kind: "ready"; prior: DiscardRecord | null; profile: WorkspaceProfile | undefined }

/** Slack escapes these three entities. Decode once, never reinterpret recursively. */
export function decodeSlackCommandEntities(text: string): string {
  return backend.decodeSlackCommandEntities(text)
}

function envelope(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(backend.slackWorkspaceMessage("profile_envelope_unavailable"))
  }
  return value as Record<string, unknown>
}

function profileFromResponse(ok: boolean, body: unknown): WorkspaceProfile {
  const result = backend.slackWorkspaceProfileResponse<WorkspaceProfile>(ok, body)
  if (!result.ok || result.value === null) throw new Error(result.error)
  return result.value
}

export function describeWorkspaceProfile(profile: WorkspaceProfile): string {
  return backend.describeWorkspaceProfile(profile)
}

/** Stable event identity survives reset and never rebinds an old discard to new work. */
export async function slackWorkspaceDiscardRequestID(conversationKey: string, eventID: string): Promise<string> {
  return backend.slackWorkspaceDiscardRequestId(conversationKey, eventID)
}

export async function slackWorkspacePublishRequestID(conversationKey: string, eventID: string): Promise<string> {
  return backend.slackWorkspacePublishRequestId(conversationKey, eventID)
}

export async function readSlackWorkspaceProfile(
  service: NonNullable<SlackWorkspaceCommandServices["workspace"]>,
): Promise<WorkspaceProfile> {
  const response = await service(new Request("https://conversation/workspace/profile"))
  if (!response.ok) return profileFromResponse(false, null)
  return profileFromResponse(true, await response.json())
}

export async function handleSlackWorkspaceCommand(
  name: string,
  rawArgs: string,
  services: SlackWorkspaceCommandServices | undefined,
): Promise<string | undefined> {
  const entry = backend.slackWorkspaceCommandEntry(name, services !== undefined)
  if (!entry.handled) return undefined
  if (entry.reply) return entry.reply
  if (!services) return backend.slackWorkspaceMessage("commands_unavailable")
  if (entry.command === "workspace") return workspaceControl(rawArgs, services)
  if (entry.command === "publish") return publishControl(rawArgs, services)
  if (entry.command === "check" || entry.command === "checks") return checkControl(entry.command, rawArgs, services)
  return repoCommand(rawArgs, services)
}

function repoSelection(parsed: ReturnType<typeof backend.parseSlackRepoCommand>) {
  if (parsed.kind !== "selection") return undefined
  return { repository: parsed.repository, baseBranch: parsed.baseBranch, workingBranch: parsed.workingBranch }
}

async function readRepoBody(response: Response): Promise<unknown> {
  if (!response.ok) return null
  try { return await response.json() } catch { return null }
}

function repoReply(response: Response, body: unknown, selection: ReturnType<typeof repoSelection>) {
  const record = body !== null && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : null
  const hasWorkspaceRepository = record !== null && Object.hasOwn(record, "workspaceRepository")
  const workspaceRepository = hasWorkspaceRepository ? record?.workspaceRepository : null
  return backend.slackWorkspaceRepoReply({
    status: response.status,
    ok: response.ok,
    hasWorkspaceRepository,
    workspaceRepository,
    selection: selection ?? null,
  })
}

async function repoCommand(rawArgs: string, services: SlackWorkspaceCommandServices): Promise<string> {
  const parsed = backend.parseSlackRepoCommand(rawArgs)
  if (parsed.kind === "usage" || parsed.kind === "unsupported") return parsed.message
  const selection = repoSelection(parsed)
  const response = await services.repository(new Request("https://conversation/workspace/repository", {
    method: selection ? "PUT" : "GET",
    ...(selection
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(selection) }
      : {}),
  }))
  const body = await readRepoBody(response)
  return repoReply(response, body, selection)
}

/** `!check` requests one argv; `!checks` reads the thread's records. */
async function checkControl(
  name: string,
  rawArgs: string,
  services: SlackWorkspaceCommandServices,
): Promise<string> {
  const parsed = backend.parseSlackCheckCommand(name, rawArgs)
  if (parsed.kind === "checks") return services.checks()
  if (parsed.kind !== "check") return parsed.message
  return services.check(parsed.argv, parsed.target === "bound_base" ? "bound_base" : undefined)
}

/** Show the server-resolved reviewed revision, its checks and verification gaps (R2-9.8a). */
async function publishPreview(services: SlackWorkspaceCommandServices): Promise<string> {
  if (!services.review) {
    return backend.slackWorkspacePublishPreviewReply({ reviewAvailable: false, reviewReadOk: false, review: null })
  }
  let review: SlackWorkspaceReview
  try {
    review = await services.review()
  } catch {
    return backend.slackWorkspacePublishPreviewReply({ reviewAvailable: true, reviewReadOk: false, review: null })
  }
  return backend.slackWorkspacePublishPreviewReply({ reviewAvailable: true, reviewReadOk: true, review })
}

/** Publish the server-resolved reviewed selection; the publish operation re-fences it. */
async function publishNow(services: SlackWorkspaceCommandServices): Promise<string> {
  if (!services.publishReviewed || !services.publishRequestID) {
    return backend.slackWorkspacePublishNowReply({ available: false, callOk: false, responseOk: false, body: null })
  }
  let response: Response
  try {
    response = await services.publishReviewed(await services.publishRequestID())
  } catch {
    return backend.slackWorkspacePublishNowReply({ available: true, callOk: false, responseOk: false, body: null })
  }
  const body = await response.json().catch(() => ({}))
  return backend.slackWorkspacePublishNowReply({
    available: true,
    callOk: true,
    responseOk: response.ok,
    body,
  })
}

/** Preview or publish the reviewed revision, push an explicit one, or resume a frozen publication. */
async function publishControl(rawArgs: string, services: SlackWorkspaceCommandServices): Promise<string> {
  const publish = services.publish
  const requestID = services.publishRequestID
  if (!publish || !requestID) return backend.slackWorkspaceMessage("publish_unavailable")
  const kind = backend.slackWorkspacePublishControlKind(rawArgs)
  if (kind === "status") return publishStatus(services)
  if (kind === "preview") return publishPreview(services)
  if (kind === "now") return publishNow(services)
  return publishSelection(rawArgs, publish, requestID)
}

async function publishSelection(
  rawArgs: string,
  publish: PublishService,
  requestID: () => Promise<string>,
): Promise<string> {
  let response: Response
  try {
    const selected = parseSlackPublication(rawArgs)
    if (!selected) return backend.slackWorkspaceMessage("publish_usage")
    response = await publish({
      requestID: selected.requestID ?? await requestID(),
      ...(selected.revision === undefined ? {} : { revision: selected.revision }),
      ...(selected.title === undefined ? {} : { title: selected.title }),
    })
  } catch {
    return backend.slackWorkspaceMessage("publish_unconfirmed")
  }
  return describePublication(response)
}

function parseSlackPublication(args: string): Omit<PublicationRequest, "requestID"> & { requestID?: string } | undefined {
  const result = backend.parseSlackPublication(args)
  if (!result.ok) return undefined
  return {
    ...(result.value.requestID === null ? {} : { requestID: result.value.requestID }),
    ...(result.value.revision === null ? {} : { revision: result.value.revision }),
    ...(result.value.title === null ? {} : { title: result.value.title }),
  }
}

async function publishStatus(services: SlackWorkspaceCommandServices): Promise<string> {
  const response = await services.publishStatus?.()
  if (!response?.ok) return backend.slackWorkspacePublishStatusReply(false, null)
  const details: unknown = await response.json()
  return backend.slackWorkspacePublishStatusReply(true, details)
}

/** The Slack reply for a publish response. */
async function describePublication(response: Response): Promise<string> {
  const body = await response.json().catch(() => ({}))
  return backend.describePublicationReply(response.ok, body)
}

async function workspaceControl(rawArgs: string, services: SlackWorkspaceCommandServices): Promise<string> {
  if (!services.workspace) return backend.slackWorkspaceMessage("workspace_controls_unavailable")
  const parsed = backend.slackWorkspaceParseCommand(rawArgs)
  if (parsed.kind === "status") {
    return backend.slackWorkspaceStatusReply(await readSlackWorkspaceProfile(services.workspace))
  }
  if (parsed.kind === "usage" || parsed.kind === "invalid_name") return parsed.message
  if (parsed.kind === "discard") return discardControl(services.workspace, services)
  const profile = await readSlackWorkspaceProfile(services.workspace)
  const name = parsed.name
  const response = await services.workspace(new Request("https://conversation/workspace/profile", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      expectedProfileID: profile.profileID,
      expectedRevision: profile.revision,
      retention: parsed.retention,
      ...(name === null ? {} : { name }),
    }),
  }))
  if (!response.ok) return backend.slackWorkspaceMessage("retention_not_confirmed")
  const updated = profileFromResponse(true, await response.json())
  if (updated.profileID !== profile.profileID || updated.retention !== parsed.retention ||
    (name !== null && updated.name !== name)) throw new Error("Workspace profile changed")
  return backend.slackWorkspaceRetentionReply(updated)
}

async function validDiscardRequestID(services: SlackWorkspaceCommandServices): Promise<string | undefined> {
  const requestID = await services.discardRequestID?.()
  return requestID && WORKSPACE_UUID.test(requestID) ? requestID : undefined
}

async function readDiscardPrior(workspace: WorkspaceService, requestID: string): Promise<PriorState> {
  // Consult the durable receipt before current profile: replay must not refreeze a successor workspace.
  const response = await workspace(new Request("https://conversation/workspace/discard?requestID=" + requestID))
  if (!response.ok) return { kind: "unavailable" }
  const raw = envelope(await response.json()).discard
  const prior = raw === null ? null : parseWorkspaceDiscardRecord(raw)
  if (prior && prior.requestID !== requestID) throw new Error("Discard identity mismatch")
  if (prior?.status === "complete") return { kind: "complete" }
  return { kind: "prior", prior }
}

async function resolveDiscardContext(workspace: WorkspaceService, prior: DiscardRecord | null): Promise<DiscardContext> {
  if (prior) return { kind: "ready", prior, profile: undefined }
  const profile = await readSlackWorkspaceProfile(workspace)
  if (profile.status !== "discarding") return { kind: "ready", prior: null, profile }
  const pendingResponse = await workspace(new Request("https://conversation/workspace/discard"))
  if (!pendingResponse.ok) {
    return { kind: "reply", reply: backend.slackWorkspaceDiscardReply("pending_unavailable", false, profile.retention) }
  }
  const pending = parseWorkspaceDiscardRecord(envelope(await pendingResponse.json()).discard)
  if (pending.status !== "pending" || pending.expectedProfileID !== profile.profileID) {
    throw new Error("Pending discard changed")
  }
  return { kind: "ready", prior: pending, profile }
}

function discardExpectation(prior: DiscardRecord | null, profile: WorkspaceProfile | undefined) {
  if (prior) return { expectedProfileID: prior.expectedProfileID, expectedRevision: prior.expectedRevision }
  if (profile) return { expectedProfileID: profile.profileID, expectedRevision: profile.revision }
  throw new Error("Pending discard changed")
}

async function confirmDiscard(
  workspace: WorkspaceService,
  requestID: string,
  confirmation: { expectedProfileID: string; expectedRevision: number; priorPresent: boolean; profileRetention: string | null },
): Promise<string> {
  const response = await workspace(new Request("https://conversation/workspace/discard", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestID, expectedProfileID: confirmation.expectedProfileID, expectedRevision: confirmation.expectedRevision }),
  }))
  if (!response.ok) {
    return backend.slackWorkspaceDiscardReply("not_confirmed", confirmation.priorPresent, confirmation.profileRetention)
  }
  const receipt = parseWorkspaceDiscardRecord(envelope(await response.json()).discard)
  if (receipt.requestID !== requestID || receipt.expectedProfileID !== confirmation.expectedProfileID ||
    receipt.expectedRevision !== confirmation.expectedRevision) throw new Error("Discard identity mismatch")
  return backend.slackWorkspaceDiscardReply(receipt.status === "complete" ? "complete" : "pending", false, null)
}

async function discardControl(
  workspace: WorkspaceService,
  services: SlackWorkspaceCommandServices,
): Promise<string> {
  const requestID = await validDiscardRequestID(services)
  if (!requestID) return backend.slackWorkspaceDiscardReply("identity_invalid", false, null)
  const priorState = await readDiscardPrior(workspace, requestID)
  if (priorState.kind === "unavailable") return backend.slackWorkspaceDiscardReply("prior_unavailable", false, null)
  if (priorState.kind === "complete") return backend.slackWorkspaceDiscardReply("prior_complete", true, null)
  const context = await resolveDiscardContext(workspace, priorState.prior)
  if (context.kind === "reply") return context.reply
  const expectation = discardExpectation(context.prior, context.profile)
  return confirmDiscard(workspace, requestID, {
    ...expectation,
    priorPresent: context.prior !== null,
    profileRetention: context.profile?.retention ?? null,
  })
}
