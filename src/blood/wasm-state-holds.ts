export const operations = { date: 1, dispatch: 2, release: 3, reconcile: 4, deny: 5, cancel: 6 } as const
type Operation = typeof operations[keyof typeof operations]
export type Fact = 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15
type Decision = 0 | 1 | 2 // refuse, write, unchanged

export interface StateHoldsWasmExports {
  state_hold_ensure(present: boolean): 1 | 2
  state_hold_step(operation: Operation, fact: 0 | Fact, answer: boolean): Decision | Fact
}
