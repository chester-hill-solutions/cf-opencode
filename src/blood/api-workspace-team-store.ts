import type { TeamRole } from "../workspace-team.js"
import type { TenantAgentRefJson } from "./types.js"
import { callJson, callOut, wasm } from "./runtime.js"

export interface WorkspaceTeamConstantsJson {
  slot: string
  inner: string
  directoryPrefix: string
  hintPrefix: string
  invitationLifetimeMs: number
  invitationLimit: number
  memberLimit: number
  deniedError: string
  invalidError: string
  staleError: string
  expiredError: string
  roles: Array<{ id: string; rank: number; invites: string[] }>
}

export interface WorkspaceTeamErrorJson {
  status: number
  error: string
}

export type WorkspaceTeamErrorActionJson = "invalid" | "denied" | "stale"

export interface WorkspaceTeamPlanErrorJson {
  action: WorkspaceTeamErrorActionJson
  status: number
  error: string
}

export interface WorkspaceTeamPlanThrowJson {
  action: "throw"
  status: 0
  error: ""
  target: "keys" | "revision" | "agentID"
}

export type WorkspaceTeamInvitePlanJson =
  | WorkspaceTeamPlanErrorJson
  | {
    action: "proceed"
    status: 0
    error: ""
    email: string
    role: "admin" | "member"
    expiresAt: number
  }

export type WorkspaceTeamCancelPlanJson =
  | WorkspaceTeamPlanErrorJson
  | { action: "proceed"; status: 0; error: ""; directory: unknown }

export type WorkspaceTeamUpdatePlanJson =
  | WorkspaceTeamPlanErrorJson
  | { action: "proceed"; status: 0; error: ""; directory: unknown }
  | { action: "edit"; status: 0; error: ""; memberIndex: number; role: string }

export interface WorkspaceTeamAuthorityPlanJson {
  ok: boolean
  who?: unknown
  directory?: unknown
  memberIndex?: number
  role?: string | null
}

export type WorkspaceTeamInvitationPlanJson =
  | WorkspaceTeamPlanErrorJson
  | WorkspaceTeamPlanThrowJson
  | { action: "verify"; status: 0; error: ""; targetIndex: number; token: string }

export type WorkspaceTeamJoinPlanJson =
  | WorkspaceTeamPlanErrorJson
  | { action: "reply"; status: 200; error: ""; body: object }
  | { action: "hint"; status: 0; error: ""; hintBody: object; body: object }

export type WorkspaceTeamManagePlanJson =
  | { action: "join"; status: 0; error: ""; preview: boolean }
  | { action: "reply"; status: 200; error: ""; body: object }
  | { action: "view"; status: 200; error: "" }
  | { action: "invite"; status: 0; error: "" }
  | { action: "cancel"; status: 0; error: "" }
  | { action: "update"; status: 0; error: ""; remove: boolean }
  | WorkspaceTeamPlanErrorJson
  | WorkspaceTeamPlanThrowJson

export type WorkspaceTeamRouteJson =
  | { kind: "index"; action: string; tenant: ""; status: 0; error: "" }
  | { kind: "directory"; action: string; tenant: string; status: 0; error: "" }
  | { kind: "denied"; action: string; tenant: ""; status: number; error: string }

export type WorkspaceTeamDispatchJson =
  | {
    kind: "slack"
    status: 0
    error: ""
    agentID: string
    rolePresent: boolean
    role: unknown
    valuePresent: boolean
    value: unknown
  }
  | { kind: "manage"; status: 0; error: "" }
  | { kind: "denied"; status: number; error: string }
  | { kind: "throw"; status: 0; error: ""; target: "agentID" }

export type WorkspaceTeamIndexPlanJson =
  | { action: "invalid"; status: number; error: string }
  | {
    action: "reply" | "proceed"
    status: 200
    error: ""
    body: object
    store: boolean
    hints: string[]
  }

interface OwnerRow {
  userID: string
  userCreated: number
  tenantCreated: number
  agentCreated: number
}

// Prevent Wasm f64 coercion of strings, booleans and null.
function timestamp(value: unknown): number {
  return typeof value === "number" ? value : NaN
}

export const workspaceTeamStoreBackend = {
  workspaceOwnerError(available: boolean): string {
    return callOut((o, ol) => wasm.workspace_owner_error(Number(available), o, ol))
  },
  workspaceOwnerFields(row: OwnerRow | null): (keyof (TenantAgentRefJson & OwnerRow))[] | null {
    return JSON.parse(callOut((o, ol) => wasm.workspace_owner_fields(
      Number(Boolean(row?.userID)), timestamp(row?.userCreated), timestamp(row?.tenantCreated), timestamp(row?.agentCreated), o, ol,
    )))
  },
  workspaceManager(input: {
    agent: TenantAgentRefJson
    active: TenantAgentRefJson
    binding: TenantAgentRefJson | null
    role: TeamRole | null
  }): "admin" | "owner" | null {
    return callJson(input, (p, l, o, ol) => wasm.workspace_manager(p, l, o, ol))
  },
  workspaceTeamConstants(): WorkspaceTeamConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.workspace_team_constants(p, l, o, ol))
  },
  workspaceTeamNames(input: { id: string }): { directoryName: string; hintName: string } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_names(p, l, o, ol))
  },
  workspaceTeamAction(input: { action: string }): { url: string } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_action(p, l, o, ol))
  },
  workspaceTeamError(input: { kind: string }): WorkspaceTeamErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_error(p, l, o, ol))
  },
  workspaceTeamDelegates(input: { role?: unknown; target?: unknown }): { allowed: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_delegates(p, l, o, ol))
  },
  workspaceTeamInactive(input: { invite?: unknown; now: number }): { inactive: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_inactive(p, l, o, ol))
  },
  workspaceTeamExact(input: { input?: unknown; keys?: unknown }): { exact: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_exact(p, l, o, ol))
  },
  workspaceTeamAuthority(input: {
    user: unknown
    workspace: unknown
    who?: unknown
    saved?: unknown
  }): WorkspaceTeamAuthorityPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_authority(p, l, o, ol))
  },
  workspaceTeamView(input: {
    workspace: unknown
    directory: unknown
    role?: unknown
    now: number
  }): unknown {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_view(p, l, o, ol))
  },
  workspaceTeamCommit(input: { directory: unknown; now: number; revision: string }): { directory: unknown } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_commit(p, l, o, ol))
  },
  workspaceTeamInvite(input: {
    workspace: unknown
    who: unknown
    directory: unknown
    role?: unknown
    body: unknown
    now: number
  }): WorkspaceTeamInvitePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_invite(p, l, o, ol))
  },
  workspaceTeamCancel(input: { directory: unknown; role?: unknown; body: unknown }): WorkspaceTeamCancelPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_cancel(p, l, o, ol))
  },
  workspaceTeamUpdate(input: {
    directory: unknown
    role?: unknown
    body: unknown
    remove: boolean
  }): WorkspaceTeamUpdatePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_update(p, l, o, ol))
  },
  workspaceTeamUpdateApply(input: {
    directory: unknown
    memberIndex: number
    role: string
    incarnation: string
  }): { directory: unknown } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_update_apply(p, l, o, ol))
  },
  workspaceTeamInvitation(input: {
    who: unknown
    workspace: unknown
    directory: unknown
    body: unknown
  }): WorkspaceTeamInvitationPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_invitation(p, l, o, ol))
  },
  workspaceTeamJoin(input: {
    who: unknown
    workspace: unknown
    directory: unknown
    role?: unknown
    targetIndex: number
    preview: boolean
  }): WorkspaceTeamJoinPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_join(p, l, o, ol))
  },
  workspaceTeamJoinAccept(input: {
    who: unknown
    directory: unknown
    targetIndex: number
    incarnation: string
  }): { directory: unknown } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_join_accept(p, l, o, ol))
  },
  workspaceTeamManage(input: {
    action: string
    workspace: unknown
    directory: unknown
    role?: unknown
    member?: unknown
    body: unknown
  }): WorkspaceTeamManagePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_manage(p, l, o, ol))
  },
  workspaceTeamRoute(input: { pathname: string; name: string | null; hasTenancy: boolean }): WorkspaceTeamRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_route(p, l, o, ol))
  },
  workspaceTeamServePhase(input: { action: string }): { kind: "slack-check" | "directory" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_serve_phase(p, l, o, ol))
  },
  workspaceTeamDirectoryGate(input: { action: string; userID?: unknown }): {
    allowed: boolean
    status: number
    error: string
  } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_directory_gate(p, l, o, ol))
  },
  workspaceTeamDirectoryDispatch(input: {
    action: string
    auth: unknown
    body: unknown
  }): WorkspaceTeamDispatchJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_directory_dispatch(p, l, o, ol))
  },
  workspaceTeamIndex(input: { method: string; ids: unknown; tenant?: unknown }): WorkspaceTeamIndexPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_team_index(p, l, o, ol))
  },
}
