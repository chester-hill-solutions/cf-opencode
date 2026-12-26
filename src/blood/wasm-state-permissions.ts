export type PermissionFact = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13

export interface StatePermissionsWasmExports {
  state_permission_step(fact: PermissionFact, answer: boolean): 0 | 1 | PermissionFact
}
