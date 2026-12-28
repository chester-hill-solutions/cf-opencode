export enum NameStep {
  Personal = 1,
  Default = 2,
  View = 3,
  ReadOnly = 4,
  Settings = 5,
  Submit = 6,
  Rename = 7,
  Unknown = 8,
  Denied = -1,
  ObjectRequired = -2,
  Unsupported = -3,
  Shape = -4,
  Invalid = -5,
  Conflict = -6,
  Unavailable = -7,
}

export type NameScope = NameStep.Personal | NameStep.Default
export type NameBody = NameStep.Submit | NameStep.Rename | NameStep.Unknown

export interface AgentNameRouteWasmExports {
  agent_name_scope(active: number, user: number, session: number, personal: number, fallback: number): NameScope | NameStep.Denied
  agent_name_action(p: number, l: number, scope: NameScope, owned: number, unowned: number):
    NameStep.Denied | NameStep.View | NameStep.ReadOnly | NameStep.Settings | NameBody
  agent_name_body(action: NameBody, object: number, keys: number, name: number, expected: number):
    NameStep.Submit | NameStep.Rename | NameStep.ObjectRequired | NameStep.Unsupported | NameStep.Shape
  agent_name_written(changes: number): NameStep.View | NameStep.Conflict
  agent_name_error(code: NameStep, out: number, length: number): number
}
