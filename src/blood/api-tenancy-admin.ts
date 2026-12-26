import { callOut, wasm, writePair } from "./runtime.js"

interface Steps {
  scope: "" | "tenants" | "agents"
  tenants: "collection" | "grant" | "decode"
  tenant: "invalidTenant" | "workspace" | "agent" | "secret" | "owner" | "missing"
  owner: "reset" | "missing"
  agent: "invalidAgent" | "internet" | "budget" | "missing"
  agents: "collection" | "decode"
  channel: "channels" | "missing"
  collection: "list" | "create" | "GET, POST"
  channels: "list" | "bind" | "unbind" | "GET, PUT, DELETE"
  budget: "read" | "update" | "GET, PUT"
  secret: "write" | "POST"
  reset: "write" | "POST"
  filter: "" | "invalidFilter"
  id: "" | "invalidID"
  default: "" | "tooLong"
  team: "" | "teamRequired"
  binding: "" | "channelRequired"
  tenantID: "" | "tenantRequired"
  name: "" | "nameRequired"
  optional: "" | "optionalFields"
  credential: "" | "forbidden" | "secretLength"
  limit: "" | "limitRequired"
  ceiling: "" | "operatorDailyBudgetUSD"
}

export function adminStep<K extends keyof Steps>(stage: K, text = "", n = 0, flag = false): Steps[K] {
  const pair = writePair(stage, text)
  return callOut((out, size) => wasm.tenancy_admin_step(
    pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, n, Number(flag), out, size,
  )) as Steps[K]
}

export type AdminError = "database" | "failed" | "missing" | "invalidTenant" | "invalidAgent" | "invalidFilter"
  | "settings" | "budgetUnavailable" | "invalidBudget" | "limitRequired" | "forbidden" | "secretLength"
  | "defaultAgent" | "storage" | "writeFailed" | "owner" | "auth" | "invalidID" | "tooLong" | "teamRequired"
  | "nameRequired" | "tenantConflict" | "tenantRequired" | "optionalFields" | "noTenant" | "agentConflict"
  | "channelRequired" | "noTeam" | "channelConflict"

type Projection<Row> = [column: keyof Row, field: string, omitFalsy?: boolean][]

interface Layout {
  tenant: Projection<TenantRow>
  agent: Projection<AgentRow>
  channel: Projection<ChannelRow>
  replay: [keyof AgentRow, keyof AgentInput][]
  errors: Record<AdminError, [number, string]>
}

let cached: Layout | undefined
export function adminLayout(): Layout {
  return cached ??= JSON.parse(callOut(wasm.tenancy_admin_layout))
}

export interface TenantRow {
  id: string
  slack_team_id: string | null
  name: string
  created_at: number
}

export interface AgentRow {
  id: string
  tenant_id: string
  name: string
  workspace_repo: string | null
  workspace_branch: string | null
  model: string | null
  created_at: number
}

export interface ChannelRow {
  slack_team_id: string
  channel_id: string
  agent_id: string
  created_at: number
}

export interface AgentInput {
  id: string
  tenantID: string
  name: string
  workspaceRepo?: string
  workspaceBranch?: string
  model?: string
}
