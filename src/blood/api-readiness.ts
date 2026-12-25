import { callJson, wasm } from "./runtime.js"
import { callDecodedJson, callFlag } from "./stored-json.js"

export interface ReadinessConstantsJson {
  opencodePort: number
  controlPort: number
  onboardingKey: string
  containerStartTimeoutMs: number
  workspaceRestoreTimeoutMs: number
  stateRestoreTimeoutMs: number
  seedTimeoutMs: number
  sourceRestoreTimeoutMs: number
  statusTimeoutMs: number
  configureTimeoutMs: number
  runtimeUpgradePendingKey: string
  runtimeUpgradeCompletionKey: string
}

export interface ReadinessOkErrorJson {
  ok: boolean
  error: string
}

export interface ReadinessFailureDetailJson {
  base?: unknown
  head?: unknown
  code?: unknown
}

export interface ReadinessSourceFailurePlanJson {
  reason: "unavailable" | "conflict" | "head_mismatch"
  detail: ReadinessFailureDetailJson
  log: Record<string, unknown>
  cancelBody: boolean
}

export type ReadinessSourceReconcilePlanJson =
  | { block: true; reason: "head_mismatch"; detail: ReadinessFailureDetailJson; log: Record<string, unknown>; clearPatch: Record<string, unknown> }
  | { block: false; reason: ""; detail: ReadinessFailureDetailJson; log: Record<string, unknown>; clearPatch: Record<string, unknown> }

export interface ReadinessRestoreFailurePlanJson {
  message: string
  log: Record<string, unknown>
}

export interface ReadinessProviderSettingsPlanJson<TSettings = Record<string, unknown>> {
  settings: TSettings
  providerSyncAt: number | undefined
  skipCredentials: boolean
  needsIsolatedContainer: boolean
}

export interface ReadinessIsolatedResultJson<TSettings = Record<string, unknown>> {
  error: string
  skipCredentials: boolean
  settings: TSettings
  providerSyncAt: number | undefined
  brokerToken: string | undefined
}

export interface ReadinessConfigurationGateJson {
  action: "ok" | "conflict" | "error" | "checkBroker"
  error: string
  cancelBody: boolean
}

export interface ReadinessChangesPlanJson {
  ok: boolean
  error: string
  busy: boolean
  versionChanged: boolean
  observeUnchanged: boolean
}

export interface ReadinessIdentityGateJson {
  ok: boolean
  error: string
  key: string
}

export interface ReadinessSettingsRestartPlanJson {
  action: "returnApiPort" | "restart" | "defer" | "none"
  defer: boolean
}

export interface ReadinessStartFailurePlanJson {
  action: "ok" | "conflict" | "error"
}

export interface ReadinessStartProofPlanJson {
  action: "ok" | "conflict" | "error"
  error: string
  missingEventPersistence: boolean
  log: Record<string, unknown> | null
  generation: string
  eventPersistence: boolean
  runtimeChanged: boolean
}

export interface ReadinessTransactionPlanJson {
  ok: boolean
  error: string
  pendingKey?: string
  completionKey?: string
}

export interface ReadinessSeedFailurePlanJson {
  log: { status: number } | null
}

export interface ReadinessProviderSetupCreatePlanJson<TCreate = Record<string, unknown>> {
  ok: boolean
  error: string
  creates: TCreate[]
}

export const readinessBackend = {
  readinessConstants(): ReadinessConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.readiness_constants(p, l, o, ol))
  },
  readinessWorkspaceRestoreQuery(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.readiness_workspace_restore_query(p, l, o, ol))
  },
  readinessSourceRestoreTransportCode(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.readiness_source_restore_transport_code(p, l, o, ol))
  },
  readinessSourceRestoreFailureDetail(input: unknown): ReadinessFailureDetailJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_source_restore_failure_detail(p, l, o, ol))
  },
  readinessSourceCheckpointFailureCode(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.readiness_source_checkpoint_failure_code(p, l, o, ol))
  },
  readinessSourceFailurePlan(input: unknown): ReadinessSourceFailurePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_source_failure_plan(p, l, o, ol))
  },
  readinessSourceReconcileResultPlan(input: unknown): ReadinessSourceReconcilePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.readiness_source_reconcile_result_plan(p, l, o, ol))
  },
  readinessRestoreFailurePlan(input: unknown): ReadinessRestoreFailurePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_restore_failure_plan(p, l, o, ol))
  },
  readinessRestoreSuccessLog(input: unknown): Record<string, unknown> {
    return callJson(input, (p, l, o, ol) => wasm.readiness_restore_success_log(p, l, o, ol))
  },
  readinessAccountRenewPlan(input: unknown): { refresh: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_account_renew_plan(p, l, o, ol))
  },
  readinessAccountRefreshGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_account_refresh_gate(p, l, o, ol))
  },
  readinessAccountRefreshResult(input: unknown): { clearProviderSync: boolean; reloadSettings: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_account_refresh_result(p, l, o, ol))
  },
  readinessProviderSettingsPlan<TSettings = Record<string, unknown>>(input: unknown): ReadinessProviderSettingsPlanJson<TSettings> {
    return callDecodedJson(input, (p, l, o, ol) => wasm.readiness_provider_settings_plan(p, l, o, ol))
  },
  readinessProviderContainerGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_container_gate(p, l, o, ol))
  },
  readinessIsolatedSettingsGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_isolated_settings_gate(p, l, o, ol))
  },
  readinessIsolatedSettingsResult<TSettings = Record<string, unknown>>(input: unknown): ReadinessIsolatedResultJson<TSettings> {
    return callDecodedJson(input, (p, l, o, ol) => wasm.readiness_isolated_settings_result(p, l, o, ol))
  },
  readinessConfigurationGate(input: unknown): ReadinessConfigurationGateJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_configuration_gate(p, l, o, ol))
  },
  readinessConfigurationBrokerGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_configuration_broker_gate(p, l, o, ol))
  },
  readinessIsolationGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_isolation_gate(p, l, o, ol))
  },
  readinessProviderSyncPlan(input: unknown): { mode: "agent" | "onboarding" } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_sync_plan(p, l, o, ol))
  },
  readinessProviderSyncSettingsGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_sync_settings_gate(p, l, o, ol))
  },
  readinessProviderSyncRevisionGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_sync_revision_gate(p, l, o, ol))
  },
  readinessProviderSyncFailure(): string {
    return callJson({}, (p, l, o, ol) => wasm.readiness_provider_sync_failure(p, l, o, ol))
  },
  readinessProviderSetupFailure(): string {
    return callJson({}, (p, l, o, ol) => wasm.readiness_provider_setup_failure(p, l, o, ol))
  },
  readinessProviderSetupSourceGate(input: unknown): ReadinessOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_setup_source_gate(p, l, o, ol))
  },
  readinessProviderSetupCreatePlan<TCreate = Record<string, unknown>>(input: unknown): ReadinessProviderSetupCreatePlanJson<TCreate> {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_setup_create_plan(p, l, o, ol))
  },
  readinessPrepareContainerGate(input: unknown): ReadinessOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_prepare_container_gate(p, l, o, ol))
  },
  readinessPrepareImageGate(input: unknown): ReadinessOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_prepare_image_gate(p, l, o, ol))
  },
  readinessBusy(input: unknown): boolean {
    return callFlag(input, wasm.readiness_busy)
  },
  readinessChangesPlan(input: unknown): ReadinessChangesPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_changes_plan(p, l, o, ol))
  },
  readinessIdentityGate(input: unknown): ReadinessIdentityGateJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_identity_gate(p, l, o, ol))
  },
  readinessContainerBoundGate(input: unknown): ReadinessOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_container_bound_gate(p, l, o, ol))
  },
  readinessSettingsRestartPlan(input: unknown): ReadinessSettingsRestartPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_settings_restart_plan(p, l, o, ol))
  },
  readinessSettingsRestartError(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.readiness_settings_restart_error(p, l, o, ol))
  },
  readinessFastPathGate(input: unknown): boolean {
    return callFlag(input, wasm.readiness_fast_path_gate)
  },
  readinessRunningInternetGate(input: unknown): { error: string } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_running_internet_gate(p, l, o, ol))
  },
  readinessConfigurePlan(input: unknown): { configure: boolean; bindingOnly: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_configure_plan(p, l, o, ol))
  },
  readinessConfigureBody<TBody = Record<string, unknown>>(input: unknown): TBody {
    return callDecodedJson(input, (p, l, o, ol) => wasm.readiness_configure_body(p, l, o, ol))
  },
  readinessStartFailurePlan(input: unknown): ReadinessStartFailurePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_start_failure_plan(p, l, o, ol))
  },
  readinessContainerStartError(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.readiness_container_start_error(p, l, o, ol))
  },
  readinessStartProofPlan(input: unknown): ReadinessStartProofPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.readiness_start_proof_plan(p, l, o, ol))
  },
  readinessUpgradeImageGate(input: unknown): ReadinessOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_upgrade_image_gate(p, l, o, ol))
  },
  readinessUpgradeQuiescenceGate(input: unknown): ReadinessOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_upgrade_quiescence_gate(p, l, o, ol))
  },
  readinessUpgradeTransactionPlan(input: unknown): ReadinessTransactionPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_upgrade_transaction_plan(p, l, o, ol))
  },
  readinessProviderSyncSetup(input: unknown): { eligible: boolean; clearStored: boolean; needed: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_sync_setup(p, l, o, ol))
  },
  readinessProviderSyncAfterStart(input: unknown): { clearStored: boolean; syncNow: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_provider_sync_after_start(p, l, o, ol))
  },
  readinessRestoreFetchPlan(input: unknown): { fetch: boolean; source: "upgrade" | "latest" | "" } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_restore_fetch_plan(p, l, o, ol))
  },
  readinessRestoreBranchPlan(input: unknown): { restore: boolean; seed: boolean; clearFingerprints: Record<string, unknown> } {
    return callDecodedJson(input, (p, l, o, ol) => wasm.readiness_restore_branch_plan(p, l, o, ol))
  },
  readinessSeedBodyPlan(input: unknown): { process: boolean; decrypt: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_seed_body_plan(p, l, o, ol))
  },
  readinessSeedFailurePlan(input: unknown): ReadinessSeedFailurePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.readiness_seed_failure_plan(p, l, o, ol))
  },
  readinessSettingsVersionPatch(input: unknown): { patch: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.readiness_settings_version_patch(p, l, o, ol))
  },
  readinessContainerReadyLog(input: unknown): Record<string, unknown> {
    return callJson(input, (p, l, o, ol) => wasm.readiness_container_ready_log(p, l, o, ol))
  },
}
