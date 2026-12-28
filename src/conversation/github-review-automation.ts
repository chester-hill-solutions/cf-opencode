import type { Env } from "../env"
import type { ConversationStore, AutomationScope } from "../state"
import { readBoundedJsonResponse } from "../http-json"
import { readGitHubCredential } from "../credential-read"
import { DEFAULT_AGENT, conversationSettings } from "../vault"
import { modelCredential } from "../provider-channel/keys"
import { parseConversationKey } from "../tenancy"
import { readGitHubReviewRepository } from "../github-review-source"
import { deriveGitHubReviewWebhookSecret, githubReviewWebhookPath } from "../github-review-webhook"
import { GitHubReviewAccounting, parseGitHubReviewProviderConfig } from "./github-review-accounting"
import { GitHubReviewJournal, sameReviewScope, type ReviewDelivery, type ReviewScope, type ReviewSettings } from "./github-review-journal"
import { GitHubReviewRunner } from "./github-review-runner"
import { githubReviewAutomationBackend } from "../blood/api-github-review-automation"
import { automationsBackend } from "../blood/api-automations"

type RuleInput = {
  reviewer: { kind: "user" | "team"; id: number }
  baseBranch: string
  requiredLabels: string[]
  expectedRevision: number | null
  expectedBindingID: string
  enabled: boolean
  task: string
}

interface AutomationOptions {
  env: Env
  id: string
  storage: DurableObjectStorage
  store: Pick<ConversationStore, "get" | "beginTurn" | "transitionTurn" | "appendEvent">
  key(): string | undefined
  scope(): Promise<AutomationScope | null>
  lock<T>(task: () => Promise<T>): Promise<T>
  schedule(at: number): Promise<void>
}

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } })
}

function errorResponse(kind: string): Response {
  const plan = githubReviewAutomationBackend.githubReviewAutomationErrorPlan(kind)
  return Response.json({ error: plan.error }, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

export function isGitHubReviewRead(request: Request, path: string): boolean {
  return githubReviewAutomationBackend.githubReviewAutomationIsRead(request.method, path)
}

export function isGitHubReviewPath(path: string): boolean {
  return githubReviewAutomationBackend.githubReviewAutomationIsPath(path)
}

export class GitHubReviewAutomation {
  private readonly journal: GitHubReviewJournal
  private readonly runner: GitHubReviewRunner

  constructor(private readonly options: AutomationOptions) {
    const { id } = options
    this.journal = new GitHubReviewJournal({ storage: options.storage, store: options.store, schedule: options.schedule, now: () => Date.now() })
    this.runner = new GitHubReviewRunner({
      conversationID: id, journal: this.journal,
      accounting: new GitHubReviewAccounting(id, { fetch: (input, init) => this.settings().fetch(input, init) }),
      lock: options.lock, scope: () => this.scope(), token: repository => this.token(repository),
      configuration: () => this.providerConfig(), providerCredential: () => this.providerCredential(),
      fetchProvider: (request) => fetch(request), now: () => Date.now(),
    })
  }

  private providerConfig() {
    return parseGitHubReviewProviderConfig(this.options.env.GITHUB_REVIEW_PROVIDER)
  }

  /** Per-agent provider credential from the vault; no deployment-wide fallback. */
  private async providerCredential(): Promise<string | undefined> {
    const agent = parseConversationKey(this.options.key()) ?? DEFAULT_AGENT
    return (await modelCredential(this.options.env, agent))?.key
  }

  private settings() { return conversationSettings(this.options.env, this.options.key()) }

  private token(repository: string) { return readGitHubCredential(this.settings(), repository) }

  private async scope(): Promise<ReviewScope | undefined> {
    const scope = await this.options.scope()
    if (!scope || !automationsBackend.automationsReviewScopeReady(scope) || !scope.bindingID) return undefined
    const binding = (await this.options.store.get()).workspaceRepository
    if (!binding || !automationsBackend.automationsReviewBindingMatches(scope, binding)) return undefined
    return { profileID: scope.profileID, bindingID: scope.bindingID, repository: new URL(binding.repository).pathname.slice(1) }
  }

  wake() { return this.runner.wake() }

  nextWake() { return this.journal.nextWake() }

  async retireIfIdle(): Promise<void> {
    if (!await this.journal.retireIfIdle()) throw new Error("GitHub review accounting is unresolved")
  }

  hasUnresolved() { return this.journal.hasUnresolved() }

  fetch(request: Request, path: string): Promise<Response> {
    const route = githubReviewAutomationBackend.githubReviewAutomationRoute(request.method, path)
    if (route.action === "not_found") return Promise.resolve(reply({ error: route.error }, route.status))
    if (route.action === "method_not_allowed") {
      return Promise.resolve(new Response(route.message, { status: route.status, headers: { allow: route.allow } }))
    }
    if (route.action === "deliver") return this.deliver(request)
    if (route.action === "connection") return this.connection()
    if (route.action === "read") return this.read()
    if (route.action === "save") return this.save(request)
    return Promise.resolve(errorResponse("not_found"))
  }

  private async read(): Promise<Response> {
    return reply(githubReviewAutomationBackend.githubReviewAutomationReadView(await this.journal.get()))
  }

  private async connection(): Promise<Response> {
    const { rule } = await this.journal.get()
    const key = this.options.key()
    const master = this.options.env.GITHUB_REVIEW_WEBHOOK_KEY
    if (!rule || !key || !githubReviewAutomationBackend.githubReviewAutomationConnectionPrecheck(rule, key)) return errorResponse("rule_unavailable")
    const scope = await this.scope()
    const gate = githubReviewAutomationBackend.githubReviewAutomationConnectionGate({ rule, key, scope: scope ?? null, master: master ?? null })
    if (gate !== "derive" || !master) return errorResponse(gate === "derive" ? "webhooks_unconfigured" : gate)
    const secret = await deriveGitHubReviewWebhookSecret(master, key, rule.ruleID).catch(() => undefined)
    return this.connectionReply(rule, key, secret)
  }

  private connectionReply(rule: ReviewSettings, key: string, secret: string | undefined): Response {
    if (!secret || !githubReviewAutomationBackend.githubReviewAutomationConnectionSecretGate(secret)) return errorResponse("webhooks_unconfigured")
    const replyPath = githubReviewWebhookPath(key, rule.ruleID)
    return reply(githubReviewAutomationBackend.githubReviewAutomationConnectionReply(replyPath, secret))
  }

  private async save(request: Request): Promise<Response> {
    const body = await readBoundedJsonResponse(new Response(request.body, { headers: request.headers }), 16 * 1024, 5000).catch(() => null)
    const parsed = githubReviewAutomationBackend.githubReviewAutomationParseRuleInput<RuleInput>(body)
    if (!parsed.ok || parsed.value === null) return errorResponse("invalid_settings")
    const input = parsed.value
    const next = await this.prepareRule(input)
    if (next instanceof Response) return next
    const saved = await this.options.lock(async () => {
      if (!sameReviewScope(next.scope, await this.scope())) return false
      return this.journal.save(input.expectedRevision, next)
    })
    return githubReviewAutomationBackend.githubReviewAutomationSaveOutcome(saved) === "read" ? this.read() : errorResponse("save_conflict")
  }

  private async prepareRule(input: RuleInput): Promise<ReviewSettings | Response> {
    if (input.enabled && !await this.available()) return errorResponse("provider_unconfigured")
    const scope = await this.scope()
    if (!scope || !automationsBackend.automationsVerifyBinding(scope, input.expectedBindingID)) return errorResponse("repository_changed")
    const { rule: previous } = await this.journal.get()
    if (!githubReviewAutomationBackend.githubReviewAutomationRevisionMatches(previous ?? null, input.expectedRevision)) return errorResponse("settings_changed")
    return this.buildRule(input, scope, previous)
  }

  private async buildRule(input: RuleInput, scope: ReviewScope, previous: ReviewSettings | null): Promise<ReviewSettings | Response> {
    const basis = githubReviewAutomationBackend.githubReviewAutomationRuleBasis(previous ?? null, scope)
    let repositoryID = basis.repositoryID
    if (repositoryID === null) {
      repositoryID = (await readGitHubReviewRepository({ repository: scope.repository, token: await this.token(scope.repository) }).catch(() => null))?.repositoryID ?? null
    }
    if (!githubReviewAutomationBackend.githubReviewAutomationRepositoryGate(repositoryID)) return errorResponse("repository_unverified")
    const newRuleID = basis.ruleID === null ? crypto.randomUUID() : null
    return githubReviewAutomationBackend.githubReviewAutomationBuildRule<ReviewSettings>({ input, scope, basis, repositoryID, newRuleID })
  }

  private async available(): Promise<boolean> {
    const { GITHUB_REVIEW_WEBHOOK_KEY: master } = this.options.env
    const key = this.options.key()
    if (!master || !key) return false
    const provider = await this.providerCredential()
    if (!githubReviewAutomationBackend.githubReviewAutomationAvailableCredentials(master, key, provider ?? null)) return false
    if (!githubReviewAutomationBackend.githubReviewAutomationAvailableConfig(this.providerConfig() ?? null)) return false
    return Boolean(await deriveGitHubReviewWebhookSecret(master, key, "00000000-0000-4000-8000-000000000000").catch(() => undefined))
  }

  private async deliver(request: Request): Promise<Response> {
    const body = await request.json() as ReviewDelivery
    return this.options.lock(async () => {
      const scope = await this.scope()
      if (!scope) return new Response(null, { status: 204 })
      const accepted = await this.journal.deliver(body, scope)
      return new Response(null, { status: githubReviewAutomationBackend.githubReviewAutomationDeliveryStatus(accepted) })
    })
  }
}
