export enum ProvisionStep {
  Skip, Database, User, InsertTenant, LookupOwner, LookupAgent, InsertAgent, ReadBack, Done, NoTenant, NoAgent,
}
export enum TenantName { Use = 1, Local, Fallback }
export enum AgentKey { Invalid, Legacy, Suffixed }

export interface TenantProvisioningWasmExports {
  provision_layout(out: number, length: number): number
  provision_name(present: number, local: number): TenantName
  provision_id(valid: number, legacy: number, fits: number): AgentKey
  provision_next(step: ProvisionStep, found: number): ProvisionStep
  provision_created(changes: number): number
}
