export type FreshFact = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13
export type AckFact = 3 | 4 | 5 | 6 | 7 | 8 | 9
export interface StateRepositoryWasmExports {
  state_repository_fields(out: number, capacity: number): number
  state_repository_fresh(fact: FreshFact, yes: boolean, benign: boolean): 0 | 1 | Exclude<FreshFact, 2>
  state_repository_select(stage: 0 | 2 | 5, yes: boolean): 0 | 1 | 2 | 3 | 4 | 5
  state_repository_ack(importing: boolean, bound: boolean, fact: AckFact, yes: boolean): 0 | 1 | 2 | AckFact
}
