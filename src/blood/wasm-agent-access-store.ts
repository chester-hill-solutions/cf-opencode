import type { GrantStep } from "./wasm-agent-access-grant.js"

export enum ChoiceStep {
  Team = 1, Grant, Session, Read, Parse, Binding, Write,
  Forbidden = -1, Corrupt = -2, Method = -3, Invalid = -4, Stale = -5, Denied = -6,
}

export type ChoiceFailure = ChoiceStep.Forbidden | ChoiceStep.Corrupt | ChoiceStep.Method |
  ChoiceStep.Invalid | ChoiceStep.Stale | ChoiceStep.Denied

export interface AccessStoreWasmExports {
  choice_route(p: number, l: number, size: number, alphabet: number):
    ChoiceStep.Team | ChoiceStep.Grant | ChoiceStep.Session | ChoiceStep.Forbidden
  choice_authorize(route: ChoiceStep.Session | ChoiceStep.Grant, owner: number, db: number):
    ChoiceStep.Session | ChoiceStep.Grant | ChoiceStep.Forbidden
  choice_valid(user: number, scope: number, revision: number): number
  choice_current(method: GrantStep, missing: number, valid: number):
    ChoiceStep.Read | ChoiceStep.Parse | ChoiceStep.Corrupt | ChoiceStep.Method
  choice_compare(valid: number, fresh: number): ChoiceStep.Binding | ChoiceStep.Invalid | ChoiceStep.Stale
  choice_bound(found: number, revoked: number, session: number, user: number, owner: number):
    ChoiceStep.Write | ChoiceStep.Denied
  choice_failure(code: ChoiceFailure, out: number, length: number): number
}
