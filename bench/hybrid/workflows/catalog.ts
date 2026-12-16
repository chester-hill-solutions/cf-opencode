// Human decisions are explicit. Discovery does not classify a new operation
// by prefix or treat the presence of a handler as evidence of a passing flow.
export type Proof = { file: string; test: string; scope: string }
export const proofs = {
  caption: {
    file: "test/slack-images.test.ts", test: "sends an accepted caption and one validated file exactly once, including Slack dedupe",
    scope: "Local Slack image fixture, repeated event produces no second prompt",
  },
  unsupported: {
    file: "test/slack-images.test.ts", test: "refuses nonvision and unknown selected models before downloading or reserving",
    scope: "Local Slack image fixture, unsupported models receive no download or reservation",
  },
  replay: {
    file: "test/message-replay.test.ts", test: "replays the original Work receipt after key rollover without admitting another turn",
    scope: "Worker route, retained receipt, 401 without authorization, 409 on changed intent and concurrent retry",
  },
  steering: {
    file: "test/control-receipts.test.ts", test: "retains an ambiguous steer through restart and keeps replay-only lookup read-only",
    scope: "Mock SDK, lost reply and fresh object. Storage unchanged on lookup",
  },
  stop: {
    file: "tests/delivery-controls.test.ts", test: "retains ambiguous stop intent and does not retry after service recreation",
    scope: "Service fixture with ambiguous cancellation",
  },
  submit: {
    file: "test/cli-conformance.test.ts", test: "submit returns a turn, status and questions answer from it",
    scope: "CLI client against local Worker",
  },
  restart: {
    file: "scripts/smoke-work-cli-recovery.ts", test: "assert.equal((replayed as typeof first).replayed, true)",
    scope: "Loopback Worker restart, synthetic issue and runtime, second client via scoped MCP, one prompt and one approval",
  },
  automation: {
    file: "test/automation-receipts.test.ts", test: "rolls back archival with a failed wake, then admits each legitimate occurrence once",
    scope: "Failed wake and repeated occurrence in a local Worker",
  },
  review: {
    file: "test/slack-reviewed-draft-episode.test.ts", test: "carries one signed Slack conversation through exact checks and a revised draft",
    scope: "Synthetic signed Slack episode only. Does not prove distinct directing, authorizing and accepting actors",
  },
  publish: {
    file: "tests/workspace-publish.test.ts", test: "replays a completed request without touching GitHub or the runtime and rejects altered input",
    scope: "Mocked publication service with identical and changed retry",
  },
  jobs: {
    file: "tests/conversation-job-descriptors.test.ts", test: "resolve known handlers and leave stale or unknown functions undispatched",
    scope: "Vocabulary only. No timer delivery or downstream effects",
  },
  edit: {
    file: "tests/standalone-workspace-ledger.test.ts", test: "concurrent identical plugin calls claim one durable edit and preserve its terminal receipt",
    scope: "Standalone SQLite and plugin concurrency fixture",
  },
  accounts: {
    file: "tests/standalone-native-lifecycle.test.ts", test: "native start and terminal settlement share a fence; an unresolved exact job keeps the hold",
    scope: "Local native lifecycle test, no provider",
  },
  wake: {
    file: "tests/standalone-session-jobs.test.ts", test: "standalone admission wake commits with state, survives reopen and fences a late acknowledgement",
    scope: "Portable state and wake transaction fixture",
  },
  native: {
    file: "tests/standalone-session-routes.test.ts", test: "native writer start and result are restricted to the verified tool peer",
    scope: "Synthetic route and peer checks, no guest",
  },
} satisfies Record<string, Proof>

export type Evidence = keyof typeof proofs
type Role = keyof typeof owners
// The evidence source is the record to inspect. Its availability or linkage
// must still be established per host. Never derive a human from an opaque ID.
export const owners = {
  account: ["Identity", "account holder", "session or operator policy", "account handler", "session and membership records"],
  work: ["Control Plane", "authenticated client", "workspace policy or bounded operator grant", "Conversation", "original request receipt and turn"],
  channel: ["Integrations", "provider channel caller", "active channel grant and alias", "provider channel controller", "scoped response record and request digest"],
  actual: ["Accounting", "operator", "accounting policy", "Settings and Conversation", "reservation, usage and settlement records"],
  branch: ["Workspace", "branch client", "repository and slot grant", "branch controller", "slot, revision and turn receipt"],
  slack: ["Integrations", "verified Slack actor", "signed intake and workspace policy", "Slack adapter", "verified delivery and thread binding"],
  automation: ["Automation", "rule owner or verified delivery", "saved revision and trigger policy", "automation scheduler", "delivery and occurrence receipt"],
  job: ["Runtime", "system on behalf of original caller or unknown legacy actor", "durable owner fence", "job handler", "job intent, due time and owner"],
  tool: ["Runtime", "dispatched session on behalf of caller", "scoped tool policy", "tool plugin", "operation, session and call receipt"],
  review: ["Workspace", "review requester", "repository scope and revision policy", "workspace service", "exact revision, checks and review decision"],
  native: ["Execution", "requesting session", "operator grant and execution fence", "native runner", "job receipt, revision and stop evidence"],
  operator: ["Operations", "operator", "operator policy", "controller", "authorized operation and recovery record"],
  public: ["Web", "visitor", "public access", "web handler", "public response"],
} as const

type Mode = "state" | "scoped" | "native" | "mixed" | "unknown"
export type Flow = {
  id: string; outcome: string; owner: string; mode: Mode; inputs: string; approval: string
  effects: string; budget: string; timeout: string; retry: string; failure: string; negative: string
  director: string; authorizer: string; executor: string; reviewer: string; parent: string; record: string
  entries: string[]; current?: Evidence; denial?: Evidence; candidate?: Evidence; gaps: number[]
}

type Detail = {
  approval?: string; budget?: string; timeout?: string; retry?: string; reviewer?: string; parent?: string
  inputs?: string; current?: Evidence; denial?: Evidence; candidate?: Evidence; gaps?: number[]
}

type Journey = [id: string, outcome: string, role: Role, mode: Mode, entries: string, effects: string,
  failure: string, negative: string, detail?: Detail]

function flow(...[id, outcome, role, mode, entries, effects, failure, negative, detail = {}]: Journey): Flow {
  const [owner, director, authorizer, executor, record] = owners[role]
  return {
    id, outcome, owner, director, authorizer, executor, record, mode, effects, failure, negative,
    entries: entries.split(/\s+/).filter(Boolean).map(entry => entry.replace(":@", ":/api/conversations/:key")),
    approval: "unknown", budget: "unknown", timeout: "unknown", inputs: "structured request",
    reviewer: "not applicable", parent: "unknown or legacy", retry: "Inspect the original request before retrying",
    gaps: [], ...detail,
  }
}

const held = "Require admission before dispatch. Preserve uncertain cost until reconciled."
const approval = { approval: "Explicit decision for the original scope", reviewer: "authorized reviewer or unknown", gaps: [502] }
const read = { approval: "access check", budget: "no new model admission expected", retry: "Repeat the same scoped read" }

export const flows: Flow[] = [
  flow("delegate", "Hand off a task and review the returned result", "work", "scoped", "",
    "scoped handoff", "Check original grant and parent task", "Deny a child outside the delegated scope",
    { ...approval, budget: held, parent: "directing request and bounded handoff", gaps: [134, 502] }),
  flow("handover", "Resume after a browser handover", "work", "mixed", "",
    "transfer interactive control", "Verify current session ownership", "Expired session cannot regain control",
    { ...approval, parent: "interrupted browser task", gaps: [194] }),
  flow("media", "Use supported media in web Chat and Context", "work", "mixed", "",
    "send or retain model-supported input", "Remove unsupported files or choose a compatible model",
    "Never upload unsupported media or silently drop an attachment",
    { inputs: "selected-model media", budget: held, gaps: [470] }),
  flow("entry", "Open the product or check reachability", "public", "state",
    "entry:/health web:index.html web:ui-kit/index.html",
    "render or report health", "Check deployment availability", "Public response must not disclose private work", read),
  flow("account", "Sign in and recover account access", "account", "scoped",
    "entry:/api/session entry:/api/session/agent web:verify-email/index.html web:reset-password/index.html web:onboarding/index.html entry:/api/onboarding/github/callback forward:/api/onboarding GET:/api/onboarding/status prefix:/api/onboarding/opencode/ POST:/api/onboarding/reset GET:/api/onboarding/github/start POST:/api/onboarding/github/disconnect POST:/api/onboarding/finish prefix:/connect/workspace/",
    "session or provider connection", "Sign in again and verify intended workspace", "Expired identity must not resume another workspace", { gaps: [449] }),
  flow("settings", "Configure the agent and workspace", "account", "scoped",
    "web:settings/index.html GET:/api/settings PUT:/api/settings POST:/api/settings boundary:/api/agent/ boundary:/api/agent/name boundary:/api/workspace/ boundary:/api/agent/slack-access rollout:nameSuggestions",
    "configuration or membership changes", "Reload current policy", "Deny unprivileged changes"),
  flow("catalog", "Inspect models and scoped capabilities", "account", "state",
    "GET:/api/models boundary:GET:/api/models tool:aboiteau_capabilities",
    "capability discovery", "Check the credential and available models", "No private models outside the grant"),
  flow("operate", "Inspect host health and limits", "operator", "state",
    "GET:/api/health GET:/api/usage GET:/api/metrics GET:/api/leases forward:/api/limits boundary:GET:/api/usage boundary:GET:/api/limits",
    "inspect usage", "Review last confirmed observation", "Never report missing usage as zero", read),
  flow("diagnose", "Diagnose the active runtime", "operator", "mixed",
    "GET:/api/alerts DELETE:/api/alerts POST:/api/alerts/check GET:@/debug GET:@/debug/messages GET:@/debug/providers POST:@/debug/snapshot/invalidate",
    "diagnostics, alerts or invalidation", "Check operation state before repeating", "No secret-bearing response or duplicate alert"),
  flow("submit", "Submit work and obtain a durable receipt", "work", "mixed",
    "admission:messages delivery:http:queue delivery:mcp:queue POST:@/messages browser:POST:messages web:chat/index.html web:workspace/index.html cli:submit cli:revise mcp:submit",
    "turn, queue, steer or interrupt", "Check original request before resending", "No second dispatch for the same request",
    { current: "submit", budget: held, inputs: "text, CLI file or issue text, structured order where supported", gaps: [439, 442] }),
  flow("lookup", "Check original request from a fresh authorized client without re-entering the draft", "work", "state", "",
    "show the original receipt, still pending, or unknown", "Reauthorize and check the original request. Never resubmit on an unknown result.",
    "Revoked access must disclose nothing and unresolved cost must stay held without a duplicate effect",
    { ...read, inputs: "durable request reference", budget: "Preserve unresolved hold", parent: "original accepted request", gaps: [442, 449, 502] }),
  flow("replay", "Check the original receipt with the same request details", "work", "state",
    "POST:@/messages/replay browser:POST:messages/replay",
    "inspect the original receipt without admission", "Keep unknown work unresolved and inspect the original key",
    "Revoked access returns no receipt. Changed intent cannot dispatch. Missing or ambiguous evidence never creates a new turn.",
    { ...read, current: "replay", parent: "original submission key and exact intent", inputs: "original keyed request",
      budget: "Unresolved cost remains held", retry: "Same key and intent return the same receipt without another effect", gaps: [442, 449, 502] }),
  flow("resume", "Open the exact turn after a restart", "work", "state",
    "cli:link cli:status cli:wait cli:read mcp:status mcp:wait mcp:read entry:/mcp",
    "inspect progress, retained reply or approval", "Look up the original turn with current authorization", "Never show a sibling turn on expiry",
    { ...read, current: "restart", timeout: "MCP wait capped at 45 s. CLI wait defaults to 45 s", parent: "original turn", gaps: [439, 449] }),
  flow("observe", "Track multiple conversations and reconnect", "work", "state",
    "GET:/api/conversations boundary:GET:/api/conversations entry:/api/recent-requests boundary:GET:/api/recent-requests GET:@ GET:@/events GET:@/context GET:@/turns GET:@/turns/:id GET:@/turns/:id/reply cli:turns browser:GET:state browser:GET:events browser:GET:context browser:GET:turns browser:GET:turns/:id browser:GET:turns/:id/reply",
    "stream or inspect state and potentially refresh registry", "Refresh the exact conversation", "Concurrent conversation must not substitute its reply", { ...read, gaps: [442] }),
  flow("steer", "Direct an active turn without replacing its owner", "work", "scoped",
    "delivery:http:steer delivery:mcp:steer slack:steer", "change active direction", "Inspect the original acknowledgement", "Ambiguous delivery must not repeat after restart",
    { current: "steering", budget: held, parent: "prior instruction and active turn", inputs: "text", gaps: [502] }),
  flow("cancel", "Stop the intended turn", "work", "mixed",
    "delivery:http:interrupt delivery:mcp:interrupt POST:@/turns/:id/cancel browser:POST:turns/:id/cancel mcp:cancel cli:cancel slack:stop",
    "request stop. Slack may clear an idle queue or replace it with an explicit follow-up", "Inspect the queue and verify observed stop separately from settlement", "No duplicate interrupt or effect on successor",
    { current: "stop", budget: held, parent: "target turn and control request", gaps: [502] }),
  flow("questions", "Inspect the pending question", "work", "state",
    "GET:@/questions browser:GET:questions cli:questions mcp:questions",
    "read pending permissions", "Verify the target before answering", "Unavailable must differ from no pending questions", read),
  flow("approval", "Answer a scoped permission or question", "work", "mixed",
    "POST:@/questions/:id POST:@/permissions/:id browser:POST:questions/:id cli:answer mcp:answer slack:answer slack:cancel",
    "approve, refuse or resume work", "Reload approval and verify scope", "Expired or superseded approval cannot resume work",
    { ...approval, parent: "original question, turn and decision", budget: held }),
  flow("providerModels", "Inspect the model available to this channel", "channel", "state",
    "GET:/v1/models GET:/v1/models/:alias", "list the granted model alias",
    "Check the channel key and alias", "Reject an unrelated model alias", read),
  flow("provider", "Submit work from a provider-compatible client", "channel", "mixed",
    "POST:/v1/responses POST:/v1/chat/completions", "submit through the provider channel",
    "Work may continue after timeout. An unkeyed retry can duplicate work.", "Reject other credential types",
    { budget: held, inputs: "provider JSON request", timeout: "120 s foreground wait", parent: "channel, operation and request key",
      retry: "Reuse the original Idempotency-Key and input. Do not blindly retry an unkeyed timeout." }),
  flow("providerRetained", "Retrieve or cancel a retained response", "channel", "mixed",
    "GET:/v1/responses/:id POST:/v1/responses/:id/cancel", "read or request cancellation of an existing response",
    "Check original response status with a current grant", "A different grant must not access or cancel this response",
    { budget: held, parent: "original channel request", retry: "Inspect the same response ID after an interrupted cancellation" }),
  flow("goal", "Manage a saved objective", "work", "mixed", "boundary:/api/objectives/",
    "save or run a goal within its grant", "Review the current grant", "Expired grants cannot trigger work", { ...approval, budget: held }),
  flow("branch", "Use scoped branch MCP when WORKSPACE_PINNED_STARTS=true", "branch", "mixed",
    "entry:/mcp/branches mcp:list_branches mcp:start_branch mcp:branch_status mcp:read_branch mcp:cancel_branch rollout:pinnedStarts",
    "branch work or receipt inspection", "Check original branch slot", "Revoked grant cannot start a sibling", { budget: held }),
  flow("slack", "Manage a Slack thread and session", "slack", "mixed",
    "slack:event slack:help slack:setup slack:connect slack:usage slack:new slack:leave slack:model slack:sessions slack:session slack:status slack:remember slack:memory slack:forget forward:@/slack-intake POST:@/workspace-access/migrate",
    "thread, session, turn or memory", "Check the signed thread and retained delivery", "No duplicate delivery or leaked thread context",
    { inputs: "text, thread context", budget: held, gaps: [440] }),
  flow("attachments", "Send a model-supported attachment", "slack", "mixed",
    "slack:image", "media admission", "Choose a supported model or remove the image", "Deny unknown vision capability before downloading or reserving",
    { inputs: "image and optional caption", budget: held, current: "caption", denial: "unsupported" }),
  flow("workspace", "Select and prepare the repository", "review", "mixed",
    "GET:@/workspace/repository PUT:@/workspace/repository GET:@/workspace/profile PUT:@/workspace/profile GET:@/workspace/preflight browser:GET:workspace/profile browser:PUT:workspace/profile browser:GET:workspace/preflight browser:GET:workspace/repository browser:PUT:workspace/repository slack:repo slack:workspace",
    "binding, profile or preflight", "Check binding and pending discard", "No unexpected rebind while cleanup is pending"),
  flow("discard", "Delete a conversation or discard its workspace", "operator", "mixed",
    "slack:workspace:discard DELETE:@ GET:@/workspace/discard POST:@/workspace/discard browser:GET:workspace/discard browser:POST:workspace/discard",
    "delete conversation state or discard a disposable workspace. Slack !workspace discard retains conversation and financial records",
    "Inspect !workspace and !status. Recheck the receipt with the stable discard request ID and original profile revision.",
    "No new work during cleanup. A stale Slack discard must never discard a successor workspace", approval),
  flow("check", "Request or inspect repository checks", "native", "native",
    "admission:workspace/checks/project-setup admission:workspace/review/github-ci forward:@/workspace/checks prefix:/api/check-collector/ browser:POST:workspace/checks browser:POST:workspace/review/github-ci slack:check slack:checks POST:@/native-check/grant/revoke",
    "start, refresh or revoke a check", "Verify exact revision and job state", "Never accept a report for another revision", { ...approval, budget: held }),
  flow("review", "Inspect the exact revision and evaluate checks", "review", "scoped",
    "forward:@/workspace/review cli:review cli:source-checkpoint browser:GET:workspace/review browser:GET:workspace/review/patch browser:GET:workspace/review/changes browser:GET:workspace/review/summary browser:GET:workspace/review/source-checkpoint/patch slack:review",
    "review evidence", "Refresh the bound revision before a decision", "Unrelated check cannot validate the selected change",
    { ...approval, parent: "submitted revision and check", current: "review" }),
  flow("publish", "Publish the reviewed change once", "review", "mixed",
    "forward:@/workspace/publish browser:GET:workspace/publish browser:POST:workspace/publish slack:publish tool:publish_workspace agent:/api/agent/publish",
    "external repository publication", "Inspect the original publication ID and remote head", "Reject altered intent without pushing",
    { ...approval, current: "publish", parent: "reviewed tree and publication request", gaps: [502] }),
  flow("sync", "Synchronize the workspace", "review", "mixed",
    "forward:@/workspace/sync browser:GET:workspace/sync browser:PUT:workspace/sync browser:POST:workspace/sync job:workspace:sync/workspaceSync",
    "sync workspace state", "Compare local and remote revisions", "Never overwrite a newer head", approval),
  flow("restore", "Recover saved work", "review", "mixed",
    "admission:workspace/review/restore browser:POST:workspace/review/restore cli:recover-source cli:capture-source", "capture or recover a checkpoint",
    "Validate the checkpoint before continuing", "No replacement with a mismatched digest", { ...approval, gaps: [502] }),
  flow("reconcile", "Resolve uncertain spending", "actual", "state",
    "GET:@/accounting/cutover POST:@/accounting/cutover GET:@/accounting/reconciliation POST:@/accounting/reconciliation",
    "inspect or settle a reservation", "Compare provider evidence and original hold", "Unknown cost must not become zero",
    { ...approval, candidate: "accounts", budget: held, parent: "original reservation and provider receipt", gaps: [459, 502] }),
  flow("repair", "Recover or upgrade a runtime", "operator", "mixed",
    "GET:@/providers/repair POST:@/providers/repair GET:@/recovery POST:@/recovery GET:@/runtime/upgrade POST:@/runtime/upgrade POST:@/recycle",
    "repair, upgrade or recycle", "Inspect original operation before restarting", "No takeover based on lease expiry alone", approval),
  flow("trigger", "Run scheduled or externally triggered work", "automation", "mixed",
    "admission:workspace/automation/run forward:@/workspace/automation prefix:/api/automations/webhooks/ prefix:/api/webhooks/github/ entry:/api/webhooks/github/tickets boundary:GET:/api/agent/automations browser:GET:workspace/automation browser:PUT:workspace/automation browser:DELETE:workspace/automation browser:POST:workspace/automation/run browser:POST:workspace/automation/preview browser:POST:workspace/automation/github/preview browser:POST:workspace/automation/slack-destination/verify mcp:preview_github_review job:automation:run/automationRun job:github-review:run/githubReviewRun",
    "rule, preview, trigger, delivery or admission", "Inspect occurrence and saved revision", "Replayed delivery or superseded rule cannot dispatch twice",
    { budget: held, parent: "rule revision, occurrence or delivery", current: "automation", gaps: [439, 502] }),
  flow("feedback", "Verify harness feedback", "automation", "scoped",
    "entry:/api/harness-feedback/report entry:/api/webhooks/harness-feedback tool:report_harness_feedback job:harness-feedback:verify/harnessFeedbackVerify",
    "record or verify feedback", "Check the feedback receipt", "No unsigned delivery can authorize a change"),
  flow("jobs", "Recover a scheduled operation", "job", "mixed",
    "job:turn:observe/turnObserve job:admission:retry/admissionRetry job:checkpoint:retry/checkpointRetry job:recovery:wake/recoveryWake job:legacy:bootstrap/legacyBootstrap job:lease:renew/leaseRenew job:container:idle/idleClose job:check:notify/checkNotify job:reply:deliver/replyDeliver",
    "lifecycle wake, lease or notification", "Recheck ownership before dispatch", "Stale wakes must not affect a successor",
    { budget: held, parent: "original intent and generation", current: "jobs", candidate: "wake", gaps: [439, 458] }),
  flow("files", "Inspect and edit scoped files", "tool", "scoped",
    "tool:workspace_head tool:workspace_read_file tool:workspace_edit_files tool:workspace_edit_result tool:workspace_status agent:/api/agent/workspace-status tool:repository_inspect",
    "read files or commit edits", "Inspect the original operation and revision", "Concurrent identical calls must not apply an edit twice",
    { inputs: "paths, text and revision", budget: held, candidate: "edit" }),
  flow("native", "Start an authorized native check or writer", "native", "native",
    "tool:native_writer_start tool:native_writer_result tool:native_check_start tool:native_check_result",
    "isolated execution with scoped result", "Check job and stop evidence", "Wrong peer or revision cannot start work",
    { ...approval, budget: held, candidate: "native", gaps: [502] }),
  flow("agent", "Use an agent capability", "tool", "mixed",
    "agent:/api/agent/triage agent:/api/agent/code-chat agent:/api/agent/commit tool:publish_issue_triage tool:post_code_chat tool:commit_workspace",
    "triage, chat or commit", "Verify the original action", "Reject unauthorized scope or changed intent", approval),
  flow("credentials", "Grant scoped credential use", "tool", "mixed",
    "agent:/api/agent/credential-use tool:request_secret tool:secret_request_status tool:run_with_secret tool:request_credential tool:use_credential",
    "request or consume a credential grant", "Inspect grant and revoke if needed", "Do not reveal secret values to models or logs", approval),
]
