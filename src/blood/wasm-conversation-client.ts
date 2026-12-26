export enum ClientStep {
  Refuse, Count, Invalidate, Stop, Release, Maintenance, Prepare, Repair, Arm, Verify,
  Accounting, Closing, Conflict, Provider, Workspace, Recover, Client, Transport, Error, Timeout,
  Borrowed, Port, Generation, Recycle, Stopped,
  Identity = 30, PendingMaintenance, Active, PendingRepair, PreparedActive,
  Container = 40, Unbound, Evented, Bind,
  Idle = 50, Queue, Reservation, Settlement, Blocked, Activity, Upgrade, RepairPending, Lifecycle, Clear,
}

export interface ConversationClientWasmExports {
  conversation_client(step: ClientStep, yes: boolean): ClientStep
  conversation_client_recycle(failures: number): number
}
