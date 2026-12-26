import { bearerFacts } from "./device-credentials.js"
import { bool, callJson, callText, jsonForBlood, wasm, writeText } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface AgentToolsTriageSectionJson {
  path: string
  lines?: string
  why: string
}

export interface AgentToolsTriageJson {
  summary: string
  priority: "Urgent" | "High" | "Medium" | "Low" | null
  priorityConfidence: "high" | "medium" | "low"
  priorityReason: string
  missingInfo: string[]
  questions: string[]
  codeSections: AgentToolsTriageSectionJson[]
  nextStep: string
}

export interface AgentToolsConstantsJson {
  triagePath: string
  publishPath: string
  codeChatPath: string
  commitPath: string
  credentialUsePath: string
  publishHeader: string
  publishHeaderValue: string
  cacheControl: string
  commitMaxBytes: number
  credentialMaxBytes: number
  commentMaxChars: number
  jsonLimit: number
  readTimeoutMs: number
  githubTimeoutMs: number
  commitTimeoutMs: number
  githubApi: string
  commitUrl: string
}

export interface AgentToolReplyJson {
  status: number
  body: unknown
  cacheControl?: string
  allow?: string
}

export type AgentToolsDispatchJson =
  | (AgentToolReplyJson & { action: "respond" })
  | { action: "dispatch"; route: "publish" | "code-chat" | "commit" | "credential-use" | "triage" }

export interface AgentToolsPublishPlanJson {
  action: "forward"
  headerName: string
  headerValue: string
}

export type AgentToolsCommitPlanJson =
  | (AgentToolReplyJson & { action: "respond" })
  | {
    action: "commit"
    request: { url: string; method: string; contentType: string; timeoutMs: number }
    jsonLimit: number
    readTimeoutMs: number
    missingError: string
    notWarm: AgentToolReplyJson
  }

export type AgentToolsCredentialPlanJson =
  | (AgentToolReplyJson & { action: "respond" })
  | { action: "forward" }

export type AgentToolsCodeChatPlanJson =
  | (AgentToolReplyJson & { action: "respond" })
  | {
    action: "notify"
    text: string
    delivered: AgentToolReplyJson
    failed: AgentToolReplyJson
  }

export interface AgentToolsGithubRequestJson {
  url: string
  method: string
  headers: Record<string, string>
  hasBody: boolean
  body?: string
  timeoutMs: number
  jsonLimit: number
  readTimeoutMs: number
}

export interface AgentToolsTreeResultJson {
  available: boolean
  paths: string[]
  truncated: boolean
}

export interface AgentToolsLineCountResultJson {
  available: boolean
  lines: number
}

export interface AgentToolsVerifyFirstJson {
  triage: AgentToolsTriageJson
  dropped: AgentToolsTriageSectionJson[]
  measurePaths: string[]
  truncated: boolean
}

export interface AgentToolsVerifySecondJson {
  triage: AgentToolsTriageJson
  dropped: AgentToolsTriageSectionJson[]
  truncated: boolean
}

export interface AgentToolsViewerLoginJson {
  found: boolean
  login: string
}

export interface AgentToolsCommentPlanJson {
  action: "post" | "patch"
  url: string
}

export interface AgentToolsPriorityPlanJson {
  query: string
  variables: Record<string, unknown>
}

export interface AgentToolsPriorityIdsResultJson {
  ok: boolean
  issueID: string
  fieldID: string
  optionID: string
}

export interface AgentToolsStoredPriorityResultJson {
  present: boolean
  priority: string
}

export type AgentToolsPriorityStartJson =
  | { action: "outcome"; outcome: "unset" }
  | { action: "fetch_ids"; priority: string }

export interface AgentToolsPriorityFailureJson {
  action: "outcome"
  outcome: "failed"
  log: boolean
  event: string
}

export type AgentToolsPriorityAfterWriteJson =
  | { action: "outcome"; outcome: "suggested" }
  | { action: "verify_stored" }

export interface AgentToolsPriorityOutcomeJson {
  outcome: "set" | "failed"
}

export type AgentToolsTriageRequestJson =
  | { ok: false; error: string }
  | {
    ok: true
    error: string
    request: { repository: string; issue: number; triage: AgentToolsTriageJson; ref?: string }
  }

export type AgentToolsGateJson =
  | (AgentToolReplyJson & { action: "respond" })
  | { action: "continue" }

export type AgentToolsPublishRefJson =
  | (AgentToolReplyJson & { action: "respond" })
  | { action: "proceed"; ref: string }

export type AgentToolsPublishResultJson =
  | (AgentToolReplyJson & { action: "respond" })
  | (AgentToolReplyJson & { action: "publish" })

export const agentToolsBackend = {
  agentToolRouteMatches(path: string): boolean {
    if (typeof path !== "string") return false
    const input = writeText(path)
    return bool(wasm.agent_tool_route_matches(input.pointer, input.length))
  },
  agentToolRouteKey(raw: string): { key: string } | { status: 400; body: { error: string } } {
    return JSON.parse(callText(wasm.agent_tool_route_key, raw))
  },
  agentToolRouteTarget(pathname: string): string {
    return callText(wasm.agent_tool_route_target, pathname)
  },
  agentToolRouteOmitBody(method: string, second: boolean): boolean {
    if (typeof method !== "string") return false
    const input = writeText(method)
    return bool(wasm.agent_tool_route_omit_body(input.pointer, input.length, Number(second)))
  },
  agentToolsConstants(): AgentToolsConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.agent_tools_constants(p, l, o, ol))
  },
  agentToolsPath(path: string): boolean {
    return callFlag({ path }, wasm.agent_tools_path)
  },
  agentToolsDispatch(input: unknown): AgentToolsDispatchJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_dispatch(p, l, o, ol))
  },
  agentToolsPublishPlan(input: unknown = {}): AgentToolsPublishPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_publish_plan(p, l, o, ol))
  },
  agentToolsCommitPlan(input: unknown): AgentToolsCommitPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_commit_plan(p, l, o, ol))
  },
  agentToolsCredentialPlan(input: unknown): AgentToolsCredentialPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_credential_plan(p, l, o, ol))
  },
  agentToolsCredentialUnavailable(): AgentToolReplyJson & { action: "respond" } {
    return callJson({ available: false, bodyBytes: 0 }, (p, l, o, ol) => wasm.agent_tools_credential_plan(p, l, o, ol))
  },
  agentToolsCodeChatPlan(input: unknown): AgentToolsCodeChatPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_code_chat_plan(p, l, o, ol))
  },
  agentToolsGithubRequest(input: unknown): AgentToolsGithubRequestJson {
    const { facts, restore } = bearerFacts(input, "root")
    const plan = callJson<AgentToolsGithubRequestJson & { headers: { authorization: string } }>(facts, wasm.agent_tools_github_request)
    plan.headers.authorization = restore(plan.headers.authorization)
    return plan
  },
  agentToolsTreePlan(input: unknown): { url: string } {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_tree_plan(p, l, o, ol))
  },
  agentToolsTreeResult(input: unknown): AgentToolsTreeResultJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_tree_result(p, l, o, ol))
  },
  agentToolsLineCountPlan(input: unknown): { url: string } {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_line_count_plan(p, l, o, ol))
  },
  agentToolsLineCountResult(input: unknown): AgentToolsLineCountResultJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_line_count_result(p, l, o, ol))
  },
  agentToolsViewerLogin(input: unknown): AgentToolsViewerLoginJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_viewer_login(p, l, o, ol))
  },
  agentToolsCommentPlan(input: unknown): AgentToolsCommentPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_comment_plan(p, l, o, ol))
  },
  agentToolsCommentResult(input: unknown): { url: string | null } {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_comment_result(p, l, o, ol))
  },
  agentToolsTriageRequest(input: unknown): AgentToolsTriageRequestJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_triage_request(p, l, o, ol))
  },
  agentToolsVerifyFirst(input: unknown): AgentToolsVerifyFirstJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_verify_first(p, l, o, ol))
  },
  agentToolsVerifySecond(input: unknown): AgentToolsVerifySecondJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_verify_second(p, l, o, ol))
  },
  agentToolsPriorityIdsPlan(input: unknown): AgentToolsPriorityPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_priority_ids_plan(p, l, o, ol))
  },
  agentToolsStoredPriorityPlan(input: unknown): AgentToolsPriorityPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_stored_priority_plan(p, l, o, ol))
  },
  agentToolsPriorityIdsResult(input: unknown): AgentToolsPriorityIdsResultJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_priority_ids_result(p, l, o, ol))
  },
  agentToolsStoredPriorityResult(input: unknown): AgentToolsStoredPriorityResultJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_stored_priority_result(p, l, o, ol))
  },
  agentToolsPriorityStart(input: unknown): AgentToolsPriorityStartJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_priority_start(p, l, o, ol))
  },
  agentToolsPriorityFailure(input: unknown = {}): AgentToolsPriorityFailureJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_priority_failure(p, l, o, ol))
  },
  agentToolsPriorityAfterWrite(input: unknown): AgentToolsPriorityAfterWriteJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_priority_after_write(p, l, o, ol))
  },
  agentToolsPriorityOutcome(input: unknown): AgentToolsPriorityOutcomeJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_priority_outcome(p, l, o, ol))
  },
  agentToolsPublishBinding(input: unknown): AgentToolsGateJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_publish_binding(p, l, o, ol))
  },
  agentToolsPublishToken(input: unknown): AgentToolsGateJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_publish_token(p, l, o, ol))
  },
  agentToolsPublishTokenMissing(): AgentToolReplyJson & { action: "respond" } {
    return callJson({ tokenPresent: false }, (p, l, o, ol) => wasm.agent_tools_publish_token(p, l, o, ol))
  },
  agentToolsPublishRef(input: unknown): AgentToolsPublishRefJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_publish_ref(p, l, o, ol))
  },
  agentToolsPublishTreeMissing(input: unknown = {}): AgentToolReplyJson & { action: "respond" } {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_publish_tree_missing(p, l, o, ol))
  },
  agentToolsPublishResult(input: unknown): AgentToolsPublishResultJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_tools_publish_result(p, l, o, ol))
  },
  agentToolsTriageNotice(input: unknown): string {
    return callText((p, l, o, ol) => wasm.agent_tools_triage_notice(p, l, o, ol), jsonForBlood(input))
  },
}
