import type { AgentAccess } from "../agent-access"
import type { AgentChoice } from "../agent-access-store"
import type { readAgentGrant } from "../agent-access-grant"
import type { AuthActor, AuthBinding } from "../auth-session"
import { validAgentRef, type AgentRef } from "../tenancy"
import { DEFAULT_AGENT } from "../vault"
import type { teamOptions } from "../workspace-team-route"
import { accessGrant, project } from "./api-agent-access-grant.js"
import { bool, callOut, wasm, writeBytes } from "./runtime.js"
import { Purpose, Reads, Source, type SwitchFailure } from "./wasm-agent-access.js"

export { Purpose, Reads, type SwitchFailure }
type Option = AgentAccess["agents"][number]
type Teams = Awaited<ReturnType<typeof teamOptions>>
type Grant = Awaited<ReturnType<typeof readAgentGrant>>
type Resolution = AgentAccess & { role?: Option["role"]; grantRevision?: string }
interface Layout {
  empty: AgentAccess
  ref: (keyof AgentRef)[]
  owner: Pick<Option, "role" | "personal">
  legacy: Pick<Option, "role" | "personal" | "slack">
  home: (keyof Option)[]
  shared: Exclude<keyof Option, "workspaceName">[]
  session: (keyof AgentAccess)[]
  member: ("active" | "agentScope" | "role")[]
  active: ("active" | "agentScope")[]
  write: (keyof AgentChoice)[]
}

let cached: Layout | undefined
function layout(): Layout {
  return cached ??= JSON.parse(callOut(wasm.agent_layout))
}

function matches(a: AgentRef, b?: AgentRef) {
  return !!b && a.tenantID === b.tenantID && a.agentID === b.agentID
}

interface Inputs { options: Teams; grant: Grant; personal: Option; choice: AgentChoice; target?: AgentRef }

function plan({ options, grant, personal, choice: { grantRevision: revision }, target }: Inputs):
  { keep: number[]; active: number; next: number; legacy: boolean } {
  const rows = new Uint8Array(options.length * 4)
  options.forEach((item, i) => {
    rows.set([+matches(item, personal), +matches(item, DEFAULT_AGENT), +(item.selector === revision), +matches(item, target)], i * 4)
  })
  const { pointer, length } = writeBytes(rows)
  return JSON.parse(callOut((out, n) => wasm.agent_options(pointer, length, +!!grant, +(revision === null),
    +(revision === grant?.revision), +(revision === undefined), out, n)))
}

function teamOption(row: Teams[number] | undefined) {
  if (!row) throw new Error("Invalid agent option index")
  const { selector: _selector, ...option } = row
  return option
}

function activeRef(ref: AgentRef | undefined, source: number) {
  if (ref) return project(ref, layout().ref)
  return source === Source.Legacy ? DEFAULT_AGENT : null
}

export const agentAccess = {
  binding(actor: AuthActor) {
    if (actor.kind !== "session") return undefined
    const home = actor.binding
    if (home && wasm.agent_bound(1, +!!home.revokedAt, +(home.sessionID === actor.sessionID),
      +(home.userID === actor.userID), +validAgentRef(project(home, layout().ref)))) return home
    return undefined
  },
  selection(choice: AgentChoice, home: AuthBinding) {
    return bool(wasm.agent_selection(+!!choice.agentScope, +!!choice.userID, +(choice.userID === home.userID)))
  },
  reads(purpose: Purpose, personal: boolean, choice: AgentChoice) {
    const team = personal && purpose === Purpose.Active && !!choice.grantRevision && choice.grantRevision.startsWith("team:")
    return wasm.agent_reads(purpose, +personal, +!!choice.grantRevision, +team)
  },
  empty(scope?: string): Resolution {
    const { empty } = layout()
    return scope === undefined ? empty : { ...empty, agentScope: scope }
  },
  personal(home: AuthBinding, row: { name: string; workspaceName: string; slack_team_id: string | null }) {
    return project({ ...project(home, layout().ref), ...layout().owner, workspaceName: row.workspaceName,
      name: row.name, slack: !!row.slack_team_id }, layout().home)
  },
  resolve(input: Inputs): Resolution {
    const { grant, options, choice, personal } = input
    const { keep, legacy, active, next } = plan(input)
    const agents: Option[] = [personal]
    for (const i of keep) agents.push(teamOption(options[i]))
    if (legacy && grant) agents.push(project({ ...DEFAULT_AGENT, ...layout().legacy, name: grant.name }, layout().shared))
    const member = options[active]
    const ref = active === Source.Home ? personal : member
    return {
      active: activeRef(ref, active),
      agents, agentScope: choice.agentScope, role: member?.role,
      grantRevision: next === Source.Legacy && grant ? grant.revision : options[next]?.selector,
    }
  },
  session(value: Resolution) {
    return project(value, layout().session)
  },
  active(value: Resolution): Pick<Resolution, "active" | "agentScope" | "role"> {
    return project(value, value.role ? layout().member : layout().active)
  },
  start(bound: boolean, method: string) {
    return wasm.agent_switch(+bound, accessGrant.store(method))
  },
  destination(body: unknown, home: AgentRef) {
    const data = body && typeof body === "object" ? body : {}
    const tenantID = "tenantID" in data ? data.tenantID : undefined
    const agentID = "agentID" in data ? data.agentID : undefined
    const same = tenantID === home.tenantID && agentID === home.agentID
    const purpose = wasm.agent_destination(Object.keys(data).length, +(typeof tenantID === "string"), +(typeof agentID === "string"), +same)
    if (purpose !== -2 && typeof tenantID === "string" && typeof agentID === "string") return { purpose, target: { tenantID, agentID } }
    return undefined
  },
  commit(headers: { session: boolean; scope: boolean }, value: Resolution, target: AgentRef, userID: string) {
    const allowed = value.agents.find(agent => matches(agent, target))
    const step = wasm.agent_commit(+headers.session, +headers.scope, +!!allowed, +!!allowed?.personal)
    if (step === -5 || step === -3) return step
    return project({ userID, agentScope: value.agentScope, grantRevision: step === Purpose.Home ? null : value.grantRevision }, layout().write)
  },
  failure(code: SwitchFailure): { status: number; body: { code?: string; error: string } } {
    return JSON.parse(callOut((out, n) => wasm.agent_failure(code, out, n)))
  },
}
