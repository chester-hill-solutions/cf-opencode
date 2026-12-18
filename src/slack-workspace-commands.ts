import { parseWorkspaceProfile, parseWorkspaceDiscardRecord, WORKSPACE_UUID, type WorkspaceProfile } from "./workspace-profile"
import { mrkdwnEscape } from "./adapters/slack"
import { DEFAULT_WORKSPACE_CHECK_ARGV, parseWorkspaceCheckArgv, type WorkspaceCheckRequest } from "./workspace-check"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositorySelection } from "./workspace-repository"
import type { PublicationRequest } from "./workspace-publication"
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
const REPO_USAGE = "To register an optional root repository before work starts, use `!repo https://github.com/owner/repo main aboiteau/task-123`. Use `!repo` to inspect this workspace."
const CARRY_WORK = "You can explicitly ask me to check out a repository in a new subfolder, copy only chosen files, preserve originals, exclude workspace/runtime metadata, and ask before overwriting conflicts. A private repository needs its root binding (`!repo`), because my own Git commands carry no credential. That checkout does not change the registered root repository or make the subfolder eligible for `!check`."

/** Slack escapes these three entities. Decode once, never reinterpret recursively. */
export function decodeSlackCommandEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt);/g, entity => entity === "&amp;" ? "&" : entity === "&lt;" ? "<" : ">")
}

export async function handleSlackWorkspaceCommand(name: string, rawArgs: string, services: SlackWorkspaceCommandServices | undefined): Promise<string | undefined> {
  if (!["workspace", "repo", "check", "checks", "publish"].includes(name)) return undefined
  if (!services) return "Workspace controls are unavailable here. No repository, check or prompt was started."
  if (name === "workspace") return workspaceControl(rawArgs, services)
  if (name === "publish") return publishControl(rawArgs, services)
  if (name === "check" || name === "checks") return checkControl(name, rawArgs, services)
  const args = decodeSlackCommandEntities(rawArgs).trim()
  let selection: ReturnType<typeof parseWorkspaceRepositorySelection> | undefined
  if (args && args !== "status") {
    // Slack may turn a pasted URL into <url|label>; only its URL is authoritative.
    const match = /^(<https:\/\/[^<>|\s]+(?:\|[^<>]{1,200})?>|https:\/\/[^\s<>]+)\s+([^\s<>]+)\s+([^\s<>]+)$/.exec(args)
    if (!match) return REPO_USAGE
    const repository = match[1].startsWith("<") ? match[1].slice(1, -1).split("|", 1)[0] : match[1]
    try { selection = parseWorkspaceRepositorySelection({ repository, baseBranch: match[2], workingBranch: match[3] }) }
    catch { return "Repository or branch is unsupported. Use a GitHub HTTPS URL without credentials and distinct plain branch names. " + REPO_USAGE }
  }
  const response = await services.repository(new Request("https://conversation/workspace/repository", {
    method: selection ? "PUT" : "GET", ...(selection ? { headers: { "content-type": "application/json" }, body: JSON.stringify(selection) } : {}),
  }))
  if (response.status === 409) return "Keep this workspace, preserving its files and history. An existing root selection or prior work prevents registering a new root here. " + CARRY_WORK + " This command started no checkout, copy, or model request."
  if (!response.ok) return "Repository binding is unavailable or could not be saved. No prompt or runtime was started. " + REPO_USAGE
  let binding: ReturnType<typeof parseWorkspaceRepositoryBinding> | null
  try {
    const value: unknown = await response.json()
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "workspaceRepository")) throw new Error()
    const raw = (value as Record<string, unknown>).workspaceRepository
    binding = raw === null ? null : parseWorkspaceRepositoryBinding(raw)
    if (selection && (!binding || binding.repository !== selection.repository || binding.baseBranch !== selection.baseBranch || binding.workingBranch !== selection.workingBranch)) throw new Error()
  } catch { return "Repository binding could not be verified. No prompt or runtime was started." }
  if (!binding) return "Your general workspace is ready to use; a repository is optional. Ask me to create or edit files here. " + CARRY_WORK + " " + REPO_USAGE
  return [
    `Repository: ${binding.repository}`,
    `Base: \`${mrkdwnEscape(binding.baseBranch)}\`; working branch: \`${mrkdwnEscape(binding.workingBranch)}\`.`,
    binding.status === "pending" ? "Selection saved. The first normal message will attempt checkout and start the agent; this command started no runtime or provider." :
      `Binding is materialized at original base \`${binding.baseCommit}\`. This does not establish that checks passed.`,
  ].join("\n")
}


/** `!check` requests one argv; `!checks` reads the thread's records. */
async function checkControl(name: string, rawArgs: string, services: SlackWorkspaceCommandServices): Promise<string> {
  if (name === "checks") {
    if (rawArgs.trim()) return "Use `!checks` to inspect this thread's checks."
    return services.checks()
  }
  const args = decodeSlackCommandEntities(rawArgs).trim()
  const baseOption = /^--base(?:\s+|$)/.exec(args)
  const command = baseOption ? args.slice(baseOption[0].length) : args
  let argv: string[]
  try {
    argv = command ? parseWorkspaceCheckArgv(JSON.parse(command)) : [...DEFAULT_WORKSPACE_CHECK_ARGV]
  } catch { return 'Use `!check` for Bun tests, or an explicit JSON argv array such as `!check ["bun","test","test/example.test.ts"]`. Add `--base` after `!check` to check the bound base commit. No check was requested.' }
  return services.check(argv, baseOption ? "bound_base" : undefined)
}

function reviewCheckLine(checks: SlackWorkspaceReview["review"]["checks"], commit: string, tree: string): string {
  const matched = checks.filter(check => check.commit === commit && check.tree === tree)
  if (!matched.length) return "Checks: none recorded for this commit (unverified)."
  const described = matched.map(check => `${mrkdwnEscape(check.argv.join(" "))}: ${mrkdwnEscape(check.result?.outcome ?? check.status)}`)
  return `Checks for this commit: ${described.join("; ")}.`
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
  const args = decodeSlackCommandEntities(rawArgs).trim()
  if (args === "status") return publishStatus(services)
  if (args === "") return publishPreview(services)
  if (args === "now") return "Bare `now` is preview-only. Use `!publish` to review the exact candidate, then confirm its ID."
  if (/^confirm(?:\s|$)/.test(args)) return confirmPreview(args, services)
  try {
    const selected = parseSlackPublication(args)
    if (!selected) return PUBLISH_USAGE
    const publication = await services.publish({ requestID: selected.requestID ?? await services.publishRequestID(), ...selected })
    return await describePublication(publication)
  } catch { return PUBLISH_UNCONFIRMED }
}

function parseSlackPublication(args: string): Omit<PublicationRequest, "requestID"> & { requestID?: string } | undefined {
  const retry = /^retry\s+(\S+)$/.exec(args)
  if (retry?.[1] && WORKSPACE_UUID.test(retry[1])) return { requestID: retry[1] }
  const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+([\s\S]{1,200}))?$/.exec(args)
  if (!match) return undefined
  const [, bindingID, base, commit, tree, remote, title] = match
  try {
    const revision = parseWorkspaceRevision({ bindingID, base, commit, tree, remoteHead: remote === "none" ? null : remote })
    return { revision, ...(title ? { title } : {}) }
  } catch { return undefined }
}

async function publishStatus(services: SlackWorkspaceCommandServices): Promise<string> {
  const response = await services.publishStatus?.()
  if (!response?.ok) return "Publication status is unavailable."
  const details = await response.json() as { pending?: { requestID?: unknown; draftRejection?: unknown }; publication?: unknown }
  if (isDraftRejectionStatus(details.pending?.draftRejection)) return DRAFT_REJECTION
  const id = details.pending?.requestID
  if (typeof id === "string" && WORKSPACE_UUID.test(id)) return `Publication is pending. Use \`!publish retry ${id}\` to resume it.`
  if (details.publication) return describePublication(Response.json(details))
  return "There is no retained publication for this repository. " + PUBLISH_USAGE
}

function publicationField(value: unknown): string {
  return typeof value === "string" ? mrkdwnEscape(value) : ""
}

function safeGithubUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https:\/\/github\.com\/[^\s|<>]+$/.test(value) ? value : undefined
}

function deliveredEvidenceLine(pullUrl: unknown, commentURL: unknown): string {
  const url = safeGithubUrl(commentURL)
  if (!url) return ""
  const diff = safeGithubUrl(pullUrl)
  const diffText = diff ? ` Diff: <${mrkdwnEscape(diff)}/files|Files changed>.` : ""
  return `\nReview evidence: <${mrkdwnEscape(url)}|GitHub evidence>.${diffText}`
}

function failedEvidenceLine(requestID: unknown, reason?: unknown): string {
  const retry = typeof requestID === "string" && WORKSPACE_UUID.test(requestID)
    ? ` \`!publish retry ${requestID}\` can resend evidence only for recent publications.`
    : ""
  const guidance = typeof reason === "string" && (REVIEW_EVIDENCE_FAILURE_REASONS as readonly string[]).includes(reason)
    ? " " + reviewEvidenceFailureGuidance(reason as ReviewEvidenceFailureReason) : ""
  return `\nReview evidence was not delivered. Check the pull request for an evidence comment.${guidance}${retry}`
}

function publicationEvidenceLine(pullUrl: unknown, requestID: unknown, evidence: unknown): string {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return ""
  const { state, commentURL, reason } = evidence as { state?: unknown; commentURL?: unknown; reason?: unknown }
  if (state === "delivered") return deliveredEvidenceLine(pullUrl, commentURL)
  if (state === "failed") return failedEvidenceLine(requestID, reason)
  if (state === "disabled") return "\nReview evidence comments are off for this agent's GitHub connection. A workspace owner can enable them in Settings → GitHub after granting Issues or Pull requests write access."
  return state === "pending" ? "\nReview evidence is pending delivery." : ""
}

/** The Slack reply for a publish response. */
async function describePublication(response: Response): Promise<string> {
  const body = await response.json().catch(() => ({})) as { error?: unknown; code?: unknown; requestID?: unknown; evidence?: unknown; draftRejectionResolved?: unknown; publication?: { requestID?: unknown; branch?: unknown; commit?: unknown; pullRequest?: { number?: unknown; url?: unknown; draft?: unknown } } }
  if (!response.ok) return publicationRefusal(body)
  if (body.draftRejectionResolved === true) return DRAFT_REJECTION_RESOLVED
  const publication = body.publication
  const pull = publication?.pullRequest
  if (!publication || !pull || typeof pull.url !== "string" || typeof pull.number !== "number") {
    return "The push completed but the pull request could not be verified. Inspect `!repo` before retrying."
  }
  const branch = publicationField(publication.branch)
  const commit = publicationField(publication.commit)
  const label = pull.draft === true ? "Draft pull request" : "Pull request"
  const evidence = publicationEvidenceLine(pull.url, publication.requestID, body.evidence)
  return `${label} #${pull.number}: ${pull.url}\nBranch \`${branch}\`, commit \`${commit}\`. Check results are available separately.${evidence}`
}

function publicationRefusal(body: { error?: unknown; code?: unknown; requestID?: unknown }): string {
  const reason = typeof body.error === "string" ? body.error : "Publication was refused."
  if (body.code === "WORKSPACE_DRAFT_CREATION_REJECTED" || body.code === "WORKSPACE_DRAFT_RESOLUTION_BLOCKED") return reason
  if (body.code === "WORKSPACE_PUBLICATION_PENDING" && typeof body.requestID === "string" && WORKSPACE_UUID.test(body.requestID)) {
    return `${reason} Use \`!publish retry ${body.requestID}\`.`
  }
  return `${reason} ${PUBLISH_USAGE}`
}

const WORKSPACE_USAGE = "Use `!workspace` for status, `!workspace persistent [name]` to keep work, `!workspace disposable [name]` for an explicitly disposable workspace, or `!workspace discard` to discard a disposable workspace."
function envelope(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Workspace status unavailable")
  return value as Record<string, unknown>
}
export function describeWorkspaceProfile(profile: WorkspaceProfile): string {
  return [
    profile.name ? `Workspace: ${mrkdwnEscape(profile.name)}` : "Workspace: unnamed",
    `Retention: ${profile.retention}${profile.retention === "persistent" ? " (the default)" : ""}.`,
    profile.status === "discarding" ? "An explicit discard is pending; cleanup is not yet confirmed." :
      profile.retention === "disposable" ? "Recovery checkpoints remain in use until explicit `!workspace discard`. Finishing work or going idle does not discard it." :
        "Files and sessions are retained when work finishes or goes idle. Promotion to persistent preserves existing work.",
    "Durable projects, scripts, analysis, documents and prototypes may start blank and remain repository-free permanently. Keeping work requires no git initialization, commit or remote.",
  ].join("\n")
}
/** Stable event identity survives reset and never rebinds an old discard to new work. */
export function slackWorkspaceDiscardRequestID(conversationKey: string, eventID: string): Promise<string> {
  return workspaceCommandRequestID("discard", conversationKey, eventID)
}

export function slackWorkspacePublishRequestID(conversationKey: string, eventID: string): Promise<string> {
  return workspaceCommandRequestID("publish", conversationKey, eventID)
}

async function workspaceCommandRequestID(command: "discard" | "publish", conversationKey: string, eventID: string): Promise<string> {
  if (!conversationKey || !eventID || conversationKey.length > 512 || eventID.length > 512) throw new Error("Stable workspace command identity unavailable")
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([`aboiteau.slack.workspace.${command}.v1`, conversationKey, eventID])))).slice(0, 16)
  bytes[6] = (bytes[6]! & 15) | 128; bytes[8] = (bytes[8]! & 63) | 128
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
export async function readSlackWorkspaceProfile(service: NonNullable<SlackWorkspaceCommandServices["workspace"]>): Promise<WorkspaceProfile> {
  const response = await service(new Request("https://conversation/workspace/profile"))
  if (!response.ok) throw new Error("Workspace status unavailable")
  return parseWorkspaceProfile(envelope(await response.json()).workspace)
}
async function workspaceControl(rawArgs: string, services: SlackWorkspaceCommandServices): Promise<string> {
  if (!services.workspace) return "Workspace retention controls are unavailable here. No retention change or discard was requested."
  const args = decodeSlackCommandEntities(rawArgs).trim()
  if (!args || args === "status") return describeWorkspaceProfile(await readSlackWorkspaceProfile(services.workspace)) + "\n" + WORKSPACE_USAGE
  if (args === "discard") {
    const requestID = await services.discardRequestID?.()
    if (!requestID || !WORKSPACE_UUID.test(requestID)) return "Discard requires a stable command identity. No discard was requested."
    // Consult the durable receipt before current profile: replay must not refreeze a successor workspace.
    const priorResponse = await services.workspace(new Request("https://conversation/workspace/discard?requestID=" + requestID))
    if (!priorResponse.ok) return "Discard status could not be verified. No new discard was requested; inspect `!workspace`."
    const raw = envelope(await priorResponse.json()).discard
    let prior = raw === null ? null : parseWorkspaceDiscardRecord(raw)
    if (prior && prior.requestID !== requestID) throw new Error("Discard identity mismatch")
    if (prior?.status === "complete") return "Previously completed discard acknowledged. No new workspace was discarded. Slack conversation and financial records are retained."
    const profile = prior ? undefined : await readSlackWorkspaceProfile(services.workspace)
    if (profile?.status === "discarding") {
      const pendingResponse = await services.workspace(new Request("https://conversation/workspace/discard"))
      if (!pendingResponse.ok) return "Pending discard could not be verified. No new discard was requested; inspect `!workspace`."
      prior = parseWorkspaceDiscardRecord(envelope(await pendingResponse.json()).discard)
      if (prior.status !== "pending" || prior.expectedProfileID !== profile.profileID) throw new Error("Pending discard changed")
      // Keep this event's new ID: the lifecycle service durably aliases it to the frozen pending tuple.
    }
    const expectedProfileID = prior?.expectedProfileID ?? profile!.profileID, expectedRevision = prior?.expectedRevision ?? profile!.revision
    const response = await services.workspace(new Request("https://conversation/workspace/discard", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestID, expectedProfileID, expectedRevision }) }))
    if (!response.ok) return profile?.retention === "persistent" ?
      "Discard was not confirmed. This workspace is persistent: explicitly mark it disposable first with `!workspace disposable`, then use `!workspace discard`." :
      "Discard was not confirmed. The workspace may have changed or have unfinished work; inspect `!workspace` and `!status` before retrying."
    const receipt = parseWorkspaceDiscardRecord(envelope(await response.json()).discard)
    if (receipt.requestID !== requestID || receipt.expectedProfileID !== expectedProfileID || receipt.expectedRevision !== expectedRevision) throw new Error("Discard identity mismatch")
    return receipt.status === "complete" ? "Disposable workspace discarded. Slack conversation and financial records are retained." : "Discard is pending; cleanup is not yet confirmed. Inspect `!workspace` for status."
  }
  const match = /^(persistent|disposable)(?:\s+([\s\S]+))?$/.exec(args)
  if (!match) return WORKSPACE_USAGE
  const name = match[2]?.trim()
  if (name !== undefined && (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name))) return "Workspace names must be 1–80 characters without control characters. " + WORKSPACE_USAGE
  const profile = await readSlackWorkspaceProfile(services.workspace)
  const response = await services.workspace(new Request("https://conversation/workspace/profile", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedProfileID: profile.profileID, expectedRevision: profile.revision, retention: match[1], ...(name === undefined ? {} : { name }) }) }))
  if (!response.ok) return "Retention change was not confirmed. Inspect `!workspace` before retrying; no discard was requested."
  const updated = parseWorkspaceProfile(envelope(await response.json()).workspace)
  if (updated.profileID !== profile.profileID || updated.retention !== match[1] || (name !== undefined && updated.name !== name)) throw new Error("Workspace profile changed")
  return describeWorkspaceProfile(updated) + "\nExisting files and session state were preserved. No runtime or model was started by this command."
}
