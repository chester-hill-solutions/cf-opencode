import { policyBackend as backend } from "./blood/api-policy"
import { parseWorkspaceDiscardRecord, WORKSPACE_UUID, type WorkspaceProfile } from "./workspace-profile"
import type { PublicationRequest } from "./workspace-publication"
import { mrkdwnEscape } from "./adapters/slack"
import { DEFAULT_WORKSPACE_CHECK_ARGV, type WorkspaceCheckRequest } from "./workspace-check"
import { DRAFT_REJECTION_RESOLVED, isDraftRejectionStatus } from "./workspace-publication-contract"
import { REVIEW_EVIDENCE_FAILURE_REASONS, reviewEvidenceFailureGuidance, type ReviewEvidenceFailureReason } from "./workspace-review-evidence"
import { parseWorkspaceRevision, type WorkspaceRevisionSelection } from "./workspace-revision"
import type { SlackWorkspaceReview } from "./workspace-review"

/** Callbacks delegate to the same guarded services as the authenticated HTTP API. */
export interface SlackWorkspaceCommandServices {
  workspace?(request: Request): Promise<Response>
  discardRequestID?(): Promise<string>
  repository(request: Request): Promise<Response>
  publish?(input: PublicationRequest): Promise<Response>
  publishStatus?(): Promise<Response>
  publishReviewed?(requestID: string, scope: SlackPublicationScope): Promise<Response>
  prepareReviewed?(requestID: string, scope: SlackPublicationScope, expected: { bindingID: string; base: string; commit: string; tree: string }): Promise<Response>
  publicationScope?(): SlackPublicationScope
  publishRequestID?(): Promise<string>
  review?(): Promise<SlackWorkspaceReview>
  check(argv: string[], target?: WorkspaceCheckRequest["target"]): Promise<string>
  checks(): Promise<string>
}
export interface SlackPublicationScope { actor: string; team: string; channel: string; thread: string }

const PUBLISH_USAGE = "Copy the reviewed revision from Work, then use `!publish <bindingID> <base> <commit> <tree> <remote-head|none> [title]`. Use `!publish` to preview and `!publish confirm <id>` to publish that exact revision. Use `!publish status` to find a pending request and `!publish retry <requestID>` to resume it."
const DRAFT_REJECTION = "The branch was pushed, but GitHub refused the draft pull request. End the failed attempt in Work Review. The pushed branch will stay on GitHub."

type WorkspaceService = NonNullable<SlackWorkspaceCommandServices["workspace"]>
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
  const command = decodeSlackCommandEntities(rawArgs).trim()
  const argv = !command || command === "--base" ? [...DEFAULT_WORKSPACE_CHECK_ARGV] : parsed.argv
  return services.check(argv, parsed.target === "bound_base" ? "bound_base" : undefined)
}

function reviewCheckLine(checks: SlackWorkspaceReview["review"]["checks"], commit: string, tree: string): string {
  const matched = checks.filter(check => check.commit === commit && check.tree === tree)
  if (!matched.length) return "Checks: none recorded for this commit (unverified)."
  const described = matched.map(check => `${mrkdwnEscape(check.argv.join(" "))}: ${mrkdwnEscape(check.result?.outcome ?? check.status)}`)
  return `Checks for this commit: ${described.join("; ")}.`
}

function safeGithubUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https:\/\/github\.com\/[^\s|<>]+$/.test(value) ? value : undefined
}

function alreadyPublishedLine(review: SlackWorkspaceReview, commit: string): string | undefined {
  const publication = review.publication?.publication
  if (!publication || publication.commit !== commit) return undefined
  const url = safeGithubUrl(publication.pullRequest?.url)
  return url ? `This reviewed revision was already published: <${mrkdwnEscape(url)}|draft pull request>.` : "This reviewed revision was already published. Use `!publish status` for details."
}

function pendingPublicationLine(pending: NonNullable<NonNullable<SlackWorkspaceReview["publication"]>["pending"]>): string {
  if (pending.draftRejection) return DRAFT_REJECTION
  return `Publication ${pending.requestID} is pending. Use \`!publish retry ${pending.requestID}\` to resume it.`
}

type ReviewedRevision = Omit<WorkspaceRevisionSelection, "remoteHead">
const PUBLISH_UNAVAILABLE = "Publishing is unavailable here. No push or pull request was attempted."
const PUBLISH_UNCONFIRMED = "Publication could not be confirmed. Use `!publish status` to check for a pending request."

async function publishPreview(services: SlackWorkspaceCommandServices): Promise<string> {
  if (!services.review) return PUBLISH_UNAVAILABLE
  let summary: SlackWorkspaceReview
  try { summary = await services.review() }
  catch { return "The reviewed revision could not be read. No push or pull request was attempted." }
  const pending = summary.publication?.pending
  if (pending) return pendingPublicationLine(pending)
  const { repository, head, checks, coverage } = summary.review
  if (!repository) return "No repository is bound in this thread, so there is no reviewed revision to publish. " + PUBLISH_USAGE
  if (!repository.baseCommit || !head) return "The reviewed checkout head could not be verified yet. Open Review in Work and try `!publish` again."
  const published = alreadyPublishedLine(summary, head.commit)
  if (published) return published
  const expected = { bindingID: repository.bindingID, base: repository.baseCommit, commit: head.commit, tree: head.tree }
  const gaps = Object.entries(coverage).map(([name, value]) => name + ": " + value).join("; ")
  return [
    "Reviewed revision in this thread",
    "Repository: " + mrkdwnEscape(repository.repository),
    "Base branch `" + mrkdwnEscape(repository.baseBranch) + "`; working branch `" + mrkdwnEscape(repository.workingBranch) + "`.",
    `Candidate commit \`${head.commit}\` with tree \`${head.tree}\`.`,
    reviewCheckLine(checks, head.commit, head.tree),
    "Verification gaps: " + gaps + ".",
    expected.commit === expected.base ? "Candidate equals the base commit; there is nothing to publish." : await confirmationInstructions(services, expected),
  ].join("\n")
}

function matchesPreview(frozen: WorkspaceRevisionSelection, shown: ReviewedRevision): boolean {
  return frozen.bindingID === shown.bindingID && frozen.base === shown.base && frozen.commit === shown.commit && frozen.tree === shown.tree
}

async function confirmationInstructions(services: SlackWorkspaceCommandServices, expected: ReviewedRevision): Promise<string> {
  const { prepareReviewed, publishRequestID, publicationScope } = services
  if (!prepareReviewed || !publishRequestID || !publicationScope) return PUBLISH_UNAVAILABLE
  try {
    const response = await prepareReviewed(await publishRequestID(), publicationScope(), expected)
    const value = await response.json() as { error?: unknown; code?: unknown; requestID?: unknown; confirmationID?: unknown; revision?: unknown }
    if (!response.ok) return publicationRefusal(value)
    const selection = parseWorkspaceRevision(value.revision)
    if (typeof value.confirmationID !== "string" || !WORKSPACE_UUID.test(value.confirmationID) || !matchesPreview(selection, expected)) {
      return "The reviewed revision changed while preparing confirmation. Refresh Review before publishing."
    }
    return [
      "Binding `" + selection.bindingID + "`, base `" + selection.base + "`, remote `" + (selection.remoteHead ?? "none") + "`.",
      "Reply `!publish confirm " + value.confirmationID + "` within 10 minutes to publish this exact reviewed revision.",
    ].join("\n")
  } catch { return "The revision could not be frozen for confirmation. No push or pull request was attempted." }
}

async function confirmPreview(args: string, services: SlackWorkspaceCommandServices): Promise<string> {
  const id = /^confirm\s+(\S+)$/.exec(args)?.[1]
  const { publishReviewed, publicationScope } = services
  if (!id || !WORKSPACE_UUID.test(id) || !publishReviewed || !publicationScope) return PUBLISH_USAGE
  try { return await describePublication(await publishReviewed(id, publicationScope())) }
  catch { return PUBLISH_UNCONFIRMED }
}

async function publishControl(rawArgs: string, services: SlackWorkspaceCommandServices): Promise<string> {
  if (!services.publish || !services.publishRequestID) return PUBLISH_UNAVAILABLE
  const args = backend.slackWorkspacePublishControlKind(rawArgs)
  if (args === "status") return publishStatus(services)
  if (args === "preview") return publishPreview(services)
  if (args === "now") return "Bare `now` is preview-only. Use `!publish` to review the exact candidate, then confirm its ID."
  const command = decodeSlackCommandEntities(rawArgs).trim()
  if (/^confirm(?:\s|$)/.test(command)) return confirmPreview(command, services)
  try {
    const selected = parseSlackPublication(rawArgs)
    if (!selected) return PUBLISH_USAGE
    const publication = await services.publish({ requestID: selected.requestID ?? await services.publishRequestID(), ...selected })
    return await describePublication(publication)
  } catch { return PUBLISH_UNCONFIRMED }
}

function parseSlackPublication(rawArgs: string): Omit<PublicationRequest, "requestID"> & { requestID?: string } | undefined {
  const result = backend.parseSlackPublication(rawArgs)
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
  const details = await response.json() as { pending?: { requestID?: unknown; draftRejection?: unknown }; publication?: unknown }
  if (isDraftRejectionStatus(details.pending?.draftRejection)) return DRAFT_REJECTION
  const id = details.pending?.requestID
  if (typeof id === "string" && WORKSPACE_UUID.test(id)) return `Publication is pending. Use \`!publish retry ${id}\` to resume it.`
  if (details.publication) return describePublication(Response.json(details))
  return "There is no retained publication for this repository. " + PUBLISH_USAGE
}

function failedEvidenceLine(requestID: unknown, reason?: unknown): string {
  const retry = typeof requestID === "string" && WORKSPACE_UUID.test(requestID)
    ? ` \`!publish retry ${requestID}\` can resend evidence only for recent publications.`
    : ""
  const guidance = typeof reason === "string" && (REVIEW_EVIDENCE_FAILURE_REASONS as readonly string[]).includes(reason)
    ? " " + reviewEvidenceFailureGuidance(reason as ReviewEvidenceFailureReason) : ""
  return `\nReview evidence was not delivered. Check the pull request for an evidence comment.${guidance}${retry}`
}

function verifiedPull(pull?: { number?: unknown; url?: unknown }) {
  return typeof pull?.url === "string" && typeof pull.number === "number"
}

function needsEvidenceGuidance(state: unknown) {
  return state === "failed" || state === "disabled"
}

/** Blood formats the verified PR and ordinary evidence states. The newer
 * evidence failures need reason-specific guidance instead of a generic retry. */
async function describePublication(response: Response): Promise<string> {
  const body = await response.json().catch(() => ({})) as {
    error?: unknown; code?: unknown; requestID?: unknown; draftRejectionResolved?: unknown
    evidence?: { state?: unknown; reason?: unknown }
    publication?: { requestID?: unknown; pullRequest?: { number?: unknown; url?: unknown } }
  }
  if (!response.ok) return publicationRefusal(body)
  if (body.draftRejectionResolved === true) return DRAFT_REJECTION_RESOLVED
  const { evidence } = body
  if (!evidence || !needsEvidenceGuidance(evidence.state)) return backend.describePublicationReply(true, body)
  const publication = body.publication
  const pull = publication?.pullRequest
  const text = backend.describePublicationReply(true, { publication })
  if (!verifiedPull(pull)) return text
  return text + (evidence.state === "failed"
    ? failedEvidenceLine(publication?.requestID, evidence.reason)
    : "\nReview evidence comments are off for this agent's GitHub connection. A workspace owner can enable them in Settings → GitHub after granting Issues or Pull requests write access.")
}

function publicationRefusal(body: { error?: unknown; code?: unknown; requestID?: unknown }): string {
  const reason = typeof body.error === "string" ? body.error : "Publication was refused."
  if (body.code === "WORKSPACE_DRAFT_CREATION_REJECTED" || body.code === "WORKSPACE_DRAFT_RESOLUTION_BLOCKED") return reason
  if (body.code === "WORKSPACE_PUBLICATION_PENDING" && typeof body.requestID === "string" && WORKSPACE_UUID.test(body.requestID)) {
    return `${reason} Use \`!publish retry ${body.requestID}\`.`
  }
  return `${reason} ${PUBLISH_USAGE}`
}

async function workspaceControl(rawArgs: string, services: SlackWorkspaceCommandServices): Promise<string> {
  if (!services.workspace) return backend.slackWorkspaceMessage("workspace_controls_unavailable")
  const parsed = backend.slackWorkspaceParseCommand(rawArgs)
  if (parsed.kind === "status") {
    return backend.slackWorkspaceStatusReply(await readSlackWorkspaceProfile(services.workspace))
  }
  if (parsed.kind === "usage" || parsed.kind === "invalid_name") return parsed.message
  const args = parsed.kind
  if (args === "discard") return discardControl(services.workspace, services)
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
