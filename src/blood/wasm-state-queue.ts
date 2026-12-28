export const turnOperations = { request: 1, observe: 2, settle: 3 } as const
export type TurnFact = 2 | 3 | 4 | 5 | 6 | 7
export interface StateQueueWasmExports {
  state_queue_insert(replace: boolean, blocked: boolean): 0 | 1 | 2 | 3
  state_tool_step(stage: number, yes: boolean): 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8
  state_tool_time(stage: number, time: number, boundary: number): boolean
  state_queue_cancel(stage: 0 | 3 | 4 | 5 | 6, yes: boolean): 0 | 1 | 2 | 3 | 4 | 5 | 6
  state_queue_turn(op: 1 | 2 | 3, fact: TurnFact, yes: boolean): 0 | 1 | TurnFact
  state_queue_settle(stage: 0, verified: boolean): 3 | 4
  state_queue_settle(stage: 3, observed: boolean): 2 | 4
  state_queue_settle(stage: 4, failed: boolean): 0 | 1
  state_queue_head(stage: 2 | 3 | 4 | 5 | 6 | 7, yes: boolean): 0 | 1 | 4 | 6
  state_queue_failure(hasTail: boolean): 0 | 1
}
