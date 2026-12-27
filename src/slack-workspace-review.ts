import { slackWorkspaceReviewBackend as backend } from "./blood/api-slack-workspace-review"
import { mrkdwnEscape } from "./adapters/slack"
import { PUBLICATION_COMMIT, type PublicationReceipt } from "./workspace-publication-contract"
import { WORKSPACE_UUID } from "./workspace-profile"
import type { SlackWorkspaceReview, WorkspaceReview, WorkspaceReviewCheck } from "./workspace-review"
import { reviewEvidenceFailureGuidance, type ReviewEvidenceSummary } from "./workspace-review-evidence"

const MAX_CHECK_DETAILS = 6
const RUN_IN_WORK = "Open Review in Work for details. Publication requires a separate `!publish` request."
type BoundRepository = NonNullable<WorkspaceReview["repository"]>
type PublicationReview = NonNullable<SlackWorkspaceReview["publication"]>
type ReviewRequest = NonNullable<PublicationReview["pending"]>

function code(value: string, max = 256): string {
  return `\`${mrkdwnEscape(value.slice(0, max).replaceAll("`", "'"))}\``
}

function checkLines({ checks, head }: WorkspaceReview): string[] {
  const current = checks.filter(check => head && check.comparison === "matches" && check.commit === head.commit && check.tree === head.tree)
  const historical = head ? checks.filter(check => check.comparison === "different").length : 0
  const unverified = checks.length - current.length - historical
  const lines = [`Checks for the observed revision · ${current.length} current, ${historical} historical, ${unverified} unverified.`]
  if (current.length === 0) lines.push("No check matches an observed commit and tree.")
  lines.push(...current.slice(0, MAX_CHECK_DETAILS).map(checkLine))
  if (current.length > MAX_CHECK_DETAILS) lines.push(`${current.length - MAX_CHECK_DETAILS} more current checks are available in Work.`)
  return lines
}

function checkLine(check: WorkspaceReviewCheck): string {
  const checkID = code(check.requestID.slice(0, 8), 8)
  const result = check.result
  if (!result) return `Check ${checkID} · ${check.status}; no result recorded.`
  return `Check ${checkID} · ${result.outcome}; local checker; cleanup ${result.cleanup}.`
}

function frozenPublication(status: "Pending" | "Stale", request: ReviewRequest, repository: BoundRepository): string {
  const { requestID, revision } = request
  const { bindingID, base, commit, tree } = revision
  if (!WORKSPACE_UUID.test(requestID) || bindingID !== repository.bindingID || base !== repository.baseCommit ||
      !PUBLICATION_COMMIT.test(commit) || !PUBLICATION_COMMIT.test(tree)) {
    return `${status} publication could not be verified against this repository binding.`
  }
  const next = status === "Pending" ? `Use \`!publish retry ${requestID}\` to resume this request.` : "Refresh Review in Work before publishing."
  return `${status} publication ${code(requestID, 36)} · frozen commit ${code(commit, 64)}, tree ${code(tree, 64)}. ${next}`
}

function evidenceSuffix(evidence: ReviewEvidenceSummary | null | undefined, repository: string, number: number): string {
  if (!evidence) return ""
  if (evidence.state === "disabled") return " Review evidence comments are off for this agent's GitHub connection."
  if (evidence.state === "failed") {
    const guidance = evidence.reason ? " " + reviewEvidenceFailureGuidance(evidence.reason) : ""
    return " Review evidence for this commit was not delivered." + guidance + " Retry publication to deliver it."
  }
  if (evidence.state === "pending") return " Review evidence for this commit is pending."
  const prefix = `${repository}/issues/${number}#issuecomment-`
  const url = evidence.commentURL
  if (url && url.toLowerCase().startsWith(prefix.toLowerCase()) && /^\d+$/.test(url.slice(prefix.length))) {
    return ` Review evidence for this commit: <${url}|GitHub evidence>.`
  }
  return " Review evidence is recorded for this commit."
}

function retainedPublication(receipt: PublicationReceipt, repository: string, evidence?: ReviewEvidenceSummary | null): string {
  const { draft, number, url } = receipt.pullRequest
  const expected = `${repository}/pull/${number}`
  if (!repository.startsWith("https://github.com/") || receipt.repository !== repository || !Number.isSafeInteger(number) || number < 1 ||
      !PUBLICATION_COMMIT.test(receipt.commit) || url.toLowerCase() !== expected.toLowerCase()) {
    return "The retained publication could not be verified against this bound repository."
  }
  const label = draft ? "Draft PR" : "PR"
  return `Retained publication for commit ${code(receipt.commit, 64)} · <${expected}|${label} #${number}>.${evidenceSuffix(evidence, repository, number)}`
}

function publicationLines(publication: PublicationReview | null, repository: BoundRepository): string[] {
  if (!publication) return ["Publication state is unavailable."]
  const lines: string[] = []
  if (publication.pending?.draftRejection) lines.push("The branch was pushed, but GitHub refused the draft. End the failed attempt in Work Review; the branch will stay on GitHub.")
  else if (publication.pending) lines.push(frozenPublication("Pending", publication.pending, repository))
  if (publication.stale) lines.push(frozenPublication("Stale", publication.stale, repository))
  if (publication.publication) lines.push(retainedPublication(publication.publication, repository.repository, publication.evidence))
  return lines.length ? lines : ["No retained publication for this binding."]
}

function unpublishedHeadLine(head: WorkspaceReview["head"], publication: PublicationReview | null): string[] {
  if (!head || !publication?.publication) return []
  return head.commit === publication.publication.commit
    ? []
    : ["Observed head differs from the published commit; no evidence is attached to the observed head yet."]
}

type BloodReview = Parameters<typeof backend.formatSlackWorkspaceReview>[0]

function supportsReview(input: SlackWorkspaceReview): input is SlackWorkspaceReview & BloodReview {
  const { publication } = input
  const evidence = publication?.evidence?.state
  return !publication?.pending?.draftRejection && evidence !== "failed" && evidence !== "disabled"
    && !input.review.checks.some(check => check.result?.outcome === "cancelled")
}

export function formatSlackWorkspaceReview(input: SlackWorkspaceReview): string {
  return supportsReview(input) ? backend.formatSlackWorkspaceReview(input) : reviewWithPublicationGuidance(input)
}

function reviewWithPublicationGuidance({ review, publication }: SlackWorkspaceReview): string {
  const { repository, head } = review
  const lines = ["*Workspace review*"]
  if (!repository) return [...lines, "No repository is bound to this workspace. Use `!repo` to inspect setup."].join("\n")
  lines.push(code(repository.repository))
  lines.push(`Base ${code(repository.baseBranch, 200)} · working branch ${code(repository.workingBranch, 200)}`)
  if (repository.status === "pending") {
    return [...lines, "Repository setup is pending. Send a normal message to attempt checkout."].join("\n")
  }
  if (repository.baseCommit) lines.push(`Base commit ${code(repository.baseCommit, 64)}`)
  if (head) {
    lines.push(`Observed commit ${code(head.commit, 64)} · tree ${code(head.tree, 64)}`)
    if (head.commit === repository.baseCommit) lines.push("No committed candidate differs from the base.")
  } else lines.push("Warm checkout or committed head is unavailable. Current revision checks are unverified.")

  lines.push(...checkLines(review), ...publicationLines(publication, repository))
  lines.push(...unpublishedHeadLine(head, publication))
  const baseline = review.coverage.baselineChecks === "recorded" ? "Recorded checks for the base commit." : "No retained baseline results."
  lines.push(`Coverage · ${baseline} Working-tree edits are unverified. Test/config impact and acceptance criteria were not evaluated.`)
  lines.push(RUN_IN_WORK)
  const text = lines.join("\n")
  return text.length <= 3800 ? text : "This summary exceeds one Slack message. Open Review in Work for the exact revision and results."
}

export async function slackWorkspaceReview(rawArgs: string, read?: () => Promise<SlackWorkspaceReview>): Promise<string> {
  const reply = backend.slackReviewGate(rawArgs, Boolean(read))
  if (reply || !read) return reply
  try {
    return formatSlackWorkspaceReview(await read())
  } catch {
    return backend.slackReviewGate(rawArgs, true, true)
  }
}
