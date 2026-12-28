import { decisionFiles } from "./blood"
import ts from "typescript"
import type { Entry, Read } from "./discover"

// These handlers split dispatch across aliases, regexes and several functions.
// Record reviewed operations explicitly; a prefix or browser allowlist is never
// enough. Pin the routing expressions below so new branches require review.
type Group = [workflow: string, file: string, anchor: string, verbs: string, paths: string]
const groups: Group[] = [
  ["agent", "conversation/agent-tools", "AGENT_TRIAGE_PATH", "POST", "/api/agent/triage /api/agent/code-chat /api/agent/commit"],
  ["agentPublish", "conversation/agent-tools", "AGENT_PUBLISH_PATH", "POST", "/api/agent/publish"],
  ["credentials", "conversation/agent-tools", "AGENT_CREDENTIAL_CONSENT_PATH", "POST", "/api/agent/credential-consent"],
  ["credentials", "agent-credential-consent-route", "githubConsentPath", "GET", "/api/agent/credential-consents"],
  ["credentials", "agent-credential-consent-route", "githubConsentDecisionPath", "POST", "/api/agent/credential-consents/decision"],
  ["credentials", "conversation/agent-tools", "AGENT_CREDENTIAL_USE_PATH", "POST", "/api/agent/credential-use"],
  ["files", "conversation/workspace-access", "WORKSPACE_STATUS_AGENT_PATH", "POST", "/api/agent/workspace-status"],
  ["account", "workspace-access-ingress", "workspaceConnectPage", "GET POST", "/connect/workspace/:key/:turn"],
  ["feedback", "harness-feedback-routes", "harnessFeedbackRoute", "POST", "/api/harness-feedback/report /api/webhooks/harness-feedback"],
  ["trigger", "ticket-intake-webhook", "handleTicketWebhook", "POST", "/api/webhooks/github/tickets"],
  ["account", "auth-config", "AUTH_CONFIG_PATH", "GET", "/api/auth/config"],
  ["account", "auth-routes", "AUTH_ROUTE_PREFIX", "prefix", "/api/auth/"],
  ["account", "auth-email", "emailPolicy.route(", "POST", "/api/auth/sign-up/email /api/auth/sign-in/email /api/auth/request-password-reset /api/auth/reset-password /api/auth/send-verification-email"],
  ["account", "auth-email", "handleEmailAuthRoute", "POST", "/api/auth/sign-out"],
  ["account", "auth-email", "emailPolicy.route(", "GET", "/api/auth/verify-email"],
  ["account", "auth-slack", "signIn.route(", "GET", "/api/auth/slack /api/auth/slack/start /api/auth/slack/callback"],
  ["account", "request-middleware", "browserSessionContext", "GET", "/api/session"],
  ["account", "agent-access", "switchAgent", "POST", "/api/session/agent"],
  ["operate", "quota-limits-route", "limitsApiRoute", "GET", "/api/limits"],
  ["account", "onboarding-github-token", "githubTokenRoute", "POST", "/api/onboarding/github/token"],
  ["account", "onboarding", "isOnboardingProxyPath", "GET HEAD", "/api/onboarding/opencode/models /api/onboarding/opencode/integrations /api/onboarding/opencode/integrations/:id/connect/oauth/:attempt"],
  ["account", "onboarding", "isOnboardingProxyPath", "POST", "/api/onboarding/opencode/integrations/:id/connect/key /api/onboarding/opencode/integrations/:id/connect/oauth /api/onboarding/opencode/integrations/:id/connect/oauth/:attempt/complete"],
  ["admin", "tenancy-admin", "tenantsCollectionRoute", "GET POST", "/api/tenants"],
  ["admin", "tenancy-admin", "agentsRoute", "GET POST", "/api/agents"],
  ["admin", "tenancy-admin", "channels", "GET PUT DELETE", "/api/agents/:id/channels"],
  ["admin", "tenancy-admin", "tenantsRoute(", "POST", "/api/tenants/:id/secrets /api/tenants/:id/owner/password-reset"],
  ["admin", "tenancy-admin", "agentBudgetRoute", "GET PUT", "/api/tenants/:id/agents/:agent/budget"],
  ["admin", "agent-internet-route", "operatorInternetRoute", "GET PUT", "/api/tenants/:id/agents/:agent/internet"],
  ["admin", "agent-access-grant", "adminGrantRoute", "GET PUT DELETE", "/api/tenants/default/agents/default/browser-access"],
  ["keys", "api-key-routes", "KEY_PATH", "GET POST", "/api/tenants/:id/keys"],
  ["keys", "api-key-routes", "KEY_PATH", "GET DELETE", "/api/tenants/:id/keys/:key"],
  ["keys", "api-key-routes", "KEY_PATH", "POST", "/api/tenants/:id/keys/:key/rotate"],
  ["keys", "api-key-routes", "KEY_PATH", "POST DELETE", "/api/tenants/:id/keys/:key/revoke"],
  ["transfer", "work-run-transfer-route", "backend.workRunTransferRoutePlan(", "POST", "/api/work-run-transfers/preview /api/work-run-transfers/offers /api/work-run-transfers/offers/:id/claim"],
  ["transfer", "work-run-transfer-route", "backend.workRunTransferRoutePlan(", "GET", "/api/work-run-transfers/results /api/work-run-transfers/offers/:id /api/work-run-transfers/results/:id"],
  ["admin", "workspace-team-route", "bootstrapRoute", "GET DELETE", "/api/tenants/:id/workspace/members"],
  ["admin", "workspace-team-route", "bootstrapRoute", "POST DELETE", "/api/tenants/:id/workspace/invitations"],
  ["settings", "workspace-team-route", "slackRoute", "GET PUT", "/api/agent/slack-access"],
  ["settings", "browser-work-scope", "scopedPreferences", "browser:GET browser:PUT", "/api/agent/preferences"],
  ["keyPreferences", "api-key-http", "apiKeyPreferencesRoute", "GET PUT", "/api/agent/preferences"],
  ["catalog", "agent-provider-route", "backend.agentProviderPlan(", "GET", "/api/agent/models /api/agent/integrations"],
  ["settings", "agent-provider-route", "submission", "POST", "/api/agent/integrations/:id/connect/key /api/agent/integrations/:id/connect/oauth /api/agent/integrations/:id/connect/oauth/:attempt/complete"],
  ["settings", "agent-provider-route", "backend.agentProviderPlan(", "POST DELETE", "/api/agent/integrations/:id/connect/oauth/:attempt"],
  ["settings", "agent-provider-route", "backend.agentProviderPlan(", "DELETE", "/api/agent/integrations/:id/connections/:connection"],
  ["settings", "provider-channel/keys", "keyPath", "GET POST DELETE", "/api/agent/provider-keys"],
  ["settings", "agent-github", "githubPermission", "GET POST PUT DELETE", "/api/agent/connections/github /api/agent/connections/github/code"],
  ["settings", "agent-github", "githubStartPath", "POST", "/api/agent/connections/github/start"],
  ["settings", "agent-github", "githubCallbackPath", "GET", "/api/agent/connections/github/callback"],
  ["lookup", "browser-work-scope", "recentOperation", "GET", "/api/recent-requests"],
  ["trigger", "browser-work-scope", "agentAutomations", "GET", "/api/agent/automations"],
  ["goal", "objective-route", "objectiveRoute", "GET PUT", "/api/objectives/:id"],
  ["goal", "objective-route", "operation", "POST", "/api/objectives/:id/dispatch /api/objectives/:id/settle /api/objectives/:id/review"],
  ["goal", "objective-route", "operation", "GET", "/api/objectives/:id/result"],
  ["slack", "slack-ingress", "handleSlackIngress", "POST", "/slack/events /slack/interactivity /slack/canary-route"],
  ["slack", "index-messages", "slackIntakeRoute", "GET", "@/slack-intake"],
  ["trigger", "github-review-webhook", "handleGitHubReviewWebhook", "POST", "/api/webhooks/github/:key/:rule"],
  ["trigger", "automation-webhook-route", "webhookIngress", "POST", "/api/automations/webhooks/:token"],
  ["trigger", "automation-webhook-route", "webhookManagement", "GET POST", "@/workspace/automation/webhook"],
  ["trigger", "conversation/automations", "backend.automationsRoute(", "GET PUT DELETE", "@/workspace/automation"],
  ["trigger", "conversation/automations", "indexSummary(", "GET", "@/workspace/automation/index"],
  ["trigger", "conversation/automations", "manualRunRequest", "POST", "@/workspace/automation/run"],
  ["occurrence", "conversation/automation-receipts", "lookupManualRun", "POST", "@/workspace/automation/run?lookup=1"],
  ["trigger", "conversation/automations", "previewReview", "POST", "@/workspace/automation/preview @/workspace/automation/github/preview @/workspace/automation/slack-destination/verify"],
  ["trigger", "conversation/github-review-automation", "githubReviewAutomationBackend.githubReviewAutomationRoute(", "GET PUT", "@/workspace/automation/github/review"],
  ["trigger", "conversation/github-review-automation", "githubReviewAutomationBackend.githubReviewAutomationRoute(", "GET", "@/workspace/automation/github/review/connection"],
  ["sync", "conversation/workspace-sync", "request.method", "GET PUT POST", "@/workspace/sync"],
  ["publish", "conversation/workspace-publish", "workspacePublishRoute", "GET POST", "@/workspace/publish"],
  ["check", "conversation/workspace-checks", "segments.length", "POST", "@/workspace/checks"],
  ["check", "conversation/workspace-checks", "segments.length", "GET", "@/workspace/checks/:id @/workspace/checks/:id/source @/workspace/checks/:id/freshness"],
  ["check", "conversation/native-check-registration", "createProjectSetup", "POST", "@/workspace/checks/project-setup"],
  ["review", "conversation/workspace-review", "reviewPath", "GET", "@/workspace/review @/workspace/review/patch @/workspace/review/changes @/workspace/review/summary"],
  ["check", "conversation/workspace-review", "WORKSPACE_GITHUB_CI_PATH", "POST", "@/workspace/review/github-ci"],
  ["restore", "conversation/workspace-review", "restoreWorkspaceReview", "POST", "@/workspace/review/restore"],
  ["review", "conversation/source-checkpoint", "downloadPath", "GET", "@/workspace/review/source-checkpoint @/workspace/review/source-checkpoint/patch"],
  ["restore", "conversation/source-checkpoint", "WORKSPACE_SOURCE_CHECKPOINT", "POST", "@/workspace/review/source-checkpoint"],
  ["collector", "workspace-check-collector", "handleCheckCollector", "GET", "/api/check-collector/pending /api/check-collector/conversations/:key/attempts/:id/source /api/check-collector/conversations/:key/attempts/:id/freshness"],
  ["collector", "workspace-check-collector", "handleCheckCollector", "POST", "/api/check-collector/conversations/:key/claim /api/check-collector/conversations/:key/attempts/:id/complete /api/check-collector/conversations/:key/attempts/:id/reconcile /api/check-collector/conversations/:key/offline-setup-receipts"],
  ["collector", "workspace-project-setup-ingress", "workspaceProjectSetupReportIngress", "POST", "/api/check-collector/conversations/:key/project-setup-receipts"],
]

// Only freeze discriminators, never full handler bodies. Changes to methods,
// path assembly, binding constants or matching grammar require a new review.
const dependencies = [
  "agent-credential-consent",
  "index", "fetch-router", "conversation", "slack-workspace-commands", "slack-commands", "conversation/slack-adapter", "branch-status-app", "mcp", "branch-mcp", "request-middleware", "workspace-access", "ticket-intake", "harness-feedback-contract", "work-run-transfer", "agent-github-contract", "agent-preferences",
  "conversation/workspace-project-setup-routes", "workspace-project-setup-report", "workspace-offline-setup-report", "workspace-review",
  "workspace-review-changes", "workspace-source-checkpoint", "workspace-check-request", "workspace-github-ci",
  "github-review-preview-contract", "slack-automation-destination-contract", "workspace-automation",
  "api-key-scope", "api-keys", "workspace-permissions", "workspace-features", "worker-routes",
  "agent-name-route", "agent-tool-route", "provider-channel/routes", "provider-channel/modes", "conversation/workspace-github-ci", "conversation/workspace-check-dispatcher",
]

// These decisions include returns and alias comparisons outside ordinary route guards.
const policyFunctions: Record<string, string[]> = {
  "provider-channel/keys": ["enabledModes", "brokerEnabled", "isolatedKey", "usable", "authorize", "authenticateProvider", "issue", "providerKeyStore"],
  "provider-channel/modes": ["enabledModes", "brokerEnabled"],
  "provider-channel/routes": ["providerChannel"],
  "api-key-http": ["apiKeyPreferencesRoute"],
  "request-middleware": ["preConversationRoute", "isAgentPreferencesPath"],
  "browser-work-scope": ["settingsAction", "scopedPreferences"],
}

function guard(node: ts.Node) {
  if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isSwitchStatement(node)) {
    const expression = ts.isConditionalExpression(node) ? node.condition : node.expression
    if (/\b(path|pathname|method|operation|parts|suffix|section|segments|kind|collection|action|route|command|args|rawArgs|name|reviewEnabled)\b|Route\(|Path\(/i.test(expression.getText())) return expression
  }
  if (ts.isBinaryExpression(node) && /^(?:args|first|path|pathname|operation|method|section|suffix|parts|segments|command|kind|collection|action)$/.test(node.left.getText())) return node
  return undefined
}

function discriminator(node: ts.Node) {
  if (ts.isCallExpression(node) && /Route$|Path$|Ingress$|^registerBranchStatusApp$/.test(node.expression.getText())) return node.expression
  if (ts.isPropertyAssignment(node)) return ["capability", "pinnedStarts", "nameSuggestions", "enabled", "reviewEnabled"].includes(node.name.getText()) ? node : undefined
  if (ts.isCaseClause(node)) return node.expression
  if (ts.isRegularExpressionLiteral(node)) return node
  if (ts.isVariableDeclaration(node) && /path|segment|route|collection|prefix|capabilit|permission|^actions$|^(worker|settings|admin|owner)$/i.test(node.name.getText())) return node.initializer
  return routeLiteral(node)
}

function routeLiteral(node: ts.Node) {
  if (ts.isStringLiteralLike(node) && /^(?:(?:[A-Z]+ )?\/(?:api|workspace|slack)\/|ui:\/\/|(?:conversations|settings|usage|keys):|\w+[.-]\w+$)/.test(node.text)) return node
  return undefined
}

export function routingSignatures(load: Read) {
  const result: Record<string, string> = {}
  for (const source of new Set([...groups.map(([, file]) => file), ...dependencies])) {
    const file = `src/${source}.ts`
    const ast = ts.createSourceFile(file, load(file), ts.ScriptTarget.Latest, true)
    const parts: string[] = []
    function visit(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) && node.name && policyFunctions[source]?.includes(node.name.text)) {
        parts.push(node.getText())
        return
      }
      const value = guard(node) ?? discriminator(node)
      if (value) parts.push(value.getText())
      ts.forEachChild(node, visit)
    }
    visit(ast)
    result[file] = new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24)
  }
  for (const file of decisionFiles) {
    result[file] = new Bun.CryptoHasher("sha256").update(load(file)).digest("hex").slice(0, 24)
  }
  return result
}

function operations(methods: string, paths: string) {
  return methods.split(" ").flatMap(method => paths.split(" ").map(path => method + ":" + path.replace("@", "/api/conversations/:key")))
}

export function delegatedEntries(workflow: string) {
  return groups.flatMap(([owner, , , methods, paths]) => owner === workflow ? operations(methods, paths) : [])
}

export function delegated(load: Read): Entry[] {
  const found: Entry[] = []
  const sources = new Map<string, string>()
  for (const [, source, anchor, methods, paths] of groups) {
    const file = `src/${source}.ts`
    const text = sources.get(file) ?? load(file)
    sources.set(file, text)
    const index = text.indexOf(anchor)
    if (index < 0) throw new Error("Missing delegated handler " + file + ": " + anchor)
    const line = text.slice(0, index).split("\n").length
    for (const id of operations(methods, paths)) found.push({ file, line, id })
  }
  return found
}
