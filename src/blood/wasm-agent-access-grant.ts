export enum GrantStep {
  Ready = 0, Verify, Invalidate, Read, Parse, Forward, Browser, Put, Delete, Unsupported, Revoke, Receipt, Grant,
  Unavailable = -1, Method = -2, Request = -3, Stale = -4, Exists = -5, Invalid = -6, Revision = -7, Mismatch = -8,
}

export type Mutation = GrantStep.Put | GrantStep.Delete | GrantStep.Unsupported

export interface AccessGrantWasmExports {
  access_freshness(active: number, checked: number, found: number, pinned: number):
    GrantStep.Ready | GrantStep.Verify | GrantStep.Invalidate
  access_admin(p: number, l: number, available: number):
    GrantStep.Read | GrantStep.Parse | GrantStep.Unavailable | GrantStep.Method
  access_forward(object: number, array: number): GrantStep.Forward | GrantStep.Request
  access_store(p: number, l: number): GrantStep.Read | GrantStep.Browser | Mutation
  access_browser(active: number, user: number, tenant: number, agent: number): number
  access_mutation(method: Mutation, fresh: number, active: number, keys: number):
    GrantStep.Verify | GrantStep.Revoke | GrantStep.Receipt | GrantStep.Stale | GrantStep.Exists | GrantStep.Invalid | GrantStep.Revision
  access_candidate(p: number, l: number, email: number, hash: number): number
  access_mapped(count: number): number
  access_verified(found: number, email: number, mappings: number): GrantStep.Grant | GrantStep.Mismatch
  access_layout(out: number, length: number): number
  access_failure(code: GrantStep, out: number, length: number): number
}
