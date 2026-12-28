import { callFlag } from "./stored-json.js"
import { callOut, callJson, isolatedJson, scalarText, callText, jsonForBlood, wasm } from "./runtime.js"

export interface WorkspaceAccessIngressTarget {
  key: string
  turnID: string
}

export interface WorkspaceAccessIngressActor {
  user: string
  team: string
  channel: string
}

export type WorkspaceAccessIngressActionPlan =
  | { proceed: false; actor: null; target: null }
  | { proceed: true; actor: WorkspaceAccessIngressActor; target: WorkspaceAccessIngressTarget }

export interface WorkspaceAccessIngressHeader {
  name: string
  value: string
}

export interface WorkspaceAccessIngressPage {
  status: number
  html: string
  headers: WorkspaceAccessIngressHeader[]
}

export interface WorkspaceAccessIngressSubmission {
  ok: boolean
  capability: string
  key: string
}

export interface WorkspaceAccessIngressPageSpec {
  status: number
  message: string
  target: WorkspaceAccessIngressTarget | null
}

export type WorkspaceAccessIngressRoute =
  | { action: "page"; page: WorkspaceAccessIngressPageSpec; target: null }
  | { action: "submission"; page: WorkspaceAccessIngressPageSpec; target: WorkspaceAccessIngressTarget }

export interface WorkspaceAccessIngressForwardPlan {
  status: number
  message: string
}

export interface WorkspaceAccessIngressSubmitPayload {
  capability: string
  key: string
  origin: string
  turnID: string
}

export interface WorkspaceAccessIngressLinkPayload {
  user: string
  team: string
  channel: string
  turnID: string
}

type PrivateReplyPlan = { error: string } | {
  error: null; url: string; timeout: number
  flags: { unfurl_links: false; unfurl_media: false }; failure: string
}

export const workspaceAccessIngressBackend = {
  workspacePrivateReply(configured: boolean): PrivateReplyPlan {
    return JSON.parse(callOut((out, length) => wasm.workspace_private_reply(Number(configured), out, length))) as PrivateReplyPlan
  },
  workspacePrivateReplyAck(httpOK: boolean, acknowledged: unknown): boolean {
    return callFlag({ httpOK, acknowledged: typeof acknowledged === "boolean" ? acknowledged : null }, wasm.workspace_private_reply_ack)
  },
  workspaceAccessIngressIsAction(input: { payload: unknown }): boolean {
    return callFlag(input, wasm.workspace_access_ingress_is_action)
  },
  workspaceAccessIngressActionPlan(input: {
    payload: unknown
    botTokenPresent: boolean
  }): WorkspaceAccessIngressActionPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_ingress_action_plan(p, l, o, ol))
  },
  workspaceAccessIngressChannelOwns(input: {
    key: unknown
    resolutionState: string
    resolutionAgent: { tenantID: string; agentID: string } | null
    tenancyPresent: boolean
    tenancyMode: string | null
  }): boolean {
    return callFlag(input, wasm.workspace_access_ingress_channel_owns)
  },
  workspaceAccessIngressLinkRefusal(input: { status: number }): string {
    return callText((p, l, o, ol) => wasm.workspace_access_ingress_link_refusal(p, l, o, ol), jsonForBlood(input))
  },
  workspaceAccessIngressTargetPath(input: WorkspaceAccessIngressTarget): string {
    return callText((p, l, o, ol) => wasm.workspace_access_ingress_target_path(p, l, o, ol), jsonForBlood(input))
  },
  workspaceAccessIngressLinkMessage(input: { href: string }): string {
    const marker = "{private-link}"
    const template = callText(wasm.workspace_access_ingress_link_message, jsonForBlood({ href: marker }))
    return template.replace(marker, () => scalarText(input.href))
  },
  workspaceAccessIngressPage(input: {
    status: number
    message: string
    target: WorkspaceAccessIngressTarget | null
    nonce: string
  }): WorkspaceAccessIngressPage {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_ingress_page(p, l, o, ol))
  },
  workspaceAccessIngressSubmissionType(input: { contentType: string | null }): boolean {
    return callFlag(input, wasm.workspace_access_ingress_submission_type)
  },
  workspaceAccessIngressSubmission(input: { body: string }): WorkspaceAccessIngressSubmission {
    return isolatedJson(input, local => local.workspace_access_ingress_submission)
  },
  workspaceAccessIngressConnectRoute(input: {
    method: string
    pathname: string
    protocol: string
    originHeader: string | null
    urlOrigin: string
  }): WorkspaceAccessIngressRoute {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_ingress_connect_route(p, l, o, ol))
  },
  workspaceAccessIngressForwardPlan(input: { ok: boolean; status: number }): WorkspaceAccessIngressForwardPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_ingress_forward_plan(p, l, o, ol))
  },
  workspaceAccessIngressSubmitPayload(input: WorkspaceAccessIngressSubmitPayload): WorkspaceAccessIngressSubmitPayload {
    return isolatedJson(input, local => local.workspace_access_ingress_submit_payload)
  },
  workspaceAccessIngressLinkPayload(input: WorkspaceAccessIngressLinkPayload): WorkspaceAccessIngressLinkPayload {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_ingress_link_payload(p, l, o, ol))
  },
}