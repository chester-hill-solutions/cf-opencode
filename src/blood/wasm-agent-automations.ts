export interface AgentAutomationsWasmExports {
  agent_automations_contract(out: number, length: number): number
  agent_automations_cursor(count: number, owned: number): number
  agent_automations_size(array: number, count: number, limit: number): number
  agent_automations_registry(owned: number, terminal: number, validNext: number, last: number): number
  agent_automations_schedule(empty: number, rule: number, runs: number): number
  agent_automations_row(fulfilled: number, empty: number, provisional: number): 0 | 1 | 2 | 3
}
