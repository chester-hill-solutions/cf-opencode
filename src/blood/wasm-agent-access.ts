import type { GrantStep } from "./wasm-agent-access-grant.js"

export enum Purpose { Session = 1, Active, Home, Shared }
export enum Reads { None, Optional, Required, Selected, SelectedGrant }
export enum Source { None = -1, Home = -2, Legacy = -3 }
export type SwitchFailure = -1 | -2 | -3 | -5

export interface AgentAccessWasmExports {
  agent_bound(found: number, revoked: number, session: number, user: number, valid: number): number
  agent_selection(scope: number, user: number, same: number): number
  agent_reads(purpose: Purpose, personal: number, revision: number, team: number): Reads
  agent_options(p: number, l: number, grant: number, personal: number, fresh: number, missing: number,
    out: number, length: number): number
  agent_layout(out: number, length: number): number
  agent_switch(bound: number, method: GrantStep): 1 | -1
  agent_destination(keys: number, tenant: number, agent: number, home: number): Purpose.Home | Purpose.Shared | -2
  agent_commit(session: number, scope: number, allowed: number, personal: number): Purpose.Home | Purpose.Shared | -3 | -5
  agent_failure(code: SwitchFailure, out: number, length: number): number
}
