import { callJson, scalarText, wasm } from "./runtime.js"
import { callDecodedJson } from "./stored-json.js"

export interface GitHubReviewAutomationConstantsJson {
  rulePath: string
  connectionPath: string
  deliveryPath: string
  event: string
  taskLimit: number
  labelLimit: number
  labelLengthLimit: number
  branchLimit: number
}

export interface GitHubReviewAutomationRouteJson {
  action: "deliver" | "connection" | "read" | "save" | "not_found" | "method_not_allowed"
  status: number
  message: string
  allow: string
  error: string
  cacheControl: string
}

export interface GitHubReviewAutomationErrorPlanJson {
  status: number
  error: string
  cacheControl: string
}

export interface GitHubReviewAutomationRuleInputJson {
  reviewer: { kind: "user" | "team"; id: number }
  baseBranch: string
  requiredLabels: string[]
  expectedRevision: number | null
  expectedBindingID: string
  enabled: boolean
  task: string
}

export interface GitHubReviewAutomationParseRuleInputJson<T = GitHubReviewAutomationRuleInputJson> {
  ok: boolean
  value: T | null
}

export interface GitHubReviewAutomationRuleBasisJson {
  existing: boolean
  ruleID: string | null
  repositoryID: number | null
}

export interface GitHubReviewAutomationConnectionReplyJson {
  path: string
  secret: string
  event: "pull_request"
}

// Only string presence affects these gates. Preserve JSON behavior for
// non-string inputs, including the existing undefined marker.
function presence(value: unknown) {
  return typeof value === "string" ? Boolean(value) : value ?? null
}

export const githubReviewAutomationBackend = {
  githubReviewAutomationConstants(): GitHubReviewAutomationConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.github_review_automation_constants(p, l, o, ol))
  },
  githubReviewAutomationIsRead(method: string, path: string): boolean {
    return callJson({ method, path }, (p, l, o, ol) => wasm.github_review_automation_is_read(p, l, o, ol))
  },
  githubReviewAutomationIsPath(path: string): boolean {
    return callJson({ path }, (p, l, o, ol) => wasm.github_review_automation_is_path(p, l, o, ol))
  },
  githubReviewAutomationRoute(method: string, path: string): GitHubReviewAutomationRouteJson {
    return callJson({ method, path }, (p, l, o, ol) => wasm.github_review_automation_route(p, l, o, ol))
  },
  githubReviewAutomationErrorPlan(kind: string): GitHubReviewAutomationErrorPlanJson {
    return callJson({ kind }, (p, l, o, ol) => wasm.github_review_automation_error_plan(p, l, o, ol))
  },
  githubReviewAutomationParseRuleInput<T = GitHubReviewAutomationRuleInputJson>(
    value: unknown,
  ): GitHubReviewAutomationParseRuleInputJson<T> {
    return callJson({ value: value ?? null }, (p, l, o, ol) =>
      wasm.github_review_automation_parse_rule_input(p, l, o, ol))
  },
  githubReviewAutomationReadView<T = unknown>(journal: unknown): T {
    return callDecodedJson<T>({ journal: journal ?? null }, (p, l, o, ol) =>
      wasm.github_review_automation_read_view(p, l, o, ol))
  },
  githubReviewAutomationAvailableCredentials(master: unknown, key: unknown, provider: unknown): boolean {
    return callJson({ master: presence(master), key: key ?? null, provider: presence(provider) }, (p, l, o, ol) =>
      wasm.github_review_automation_available_credentials(p, l, o, ol))
  },
  githubReviewAutomationAvailableConfig(providerConfig: unknown): boolean {
    return callJson({ providerConfig: providerConfig ?? null }, (p, l, o, ol) =>
      wasm.github_review_automation_available_config(p, l, o, ol))
  },
  githubReviewAutomationConnectionPrecheck(rule: unknown, key: unknown): boolean {
    return callJson({ rule: rule ?? null, key: key ?? null }, (p, l, o, ol) =>
      wasm.github_review_automation_connection_precheck(p, l, o, ol))
  },
  githubReviewAutomationConnectionGate(input: {
    rule: unknown; key: unknown; scope: unknown; master: unknown
  }): "rule_unavailable" | "webhooks_unconfigured" | "derive" {
    return callJson({
      rule: input.rule ?? null, key: input.key ?? null, scope: input.scope ?? null, master: presence(input.master),
    }, (p, l, o, ol) => wasm.github_review_automation_connection_gate(p, l, o, ol))
  },
  githubReviewAutomationConnectionSecretGate(secret: unknown): boolean {
    return callJson({ secret: presence(secret) }, (p, l, o, ol) =>
      wasm.github_review_automation_connection_secret_gate(p, l, o, ol))
  },
  githubReviewAutomationConnectionReply(path: string, secret: string): GitHubReviewAutomationConnectionReplyJson {
    const reply = callJson<GitHubReviewAutomationConnectionReplyJson>(
      { path, secret: typeof secret === "string" ? "" : secret }, wasm.github_review_automation_connection_reply)
    reply.secret = scalarText(secret)
    return reply
  },
  githubReviewAutomationRevisionMatches(previous: unknown, expectedRevision: unknown): boolean {
    return callJson({ previous: previous ?? null, expectedRevision: expectedRevision ?? null }, (p, l, o, ol) =>
      wasm.github_review_automation_revision_matches(p, l, o, ol))
  },
  githubReviewAutomationRuleBasis(previous: unknown, scope: unknown): GitHubReviewAutomationRuleBasisJson {
    return callJson({ previous: previous ?? null, scope: scope ?? null }, (p, l, o, ol) =>
      wasm.github_review_automation_rule_basis(p, l, o, ol))
  },
  githubReviewAutomationRepositoryGate(repositoryID: unknown): boolean {
    return callJson({ repositoryID: repositoryID ?? null }, (p, l, o, ol) =>
      wasm.github_review_automation_repository_gate(p, l, o, ol))
  },
  githubReviewAutomationBuildRule<T = unknown>(input: {
    input: unknown; scope: unknown; basis: unknown; repositoryID: unknown; newRuleID: unknown
  }): T {
    return callDecodedJson<T>(input, (p, l, o, ol) =>
      wasm.github_review_automation_build_rule(p, l, o, ol))
  },
  githubReviewAutomationSaveOutcome(saved: boolean): "read" | "conflict" {
    return callJson({ saved }, (p, l, o, ol) => wasm.github_review_automation_save_outcome(p, l, o, ol))
  },
  githubReviewAutomationDeliveryStatus(accepted: string): number {
    return callJson({ accepted }, (p, l, o, ol) => wasm.github_review_automation_delivery_status(p, l, o, ol))
  },
}
