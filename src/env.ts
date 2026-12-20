import type { GithubAppEnv } from "./github-app"
import type { BrowserContainerSource } from "./browser-mcp"
import type { WorkspaceFeatureEnv } from "./workspace-features"

export interface Env extends BrowserContainerSource, WorkspaceFeatureEnv, GithubAppEnv {
  /** Scoped inbound API. Off unless enabled for trusted or brokered agents, model or both. */
  PROVIDER_CHANNEL_MODES?: string
  /** Durable pending-message capacity, integer 1..100; default 10. */
  QUEUE_LIMIT?: string
  /** Decision model for the post-turn memory filter. All three or none; no host in code. */
  DECISION_URL?: string
  DECISION_API_KEY?: string
  DECISION_MODEL?: string
  /** Operator price card and token caps for the optional memory decision filter; absent disables model calls. */
  DECISION_PROVIDER_PRICE?: string
  /** Slack adapter is optional; without these the Slack routes return 503. */
  SLACK_SIGNING_SECRET?: string
  SLACK_BOT_TOKEN?: string
  /** Slack OAuth client id for sign-in; public, unlike the client secret. */
  SLACK_CLIENT_ID?: string
  /**
   * Slack OAuth redirect URI. Its shape is `<APP_ORIGIN>/api/auth/slack/callback`;
   * the value must match the one registered on the Slack app exactly.
   */
  SLACK_REDIRECT_URI?: string
  /** Extra allowed redirect URIs (comma separated); empty allows only SLACK_REDIRECT_URI. */
  SLACK_REDIRECT_ALLOWLIST?: string
  SLACK_AUTOMATION_DESTINATION?: string
  /** "markdown" enables prepared replies globally. "markdown:<channel>" opts in one channel. */
  SLACK_FINAL_REPLY_FORMAT?: string
  /** Operator-defined read-only JSON status connections for named workspaces. */
  WORKSPACE_STATUS_CONNECTIONS?: string
  /** Trusted provider URL templates used to resolve links supplied in Slack. */
  WORKSPACE_STATUS_PROVIDERS?: string
  WORKSPACE_STATUS_ORIGIN?: string
  /** Bot user id, used to strip mentions and skip our own messages. */
  SLACK_BOT_USER_ID?: string
  /** Opt-in allow-lists for who may start or steer a turn; unset allows. */
  SLACK_TEAM_ID?: string
  SLACK_ALLOWED_USERS?: string
  SLACK_ALLOWED_CHANNELS?: string
  CONVERSATION: DurableObjectNamespace<import("./conversation").Conversation>
  SETTINGS: DurableObjectNamespace<import("./settings-do").Settings>
  WORKSPACE_REPO?: string
  WORKSPACE_BRANCH?: string
  /** Optional trusted host that imports selected repositories into durable Stow. */
  WORKSPACE_IMPORTER?: Fetcher
  /** Dedicated private peer credential for WORKSPACE_IMPORTER; never a public API token. */
  WORKSPACE_IMPORTER_PEER_TOKEN?: string
  OPENCODE_MODEL: string
  /** Disposable staging only: exact "g1c-v1" loads the zero-inference G1-C model fixture. */
  G1_SYNTHETIC_PROVIDER?: string
  POLL_SECONDS: string
  /** Exact DO key allowed to select the isolated event-retention canary image. */
  EVENTED_CANARY_KEY?: string
  /** Opt in only never-started conversations to the persistent-event image. */
  EVENTED_FRESH_CONVERSATIONS?: string
  /** Seconds an unused runtime stays warm; production sets 300, code defaults to 30. */
  IDLE_CLOSE_SECONDS?: string
  /** Optional container size profile; defaults to custom-1cpu-2gib. */
  CONTAINER_INSTANCE_PROFILE?: string
  CHECKPOINTS: R2Bucket
  /** Optional D1 database holding tenants, agents and channel bindings. Bound means strict. */
  TENANCY?: import("./tenancy").TenancyDatabase
  /** Explicit migration switch: "legacy" keeps unbound Slack channels on legacy keys. */
  /** Test seam: route container calls to an HTTP origin instead of ctx.container. */
  CONTAINER_URL?: string
  /** Operator-only bearer token for provisioning, health and global routes. Tenant routes use hashed API keys. */
  OPERATOR_TOKEN?: string
  /** Opt in to the MCP connector; absent means the route does not exist. */
  MCP_ENABLED?: string
  /** Optional JSON secret containing expiring, scoped branch delegations. */
  BRANCH_MCP_GRANTS?: string
  /** Better Auth signing secret, at least 32 characters. Never commit a value. */
  BETTER_AUTH_SECRET?: string
  /** Kill switch for public sign-up: exactly "false" disables it. */
  SIGNUP_ENABLED?: string
  /** Public origin of the app: the auth base URL and the first trusted origin. */
  APP_ORIGIN?: string
  /** Extra trusted origins (comma separated) for auth and CSRF checks. */
  APP_TRUSTED_ORIGINS?: string
  /** Cloudflare Email Service send binding; the sender is stubbed until AUTH-2b. */
  EMAIL?: SendEmail
  /** Verified sender address for transactional email. */
  EMAIL_FROM?: string
  /** Display name on transactional email. */
  EMAIL_FROM_NAME?: string
  /** Separate host-only capability. Never forwarded into an agent or checker. */
  CHECK_COLLECTOR_TOKEN?: string
  CHECK_COLLECTOR_ID?: string
  CHECK_RUNNER_IMAGE_ID?: string
  /** Separate pinned checker image for offline setup fixture reports. */
  CHECK_SETUP_IMAGE_ID?: string
  CHECK_PROJECT_SETUP_APPROVAL?: string
  /** Collector image's actual architecture, not the agent VM architecture. */
  CHECK_RUNNER_PLATFORM?: string
  CHECK_RUNNER_TIMEOUT_MS?: string
  /** Optional pin for usage attribution to one verified offline machine profile. */
  CHECK_RUNNER_MACHINE_IDENTITY_SHA256?: string
  CHECK_SLACK_CHANNEL_ID?: string
  /** Signed legacy-router probe: restrict new thread ownership to this channel. */
  SLACK_CANARY_CHANNEL?: string
  SLACK_CANARY_NEW_THREADS?: string
  SLACK_CANARY_START_TS?: string
  /** Cloudflare rate-limit binding for message creation; optional in tests. */
  API_RATE_LIMIT?: RateLimit
  /** Cloudflare rate-limit binding in front of the auth endpoints; optional in tests. */
  AUTH_RATE_LIMIT?: RateLimit
  /**
   * Better Auth's in-isolate limiter: exactly "false" disables it. The durable
   * AUTH_RATE_LIMIT binding remains the cross-isolate bound either way.
   */
  AUTH_LIMITER_ENABLED?: string
  /** GitHub OAuth App, used by the onboarding wizard to clone private repos. */
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  /** Secret root for per-rule GitHub webhook credentials. */
  GITHUB_REVIEW_WEBHOOK_KEY?: string
  /** Signed `issues.opened` ingress that starts one triage turn per issue. */
  TICKET_INTAKE_WEBHOOK_KEY?: string
  /** The one repository whose opened issues are triaged. */
  TICKET_INTAKE_REPOSITORY?: string
  /** Conversation key that owns the triage workspace. Defaults to `ticket-intake`. */
  TICKET_INTAKE_CONVERSATION?: string
  /** Expose the publish tool in this conversation's runtime. */
  TICKET_INTAKE_AGENT?: string
  /** Public Worker origin the agent's publish tools call. */
  AGENT_TOOLS_ORIGIN?: string
  /** Comma-separated conversation keys that receive the publish tools. */
  AGENT_TOOLS_CONVERSATIONS?: string
  /** Slack channel id or name that receives automation comments. */
  CODE_CHAT_CHANNEL?: string
  /** Trusted JSON model and usage rates for text-only GitHub reviews. */
  GITHUB_REVIEW_PROVIDER?: string
  /** Optional issue destination and code workspace for the feedback agent. */
  HARNESS_FEEDBACK_REPOSITORY?: string
  HARNESS_FEEDBACK_BASE_BRANCH?: string
  /** Repository-scoped Issues credential, available only in the Worker. */
  HARNESS_FEEDBACK_GITHUB_TOKEN?: string
  /** Allow the webhook to verify public issues without a GitHub credential. */
  HARNESS_FEEDBACK_PUBLIC_ISSUE_READ?: string
  HARNESS_FEEDBACK_WEBHOOK_SECRET?: string
  /** Distinct capability for filing reports only. */
  HARNESS_FEEDBACK_REPORT_TOKEN?: string
  HARNESS_FEEDBACK_ORIGIN?: string
  HARNESS_FEEDBACK_REPORTERS?: string
  /** Slack channel for threshold alerts; posting also needs SLACK_BOT_TOKEN. */
  ALERT_CHANNEL?: string
  /** Human-needed alerts go here only; the routine channel is ALERT_CHANNEL. */
  ESCALATION_CHANNEL?: string
  /** Opt-in pilot: bound GitHub repository inspection consent through the durable Vault ledger. Default off. */
  VAULT_GITHUB_CONSENT?: string
  /** 64 hex characters; encrypts provider and GitHub credentials at rest. */
  VAULT_MASTER_KEY?: string
  /** Comma separated retained secrets; read-only, used to decrypt older archives. */
  VAULT_MASTER_KEY_PREVIOUS?: string
  /**
   * Explicit opt-out of archive encryption. Without a vault key, checkpoints
   * and account seeds fail closed unless this is exactly "1".
   */
  ALLOW_PLAINTEXT_ARCHIVES?: string
  /** Tenant key for stored credentials. Defaults to "default" (single tenant). */
  WORKSPACE_ID?: string
}

/** Model reference in provider/model[#variant] form. */
export function parseModelRef(ref: string | undefined): { providerID: string; id: string; variant?: string } | undefined {
  if (!ref) return undefined
  const [modelPart, variant] = ref.split("#", 2)
  const slash = modelPart.indexOf("/")
  if (slash <= 0 || slash === modelPart.length - 1) return undefined
  const providerID = modelPart.slice(0, slash)
  const id = modelPart.slice(slash + 1)
  return variant ? { providerID, id, variant } : { providerID, id }
}
