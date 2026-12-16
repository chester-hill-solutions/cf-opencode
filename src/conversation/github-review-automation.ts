import { z } from "zod"
import type { Env } from "../env"
import type { ConversationStore, AutomationScope } from "../state"
import { readBoundedJsonResponse } from "../http-json"
import { readGitHubCredential } from "../credential-read"
import { DEFAULT_AGENT, conversationSettings } from "../vault"
import { modelCredential } from "../provider-channel/keys"
import { parseConversationKey } from "../tenancy"
import { readGitHubReviewRepository } from "../github-review-source"
import { deriveGitHubReviewWebhookSecret, GITHUB_REVIEW_DELIVERY_PATH, githubReviewWebhookPath } from "../github-review-webhook"
import { githubReviewPreviewInput } from "../github-review-preview-contract"
import { GitHubReviewAccounting, parseGitHubReviewProviderConfig } from "./github-review-accounting"
import { GitHubReviewJournal, sameReviewScope, type ReviewDelivery, type ReviewScope, type ReviewSettings } from "./github-review-journal"
import { GitHubReviewRunner } from "./github-review-runner"

const RULE_PATH = "/workspace/automation/github/review"
const CONNECTION_PATH = `${RULE_PATH}/connection`
const ruleInput = githubReviewPreviewInput.omit({ pullNumber: true }).extend({
  expectedRevision: z.number().int().positive().nullable(),
  expectedBindingID: z.string().uuid(),
  enabled: z.boolean(),
  task: z.string().trim().min(1).max(4096).refine(task => new TextEncoder().encode(task).byteLength <= 4096),
})
type RuleInput = z.infer<typeof ruleInput>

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

function method(allow: string): Response {
  return new Response("method not allowed", { status: 405, headers: { allow } })
}

export function isGitHubReviewRead(request: Request, path: string): boolean {
  return request.method === "GET" && (path === RULE_PATH || path === CONNECTION_PATH)
}

export function isGitHubReviewPath(path: string): boolean {
  return path === GITHUB_REVIEW_DELIVERY_PATH || path === RULE_PATH || path === CONNECTION_PATH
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
    if (!scope?.bindingID) return undefined
    const binding = (await this.options.store.get()).workspaceRepository
    if (binding?.bindingID !== scope.bindingID) return undefined
    return { profileID: scope.profileID, bindingID: scope.bindingID, repository: new URL(binding.repository).pathname.slice(1) }
  }

  wake() { return this.runner.wake() }

  nextWake() { return this.journal.nextWake() }

  async retireIfIdle(): Promise<void> {
    if (!await this.journal.retireIfIdle()) throw new Error("GitHub review accounting is unresolved")
  }

  hasUnresolved() { return this.journal.hasUnresolved() }

  fetch(request: Request, path: string): Promise<Response> {
    if (path === GITHUB_REVIEW_DELIVERY_PATH) return this.deliver(request)
    if (path === CONNECTION_PATH) return request.method === "GET" ? this.connection() : Promise.resolve(method("GET"))
    if (path !== RULE_PATH) return Promise.resolve(reply({ error: "not found" }, 404))
    if (request.method === "GET") return this.read()
    if (request.method === "PUT") return this.save(request)
    return Promise.resolve(method("GET, PUT"))
  }

  private async read(): Promise<Response> {
    const { rule, pending, recent, unconfirmed } = await this.journal.get()
    return reply({ rule, pending: pending.map(run => run.receipt), recent, unconfirmed: unconfirmed ?? null })
  }

  private async connection(): Promise<Response> {
    const { rule } = await this.journal.get()
    const key = this.options.key()
    const master = this.options.env.GITHUB_REVIEW_WEBHOOK_KEY
    if (!rule || !key || !sameReviewScope(rule.scope, await this.scope())) return reply({ error: "GitHub review rule is unavailable" }, 409)
    if (!master) return reply({ error: "GitHub webhooks are not configured" }, 503)
    const secret = await deriveGitHubReviewWebhookSecret(master, key, rule.ruleID).catch(() => undefined)
    if (!secret) return reply({ error: "GitHub webhooks are not configured" }, 503)
    return reply({ path: githubReviewWebhookPath(key, rule.ruleID), secret, event: "pull_request" })
  }

  private async save(request: Request): Promise<Response> {
    const body = await readBoundedJsonResponse(new Response(request.body, { headers: request.headers }), 16 * 1024, 5000).catch(() => null)
    const parsed = ruleInput.safeParse(body)
    if (!parsed.success) return reply({ error: "Invalid GitHub review settings" }, 400)
    const input = parsed.data
    const next = await this.prepareRule(input)
    if (next instanceof Response) return next
    const saved = await this.options.lock(async () => {
      if (!sameReviewScope(next.scope, await this.scope())) return false
      return this.journal.save(input.expectedRevision, next)
    })
    return saved ? this.read() : reply({ error: "GitHub review settings or repository changed" }, 409)
  }

  private async prepareRule(input: RuleInput): Promise<ReviewSettings | Response> {
    if (input.enabled && !await this.available()) return reply({ error: "GitHub webhooks and the report provider must be configured" }, 503)
    const scope = await this.scope()
    if (!scope || scope.bindingID !== input.expectedBindingID) return reply({ error: "The selected Work repository changed" }, 409)
    const { rule: previous } = await this.journal.get()
    if ((previous?.revision ?? null) !== input.expectedRevision) return reply({ error: "GitHub review settings changed" }, 409)
    return this.buildRule(input, scope, previous)
  }

  private async buildRule(input: RuleInput, scope: ReviewScope, previous: ReviewSettings | null): Promise<ReviewSettings | Response> {
    const existing = sameReviewScope(previous?.scope, scope) ? previous : null
    const repositoryID = existing?.repositoryID ?? (await readGitHubReviewRepository({ repository: scope.repository, token: await this.token(scope.repository) }).catch(() => null))?.repositoryID
    if (!repositoryID) return reply({ error: "The bound GitHub repository could not be verified" }, 503)
    return {
      ruleID: existing?.ruleID ?? crypto.randomUUID(), revision: (input.expectedRevision ?? 0) + 1,
      scope, repositoryID, repository: scope.repository, task: input.task, enabled: input.enabled,
      reviewer: input.reviewer, baseBranch: input.baseBranch, labels: input.requiredLabels,
    }
  }

  private async available(): Promise<boolean> {
    const { GITHUB_REVIEW_WEBHOOK_KEY: master } = this.options.env
    const key = this.options.key()
    if (!master || !key || !await this.providerCredential() || !this.providerConfig()) return false
    return Boolean(await deriveGitHubReviewWebhookSecret(master, key, "00000000-0000-4000-8000-000000000000").catch(() => undefined))
  }

  private async deliver(request: Request): Promise<Response> {
    if (request.method !== "POST") return method("POST")
    const body = await request.json() as ReviewDelivery
    return this.options.lock(async () => {
      const scope = await this.scope()
      if (!scope) return new Response(null, { status: 204 })
      const accepted = await this.journal.deliver(body, scope)
      return new Response(null, { status: accepted === "ack" ? 204 : 503 })
    })
  }
}
