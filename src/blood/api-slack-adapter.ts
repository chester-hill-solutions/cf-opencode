import { callJson, callText, jsonForBlood, wasm } from "./runtime.js"
import { callDecodedJson, callFlag } from "./stored-json.js"

export interface SlackAdapterPrecheckJson {
  ignore: boolean
  channel: string
  text: string
  hasImage: boolean
  isDm: boolean
  commandValid: boolean
  commandName: string
  commandArgs: string
}

export interface SlackAdapterTargetJson {
  channel: string
  replyTs?: string
}

export interface SlackAdapterRouteJson {
  ignore: boolean
  patchEngaged: boolean
  eventIDPresent: boolean
  eventID: string
}

export interface SlackAdapterUpgradePendingJson {
  message: string
  error: string
  status: number
}

export interface SlackAdapterWorkspaceServicesJson {
  mode: "full" | "review" | "none"
}

export interface SlackAdapterLeaveJson {
  patch: boolean
  reply: string
}

export interface SlackAdapterReservationJson {
  action: "refuse" | "resume" | "proceed"
  message: string
}

export interface SlackAdapterImageSelectionJson {
  present: boolean
  providerID: string
  id: string
}

export interface SlackAdapterIdentityJson {
  user: string
  team: string
  origin: string
  thread: string
  channel: string
}

export interface SlackAdapterWorkspaceContextJson {
  workspaceURL?: string
  retryWorkspace?: true
}

export interface SlackAdapterRequireIdleJson {
  ok: boolean
  error: string
}

export interface SlackAdapterSessionDetailJson {
  ok: boolean
  error: string
  modelPresent: boolean
  model: string
}

export interface SlackAdapterStopGateJson {
  action: "message" | "post"
  message: string
}

export interface SlackAdapterStopNoticeValueJson {
  channel: string
  replyTs?: string
  messageTs: string
}

export interface SlackAdapterStopStoreNoticeJson {
  record: boolean
  value: SlackAdapterStopNoticeValueJson | null
}

export interface SlackAdapterStopNoticeGateJson {
  update: boolean
  channel: string
  messageTs: string
}

export interface SlackAdapterDeliveryActionJson {
  action: "none" | "assistant" | "permission" | "error"
}

export interface SlackAdapterPostChunkedJson {
  calls: Array<{ method: string; body: Record<string, unknown> }>
}

export interface SlackAdapterFinalReplyJson {
  ok: boolean
  error: string
  body: string
  responseLimit: number
}

export interface SlackAdapterFinalReplyAckJson {
  ok: boolean
  error: string
}

export interface SlackAdapterApiRetryJson {
  action: "parse" | "retry" | "error"
  delayMs: number
  error: string
}

export interface SlackAdapterApiResultJson {
  ok: boolean
  error: string
}

export const slackAdapterBackend = {
  slackAdapterPrecheck(input: unknown): SlackAdapterPrecheckJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_precheck(p, l, o, ol))
  },
  slackAdapterTarget(input: unknown): SlackAdapterTargetJson {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_target(p, l, o, ol), jsonForBlood(input))) as SlackAdapterTargetJson
  },
  slackAdapterRoute(input: unknown): SlackAdapterRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_route(p, l, o, ol))
  },
  slackAdapterUpgradePending(input: unknown = {}): SlackAdapterUpgradePendingJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_upgrade_pending(p, l, o, ol))
  },
  slackAdapterWorkspaceServices(input: unknown): SlackAdapterWorkspaceServicesJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_workspace_services(p, l, o, ol))
  },
  slackAdapterLeave(input: unknown): SlackAdapterLeaveJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_leave(p, l, o, ol))
  },
  slackAdapterSetupUrl(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_setup_url(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterMessage(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_message(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterReservationDecision(input: unknown): SlackAdapterReservationJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_reservation_decision(p, l, o, ol))
  },
  slackAdapterImageSelection(input: unknown): SlackAdapterImageSelectionJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_image_selection(p, l, o, ol))
  },
  slackAdapterImageCompatibility(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_image_compatibility(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterSecureAccessBrief(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_secure_access_brief(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterRetentionPrompt(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_retention_prompt(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterWorkspaceBrief(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_workspace_brief(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterPromptContext(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_prompt_context(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterPromptFinal(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_prompt_final(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterAccessIdentity(input: unknown): SlackAdapterIdentityJson | null {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_access_identity(p, l, o, ol), jsonForBlood(input))) as SlackAdapterIdentityJson | null
  },
  slackAdapterWorkspaceContext(input: unknown): SlackAdapterWorkspaceContextJson {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_workspace_context(p, l, o, ol), jsonForBlood(input))) as SlackAdapterWorkspaceContextJson
  },
  slackAdapterErrorText(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_error_text(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterQueueFailure(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_queue_failure(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterQueueResult(input: unknown): Record<string, unknown> {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_queue_result(p, l, o, ol), jsonForBlood(input))) as Record<string, unknown>
  },
  slackAdapterRequireIdle(input: unknown): SlackAdapterRequireIdleJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_require_idle(p, l, o, ol))
  },
  slackAdapterUsageText(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_usage_text(p, l, o, ol), jsonForBlood(input))
  },
  slackAdapterSessionDetail(input: unknown): SlackAdapterSessionDetailJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_session_detail(p, l, o, ol))
  },
  slackAdapterSessionPatch<T = Record<string, unknown>>(input: unknown): T {
    return callDecodedJson<T>(input, (p, l, o, ol) => wasm.slack_adapter_session_patch(p, l, o, ol))
  },
  slackAdapterTurn<T = Record<string, unknown>>(input: unknown): T {
    return callJson<T>(input, (p, l, o, ol) => wasm.slack_adapter_turn(p, l, o, ol))
  },
  slackAdapterStopGate(input: unknown): SlackAdapterStopGateJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_stop_gate(p, l, o, ol))
  },
  slackAdapterStopPostBody(input: unknown): Record<string, unknown> {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_stop_post_body(p, l, o, ol), jsonForBlood(input))) as Record<string, unknown>
  },
  slackAdapterStopStoreNotice(input: unknown): SlackAdapterStopStoreNoticeJson {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_stop_store_notice(p, l, o, ol), jsonForBlood(input))) as SlackAdapterStopStoreNoticeJson
  },
  slackAdapterStopNoticeGate(input: unknown): SlackAdapterStopNoticeGateJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_stop_notice_gate(p, l, o, ol))
  },
  slackAdapterStopUpdateBody(input: unknown): Record<string, unknown> {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_stop_update_body(p, l, o, ol), jsonForBlood(input))) as Record<string, unknown>
  },
  slackAdapterDeliveryRefresh(input: unknown): boolean {
    return callFlag(input, wasm.slack_adapter_delivery_refresh)
  },
  slackAdapterDeliveryAction(input: unknown): SlackAdapterDeliveryActionJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_delivery_action(p, l, o, ol))
  },
  slackAdapterPostChunked(input: unknown): SlackAdapterPostChunkedJson {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_post_chunked(p, l, o, ol), jsonForBlood(input))) as SlackAdapterPostChunkedJson
  },
  slackAdapterFinalReply(input: unknown): SlackAdapterFinalReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_final_reply(p, l, o, ol))
  },
  slackAdapterFinalReplyAck(input: unknown): SlackAdapterFinalReplyAckJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_final_reply_ack(p, l, o, ol))
  },
  slackAdapterPermissionPost(input: unknown): Record<string, unknown> {
    return JSON.parse(callText((p, l, o, ol) => wasm.slack_adapter_permission_post(p, l, o, ol), jsonForBlood(input))) as Record<string, unknown>
  },
  slackAdapterApiRetry(input: unknown): SlackAdapterApiRetryJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_api_retry(p, l, o, ol))
  },
  slackAdapterApiResult(input: unknown): SlackAdapterApiResultJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_adapter_api_result(p, l, o, ol))
  },
  slackAdapterControlEventId(input: unknown): string {
    return callText((p, l, o, ol) => wasm.slack_adapter_control_event_id(p, l, o, ol), jsonForBlood(input))
  },
}
