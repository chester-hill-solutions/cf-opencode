import { callJson, callText, jsonForBlood, wasm } from "./runtime.js"

export interface SlackCommandRouteJson {
  handler: string
  reply: string
}

export interface SlackCommandActionReplyJson {
  action: string
  reply: string
}

export interface SlackCommandStopPlanJson {
  hasFollowUp: boolean
  followUp: string
}

export interface SlackCommandSteerPlanJson {
  action: string
  guidance: string
  reply: string
}

export interface SlackCommandPreferredModelJson {
  useDefault: boolean
  model: string
}

export interface SlackCommandModelsPlanJson {
  ok: boolean
  reply: string
  models: unknown
}

export interface SlackCommandActiveModelJson {
  source: string
  model: string
}

export interface SlackCommandModelViewJson {
  action: string
  ref: string
  reply: string
}

export interface SlackCommandSessionTargetJson {
  action: string
  arg: string
  targetID: string
  lookupID: string
  reply: string
}

export interface SlackCommandSessionRecheckJson {
  ok: boolean
  selectedID: string
  reply: string
}

export interface SlackCommandStatusPanelJson {
  action: string
  text: string
  lines: string[]
  sessionID: string
}

export interface SlackCommandRememberPlanJson {
  action: string
  scope: string
  text: string
  reply: string
}

export interface SlackCommandForgetPlanJson {
  valid: boolean
  scope: string
  index: number
  reply: string
}

export interface SlackCommandFormPlanJson {
  action: string
  formID: string
  reply: string
  answer: unknown
}

function textCall(input: unknown, invoke: (p: number, l: number, o: number, ol: number) => number): string {
  return callText(invoke, jsonForBlood(input))
}

type NoticeBlock =
  | { type: "section"; text: { type: "mrkdwn"; text: string } }
  | { type: "context"; elements: [{ type: "plain_text"; text: string }] }

type SlackNoticeInput =
  | { kind: "notice"; title: string; detail: string; context?: string }
  | { kind: "requested"; outcome?: string; queue?: object }
  | { kind: "outcome"; state: string; cancellation?: object }

export const slackCommandsBackend = {
  slackNotice(input: SlackNoticeInput): { text: string; blocks: NoticeBlock[] } {
    // Unpaired UTF-16 units survived in plain text but became U+FFFD in mrkdwn.
    // Quote the escape character too so user text can never impersonate a unit.
    if (input.kind !== "notice") return callJson(input, wasm.slack_notice)
    const quote = (text: string) => text.replace(/~|[\uD800-\uDFFF]/gu,
      unit => unit === "~" ? "~~" : `~${unit.charCodeAt(0).toString(16)}`)
    const result = callJson<{ text: string; blocks: NoticeBlock[] }>({
      kind: "notice", title: quote(input.title), detail: quote(input.detail), context: quote(input.context ?? ""),
    }, wasm.slack_notice)
    const restore = (text: string, plain: boolean) => text.replace(/~~|~d[89a-f][0-9a-f]{2}/g,
      token => token === "~~" ? "~" : plain ? String.fromCharCode(parseInt(token.slice(1), 16)) : "\uFFFD")
    result.text = restore(result.text, true)
    for (const block of result.blocks) {
      if (block.type === "context") block.elements[0].text = restore(block.elements[0].text, true)
      else block.text.text = restore(block.text.text, false)
    }
    return result
  },
  slackCommandHelp(): string {
    return callText((p, l, o, ol) => wasm.slack_command_help(p, l, o, ol), "")
  },
  slackCommandRoute(name: string): SlackCommandRouteJson {
    return callJson({ name }, (p, l, o, ol) => wasm.slack_command_route(p, l, o, ol))
  },
  slackCommandErrorReply(name: string, message: string): string {
    return textCall({ name, message }, (p, l, o, ol) => wasm.slack_command_error_reply(p, l, o, ol))
  },
  slackCommandSetupReply(raw: string): string {
    // WHATWG parsing is host-specific. Blood also redacts relative or malformed links.
    const location = URL.canParse(raw) ? new URL(raw).href : raw
    return textCall({ raw: location }, (p, l, o, ol) => wasm.slack_command_setup_reply(p, l, o, ol))
  },
  slackCommandNewPlan(input: { sessionID: unknown; warm: boolean }): SlackCommandActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_new_plan(p, l, o, ol))
  },
  slackCommandSteerPlan(input: { args: string; warm: boolean }): SlackCommandSteerPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_steer_plan(p, l, o, ol))
  },
  slackCommandStopPlan(args: string): SlackCommandStopPlanJson {
    return callJson({ args }, (p, l, o, ol) => wasm.slack_command_stop_plan(p, l, o, ol))
  },
  slackCommandWorkspaceReply(input: { failed: boolean; reply: unknown }): string {
    return textCall(input, (p, l, o, ol) => wasm.slack_command_workspace_reply(p, l, o, ol))
  },
  slackCommandPreferredModel(modelOverride: unknown): SlackCommandPreferredModelJson {
    return callJson({ modelOverride }, (p, l, o, ol) => wasm.slack_command_preferred_model(p, l, o, ol))
  },
  slackCommandModelColdReply(model: unknown): string {
    return textCall({ model }, (p, l, o, ol) => wasm.slack_command_model_cold_reply(p, l, o, ol))
  },
  slackCommandModelsPlan(input: { failed: boolean; models: unknown }): SlackCommandModelsPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_models_plan(p, l, o, ol))
  },
  slackCommandActiveModel(input: { sessionID: unknown; session: unknown; modelOverride: unknown }): SlackCommandActiveModelJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_active_model(p, l, o, ol))
  },
  slackCommandModelView(input: { models: unknown; args: string; current: unknown }): SlackCommandModelViewJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_model_view(p, l, o, ol))
  },
  slackCommandSessionsGate(input: { warm: boolean; args: string }): SlackCommandActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_sessions_gate(p, l, o, ol))
  },
  slackCommandSessionsPrepare(sessions: unknown): unknown {
    const result = callJson<{ sessions: unknown }>({ sessions }, (p, l, o, ol) => wasm.slack_command_sessions_prepare(p, l, o, ol))
    return result.sessions
  },
  slackCommandSessionArg(args: string): string {
    return textCall({ args }, (p, l, o, ol) => wasm.slack_command_session_arg(p, l, o, ol))
  },
  slackCommandSessionTarget(input: {
    arg: string
    choiceKind: string
    choiceIndex: number
    choiceMessage: string
    sessions: unknown
  }): SlackCommandSessionTargetJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_session_target(p, l, o, ol))
  },
  slackCommandSessionRecheck(input: { arg: string; targetID: string; session: unknown }): SlackCommandSessionRecheckJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_session_recheck(p, l, o, ol))
  },
  slackCommandStatusPanel(input: { state: unknown; warm: boolean; model: unknown; retention: unknown }): SlackCommandStatusPanelJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_status_panel(p, l, o, ol))
  },
  slackCommandStatusDescribe(input: { lines: string[]; sessionID: string; session: unknown; forms: unknown }): string {
    return textCall(input, (p, l, o, ol) => wasm.slack_command_status_describe(p, l, o, ol))
  },
  slackCommandMemoryUnavailable(): string {
    return callText((p, l, o, ol) => wasm.slack_command_memory_unavailable(p, l, o, ol), "{}")
  },
  slackCommandRememberPlan(args: string): SlackCommandRememberPlanJson {
    return callJson({ args }, (p, l, o, ol) => wasm.slack_command_remember_plan(p, l, o, ol))
  },
  slackCommandRememberResult(input: { scope: string; ok: boolean; entryText: unknown; error: string }): string {
    return textCall(input, (p, l, o, ol) => wasm.slack_command_remember_result(p, l, o, ol))
  },
  slackCommandForgetPlan(args: string): SlackCommandForgetPlanJson {
    return callJson({ args }, (p, l, o, ol) => wasm.slack_command_forget_plan(p, l, o, ol))
  },
  slackCommandForgetResult(input: { ok: boolean; entryText: unknown; error: string }): string {
    return textCall(input, (p, l, o, ol) => wasm.slack_command_forget_result(p, l, o, ol))
  },
  slackCommandMemoryRender(input: { team: unknown; user: unknown }): string {
    return textCall(input, (p, l, o, ol) => wasm.slack_command_memory_render(p, l, o, ol))
  },
  slackCommandFormPrecheck(input: { sessionID: unknown; warm: boolean }): SlackCommandActionReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_form_precheck(p, l, o, ol))
  },
  slackCommandFormPlan(input: { name: string; args: string; forms: unknown }): SlackCommandFormPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_command_form_plan(p, l, o, ol))
  },
}
