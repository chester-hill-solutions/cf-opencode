/**
 * Portal to the Blood backend.
 *
 * blood/backend is compiled to a WebAssembly cdylib by scripts/build-blood.ts
 * and committed as blood/backend/aboiteau_backend.wasm. Workers and the Vite
 * worker test pool import it as a precompiled module; Bun and the browser
 * bundle receive its path and instantiate the same bytes. Every ported backend
 * module calls this synchronous, zero-import instance. The ABI is documented
 * in docs/blood-backend.md: scalars pass directly, strings and JSON cross as
 * UTF-8 bytes through one reusable input/output scratch region, and output
 * functions return the byte count written (-1 asks the caller to grow the
 * buffer, other negatives are refusals).
 *
 * The API object is assembled from focused modules to stay within the file-size
 * ratchet: base primitives, policy/text helpers, conversation/work helpers and
 * native-check grant decisions.
 */
import { accountingCutoverBackend } from "./api-accounting-cutover.js"
import { conversationRuntimeUpgradesBackend } from "./api-conversation-runtime-upgrades.js"
import { conversationRuntimeBackend } from "./api-conversation-runtime.js"
import { conversationLeaseBackend } from "./api-conversation-lease.js"
import { leaseRenewalBackend } from "./api-lease-renewal.js"
import { conversationAdmissionsBackend } from "./api-conversation-admissions.js"
import { conversationAdmissionRuntimeBackend } from "./api-conversation-admission-runtime.js"
import { baseBackend } from "./api-base.js"
import { budgetReservationsBackend } from "./api-budget-reservations.js"
import { conversationTurnObservationBackend } from "./api-conversation-turn-observation.js"
import { deliveryControlsBackend } from "./api-delivery-controls.js"
import { grantsBackend } from "./api-grants.js"
import { policyBackend } from "./api-policy.js"
import { turnsBackend } from "./api-turns.js"
import { workBackend } from "./api-work.js"
import { turnRepliesBackend } from "./api-turn-replies.js"
import { turnRetryBackend } from "./api-turn-retry.js"
import { workspaceLifecycleBackend } from "./api-workspace-lifecycle.js"
import { workspaceChecksBackend } from "./api-workspace-checks.js"
import { workspaceAccessBackend } from "./api-workspace-access.js"
import { checkpointsBackend } from "./api-checkpoints.js"
import { sourceCheckpointBackend } from "./api-source-checkpoint.js"
import { workspaceSyncBackend } from "./api-workspace-sync.js"
import { workspaceReviewBackend } from "./api-workspace-review.js"
import { workspacePublishBackend } from "./api-workspace-publish.js"
import { workspaceFileToolsBackend } from "./api-workspace-file-tools.js"
import { messagePipelineBackend } from "./api-message-pipeline.js"
import { workspaceCheckDispatcherBackend } from "./api-workspace-check-dispatcher.js"
import { workspaceCheckCollectorBackend } from "./api-workspace-check-collector.js"
import { workspaceOfflineSetupReportsBackend } from "./api-workspace-offline-setup-reports.js"
import { workspaceOfflineSetupReportStoreBackend } from "./api-workspace-offline-setup-report-store.js"
import { slackAdapterBackend } from "./api-slack-adapter.js"
import { automationsBackend } from "./api-automations.js"
import { webhookSettingsBackend } from "./api-webhook-settings.js"
import { controlPlaneBackend } from "./api-control-plane.js"
import { reconciliationBackend } from "./api-reconciliation.js"
import { imagesBackend } from "./api-images.js"
import { readinessBackend } from "./api-readiness.js"
import { workspaceSourceCheckpointBackend } from "./api-workspace-source-checkpoint.js"
import { workspaceRepositoryRouteBackend } from "./api-workspace-repository-route.js"
import { agentToolsBackend } from "./api-agent-tools.js"
import { workspacePreflightBackend } from "./api-workspace-preflight.js"
import { githubReviewJournalBackend } from "./api-github-review-journal.js"
import { githubReviewRunnerBackend } from "./api-github-review-runner.js"
import { workspaceCheckStreamBackend } from "./api-workspace-check-stream.js"
import { webhookDeliveryBackend } from "./api-webhook-delivery.js"
import { githubReviewAutomationBackend } from "./api-github-review-automation.js"
import { turnNativeCheckBackend } from "./api-turn-native-check.js"
import { startupContextBackend } from "./api-startup-context.js"
import { workspaceCheckRegistrationBackend } from "./api-workspace-check-registration.js"
import { workspaceProjectSetupRoutesBackend } from "./api-workspace-project-setup-routes.js"
import { workspaceProjectSetupReportStoreBackend } from "./api-workspace-project-setup-report-store.js"
import { workspacePreflightRouteBackend } from "./api-workspace-preflight-route.js"
import { providerRepairBackend } from "./api-provider-repair.js"
import { workspaceProjectSetupSourceBackend } from "./api-workspace-project-setup-source.js"
import { workspaceProjectSetupBackend } from "./api-workspace-project-setup.js"
import { workspaceCheckSourceBackend } from "./api-workspace-check-source.js"
import { archiveKeysBackend } from "./api-archive-keys.js"
import { repositoryImportBackend } from "./api-repository-import.js"
import { branchReceiptBackend } from "./api-branch-receipt.js"
import { providerOnboardingBackend } from "./api-provider-onboarding.js"
import { turnExecutionBackend } from "./api-turn-execution.js"
import { agentProvidersBackend } from "./api-agent-providers.js"
import { conversationTelemetryBackend } from "./api-conversation-telemetry.js"
import { memoryShadowBackend } from "./api-memory-shadow.js"
import { memoryPortBackend } from "./api-memory-port.js"
import { nativeCheckRegistrationBackend } from "./api-native-check-registration.js"
import { nativeCheckToolsBackend } from "./api-native-check-tools.js"
import { eventStreamBackend } from "./api-event-stream.js"
import { harnessFeedbackWorkBackend } from "./api-harness-feedback-work.js"
import { harnessFeedbackIntakeBackend } from "./api-harness-feedback-intake.js"
import { workspaceGitHubCIBackend } from "./api-workspace-github-ci.js"
import { conversationInternetBackend } from "./api-conversation-internet.js"
import { ticketIntakeWorkBackend } from "./api-ticket-intake-work.js"
import { conversationJobsBackend } from "./api-conversation-jobs.js"
import { runtimeGateBackend } from "./api-runtime-gate.js"
import { runtimeAccessBackend } from "./api-runtime-access.js"
import { repositoryInspectionBackend } from "./api-repository-inspection.js"
import { workspaceRevisionBackend } from "./api-workspace-revision.js"
import { sessionHostBackend } from "./api-session-host.js"
import { opencodeDeviceBackend } from "./api-opencode-device.js"
import { recycleRouteBackend } from "./api-recycle-route.js"

export { BloodRefusalError, jsonForBlood } from "./runtime.js"
export type * from "./types.js"

export const backend = { ... baseBackend, ... policyBackend, ... workBackend, ... turnsBackend, ... grantsBackend, ... workspaceLifecycleBackend, ... workspaceSyncBackend, ... turnRepliesBackend, ... turnRetryBackend, ... conversationTurnObservationBackend, ... budgetReservationsBackend, ... accountingCutoverBackend, ... conversationRuntimeUpgradesBackend, ... deliveryControlsBackend, ... conversationLeaseBackend, ... conversationAdmissionsBackend, ... conversationAdmissionRuntimeBackend, ... workspaceChecksBackend, ... workspaceAccessBackend, ... workspaceReviewBackend, ... workspacePublishBackend, ... workspaceCheckDispatcherBackend, ... workspaceCheckCollectorBackend, ... workspaceOfflineSetupReportsBackend, ... workspaceOfflineSetupReportStoreBackend, ... workspaceCheckStreamBackend, ... workspaceFileToolsBackend, ... messagePipelineBackend, ... checkpointsBackend, ... sourceCheckpointBackend, ... slackAdapterBackend, ... automationsBackend, ... webhookSettingsBackend, ... controlPlaneBackend, ... reconciliationBackend, ... imagesBackend, ... readinessBackend, ... workspaceSourceCheckpointBackend, ... workspaceRepositoryRouteBackend, ... agentToolsBackend, ... workspacePreflightBackend, ... githubReviewJournalBackend, ... githubReviewRunnerBackend, ... webhookDeliveryBackend, ... githubReviewAutomationBackend, ... turnNativeCheckBackend, ... startupContextBackend, ... workspaceCheckRegistrationBackend, ... workspaceProjectSetupRoutesBackend, ... workspaceProjectSetupReportStoreBackend, ... workspacePreflightRouteBackend, ... providerRepairBackend, ... workspaceProjectSetupSourceBackend, ... workspaceProjectSetupBackend, ... workspaceCheckSourceBackend, ... archiveKeysBackend, ... repositoryImportBackend, ... branchReceiptBackend, ... providerOnboardingBackend, ... turnExecutionBackend, ... conversationRuntimeBackend, ... agentProvidersBackend, ... conversationTelemetryBackend, ... nativeCheckRegistrationBackend, ... nativeCheckToolsBackend, ... eventStreamBackend, ... harnessFeedbackWorkBackend, ... harnessFeedbackIntakeBackend, ... workspaceGitHubCIBackend, ... conversationInternetBackend, ... ticketIntakeWorkBackend, ... conversationJobsBackend, ... memoryShadowBackend, ... runtimeGateBackend, ... runtimeAccessBackend, ... repositoryInspectionBackend, ... workspaceRevisionBackend, ... memoryPortBackend, ... sessionHostBackend, ... leaseRenewalBackend, ... opencodeDeviceBackend, ... recycleRouteBackend }
