import { readBoundedJsonResponse } from "./http-json"
import { readGitHubReviewDiff, readGitHubReviewSnapshot, type GithubFetch } from "./github-review-source"
import { revalidateGitHubReview, type GitHubReviewEvent, type GitHubReviewMatch, type GitHubReviewRule } from "./github-review-trigger"
import { createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH, proxyProviderRequest, type ProviderProxyPorts } from "./provider-egress"
import { gitHubReviewInputTokenLimit, gitHubReviewOutputTokenLimit } from "./conversation/github-review-accounting"
import { githubReviewReportBackend as backend } from "./blood/api-github-review-report"
import type { GitHubReviewReportUsageJson } from "./blood/api-github-review-report"

type MatchFailure = Extract<GitHubReviewMatch, { matched: false }>["reason"]
type BlockReason = MatchFailure | "base_changed" | "source_unavailable" | "invalid_brief" | "admission_denied" | "admission_unconfirmed"

interface GitHubReviewReportIntent {
  conversationID: string
  task: string
  rule: GitHubReviewRule
  event: GitHubReviewEvent
}

export interface GitHubReviewReportSource {
  readonly repository: string
  readonly repositoryID: number
  readonly pullNumber: number
  readonly baseSHA: string
  readonly mergeBaseSHA: string
  readonly headSHA: string
  readonly treeSHA: string
  readonly sourceSHA256: string
}

type Usage = GitHubReviewReportUsageJson

export type GitHubReviewReportOutcome =
  | { kind: "blocked"; reason: BlockReason }
  | { kind: "reported"; source: GitHubReviewReportSource; report: string; usage: Usage }
  | { kind: "unreported"; source: GitHubReviewReportSource; reason: "provider_not_contacted" | "provider_unconfirmed" | "invalid_reply"; usage: Usage | null }

interface GitHubReviewReportPorts {
  github?: { token?: string; fetcher?: GithubFetch }
  /** Model selected by trusted provider configuration for this conversation. */
  provider: ProviderProxyPorts & { model: string }
  /** Acknowledge durable usage ownership immediately before starting inference. */
  beforeInference(source: GitHubReviewReportSource): Promise<boolean>
}

const CONSTANTS = backend.githubReviewReportConstants()

function blocked(reason: BlockReason): Extract<GitHubReviewReportOutcome, { kind: "blocked" }> {
  return { kind: "blocked", reason }
}

async function readCurrent(intent: GitHubReviewReportIntent, github: GitHubReviewReportPorts["github"]) {
  const { event, rule } = intent
  const snapshot = await readGitHubReviewSnapshot({ repository: rule.repository, pullNumber: event.pullNumber, ...github })
  const requested = backend.githubReviewReportReviewerRequested({
    reviewer: rule.reviewer,
    requestedUsers: snapshot.requestedUsers,
    requestedTeams: snapshot.requestedTeams,
  })
  const match = revalidateGitHubReview(rule, event, snapshot, requested)
  return { snapshot, match }
}

async function prepareReport(intent: GitHubReviewReportIntent, github: GitHubReviewReportPorts["github"]) {
  const { snapshot, match } = await readCurrent(intent, github)
  if (!match.matched) return blocked(match.reason)
  const { repository, baseSHA, headSHA } = snapshot
  const diff = await readGitHubReviewDiff({ repository, baseSHA, headSHA, ...github })
  const content = JSON.stringify(diff)
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content))
  const source: GitHubReviewReportSource = Object.freeze(backend.githubReviewReportSourcePlan({
    repository, repositoryID: snapshot.repositoryID, pullNumber: snapshot.pullNumber,
    baseSHA, headSHA, mergeBaseSHA: diff.mergeBaseSHA, treeSHA: diff.treeSHA,
    sourceSHA256: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
  }))
  return { kind: "prepared" as const, source, content }
}

export async function recheckGitHubReviewSource(intent: GitHubReviewReportIntent, source: GitHubReviewReportSource, github: GitHubReviewReportPorts["github"]): Promise<BlockReason | undefined> {
  const current = await readCurrent(intent, github).catch(() => undefined)
  const plan = backend.githubReviewReportRecheckPlan({
    available: current !== undefined,
    match: current?.match ?? null,
    baseSHA: current?.snapshot.baseSHA ?? null,
    sourceBaseSHA: source.baseSHA,
  })
  return plan.action === "blocked" ? plan.reason : undefined
}

function reportRequest(model: string, token: string, task: string, content: string): Request {
  const plan = backend.githubReviewReportRequestPlan({ model, token, task, content })
  return new Request(`http://${PROVIDER_PROXY_HOST}${PROVIDER_PROXY_PATH}`, {
    method: plan.method,
    headers: plan.headers,
    signal: AbortSignal.timeout(plan.timeoutMs),
    body: JSON.stringify(plan.body),
  })
}

async function dispatchReport(intent: GitHubReviewReportIntent, source: GitHubReviewReportSource, content: string, ports: GitHubReviewReportPorts["provider"]): Promise<GitHubReviewReportOutcome> {
  let contacted = false
  try {
    const { scope, token } = await createProviderProxyGrant(intent.conversationID, ports.model, ports.now?.())
    const request = reportRequest(ports.model, token, intent.task, content)
    const response = await proxyProviderRequest(request, scope, {
      now: ports.now?.bind(ports),
      credential: () => ports.credential(),
      fetch: (outbound) => {
        contacted = true
        return ports.fetch(outbound)
      },
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error("Provider did not return a report")
    }
    const body = await readBoundedJsonResponse(response, CONSTANTS.maxResponseBytes, CONSTANTS.responseReadTimeoutMs).catch(() => undefined)
    return parseReport(body, source)
  } catch {
    // Once outbound fetch starts, only durable reconciliation can clear an unknown charge.
    const plan = backend.githubReviewReportFailurePlan({ contacted })
    return { kind: "unreported", source, reason: plan.reason, usage: null }
  }
}

function parseReport(value: unknown, source: GitHubReviewReportSource): GitHubReviewReportOutcome {
  const parsed = backend.githubReviewReportParse({ value })
  if (parsed.usage && (parsed.usage.prompt_tokens > gitHubReviewInputTokenLimit ||
      parsed.usage.completion_tokens > gitHubReviewOutputTokenLimit)) {
    return { kind: "unreported", source, reason: "invalid_reply", usage: null }
  }
  if (parsed.kind === "reported") {
    return { kind: "reported", source, usage: parsed.usage, report: parsed.report }
  }
  return { kind: "unreported", source, reason: parsed.reason, usage: parsed.usage }
}

/** Execute one admitted report against immutable source, without starting an agent runtime or exposing tools. */
export async function runGitHubReviewReport(intent: GitHubReviewReportIntent, ports: GitHubReviewReportPorts): Promise<GitHubReviewReportOutcome> {
  const precheck = backend.githubReviewReportPrecheck({
    conversationID: intent.conversationID,
    task: intent.task,
    model: ports.provider.model,
    rule: intent.rule,
    event: intent.event,
  })
  if (precheck.action === "blocked") return blocked(precheck.reason)
  const prepared = await prepareReport(intent, ports.github).catch(() => blocked("source_unavailable"))
  if (prepared.kind === "blocked") return prepared
  const stale = await recheckGitHubReviewSource(intent, prepared.source, ports.github)
  if (stale) return blocked(stale)

  const encoder = new TextEncoder()
  const bytes = encoder.encode(CONSTANTS.systemInstructions).length + encoder.encode(intent.task).length +
    encoder.encode(prepared.content).length
  if (bytes > gitHubReviewInputTokenLimit - 1024) return blocked("invalid_brief")
  const admitted = await ports.beforeInference(prepared.source).catch(() => undefined)
  const gate = backend.githubReviewReportAdmissionGate({
    present: admitted !== undefined,
    admitted: admitted === undefined ? null : admitted,
  })
  if (gate.action === "blocked") return blocked(gate.reason)
  return dispatchReport(intent, prepared.source, prepared.content, ports.provider)
}
