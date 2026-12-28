export enum Wake {
  Stop, Proceed, Poll, Keep, Patch, Resume, Queued, Idle,
  Current = 10, Upgrade, QueueID, Head, HeadID, AdmissionEarly,
  Pending, Stored, CheckpointEarly, Phase,
  RetryAdmission, RetryPump, RetryRecovery, WakeRecovery, WakeAdmission, WakePump,
  Reason, Admitting, Dispatched, AdmissionID, SameAdmission, Stale,
  PatchHead, RemainingHead, OriginalID, Reservation, SameReservation, SameDate,
  Running, OriginalTime, Settling, OriginalHead,
  IdleBusy, CheckBusy, RepairBusy, RepositoryBusy,
  Onboarding, IdleJobs, IdleUpgrade, PendingRepair, RepairJobs,
  RepositoryReady, RepositoryGeneration, RepositoryRunning, PendingUpgrade,
  CheckReady, CheckPort, CheckGeneration, CheckToken, CheckRunning,
  Ready, Generation, Transport, ContainerURL, ContainerRunning, RepairRunning,
}

export interface ConversationWakesWasmExports {
  conversation_wake(step: Wake, yes: boolean): Wake
}
