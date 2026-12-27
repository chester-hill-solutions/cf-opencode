/** Compatibility export. Production code imports the owning api-* module
 * directly so isolated runtimes only need their own host adapters.
 * The single Wasm instance and ABI helpers live in runtime.ts.
 */
import { channelJobsBackend } from "./api-channel-jobs.js"
import { channelModelBackend } from "./api-channel-model.js"
import { accountingCutoverBackend } from "./api-accounting-cutover.js"
import { conversationRuntimeUpgradesBackend } from "./api-conversation-runtime-upgrades.js"
import { conversationRuntimeBackend } from "./api-conversation-runtime.js"
import { conversationLeaseBackend } from "./api-conversation-lease.js"
import { leaseRenewalBackend } from "./api-lease-renewal.js"
import { conversationAdmissionsBackend } from "./api-conversation-admissions.js"
import { conversationAdmissionRuntimeBackend } from "./api-conversation-admission-runtime.js"
import { browserHostBackend } from "./api-browser-host.js"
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
import { slackWorkspaceReviewBackend } from "./api-slack-workspace-review.js"
import { workspaceReviewBackend } from "./api-workspace-review.js"
import { workspacePublishBackend } from "./api-workspace-publish.js"
import { workspaceFileToolsBackend } from "./api-workspace-file-tools.js"
import { messagePipelineBackend } from "./api-message-pipeline.js"
import { workspaceCheckDispatcherBackend } from "./api-workspace-check-dispatcher.js"
import { workspaceCheckCollectorBackend } from "./api-workspace-check-collector.js"
import { workspaceProjectSetupIngressBackend } from "./api-workspace-project-setup-ingress.js"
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
import { agentAutomationsBackend } from "./api-agent-automations.js"
import { agentInternetBackend } from "./api-agent-internet-route.js"
import { agentPreferencesBackend } from "./api-agent-preferences.js"
import { vaultRecordsBackend } from "./api-vault-records.js"
import { runtimeQuiescenceBackend } from "./api-runtime-quiescence.js"
import { mcpBackend } from "./api-mcp.js"
import { agentProvidersBackend } from "./api-agent-providers.js"
import { agentProviderRouteBackend } from "./api-agent-provider-route.js"
import { agentProviderStoreBackend } from "./api-agent-provider-store.js"
import { providerKeysBackend } from "./api-provider-keys.js"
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
import { ticketIntakeBackend } from "./api-ticket-intake.js"
import { ticketIntakeWorkBackend } from "./api-ticket-intake-work.js"
import { conversationJobsBackend } from "./api-conversation-jobs.js"
import { runtimeGateBackend } from "./api-runtime-gate.js"
import { runtimeAccessBackend } from "./api-runtime-access.js"
import { repositoryInspectionBackend } from "./api-repository-inspection.js"
import { workspaceRevisionBackend } from "./api-workspace-revision.js"
import { sessionHostBackend } from "./api-session-host.js"
import { opencodeDeviceBackend } from "./api-opencode-device.js"
import { workerRoutesBackend } from "./api-worker-routes.js"
import { recycleRouteBackend } from "./api-recycle-route.js"
import { workRunTransferStoreBackend } from "./api-work-run-transfer-store.js"
import { workspaceTeamStoreBackend } from "./api-workspace-team-store.js"
import { githubReviewSourceBackend } from "./api-github-review-source.js"
import { workRunTransferRouteBackend } from "./api-work-run-transfer-route.js"
import { workspaceCredentialVaultBackend } from "./api-workspace-credential-vault.js"
import { workspaceAccessIngressBackend } from "./api-workspace-access-ingress.js"
import { githubReviewReportBackend } from "./api-github-review-report.js"
import { githubReviewWebhookBackend } from "./api-github-review-webhook.js"
import { alertAggregationBackend } from "./api-alert-aggregation.js"
import { githubWorkflowRunsBackend } from "./api-github-workflow-runs.js"
import { workspaceAccessRootBackend } from "./api-workspace-access-root.js"
import { alertSchedulingBackend } from "./api-alert-scheduling.js"
import { githubReviewPreviewBackend } from "./api-github-review-preview.js"
import { alertDeliveryBackend } from "./api-alert-delivery.js"
import { slackPolicyStoreBackend } from "./api-slack-policy-store.js"
import { slackIngressBackend } from "./api-slack-ingress.js"
import { slackAccessBackend } from "./api-slack-access.js"
import { slackDestinationBackend } from "./api-slack-destination.js"
import { slackInteractivityBackend } from "./api-slack-interactivity.js"
import { slackCommandsBackend } from "./api-slack-commands.js"
import { automationScheduleBackend } from "./api-automation-schedule.js"
import { automationTimingBackend } from "./api-automation-timing.js"
import { automationWebhookRouteBackend } from "./api-automation-webhook-route.js"
import { slackIntakeBackend } from "./api-slack-intake.js"

export { BloodRefusalError, jsonForBlood } from "./runtime.js"
export type * from "./types.js"

export const backend = {
  ...baseBackend,
  ...policyBackend,
  ...workBackend,
  ...turnsBackend,
  ...grantsBackend,
  ...workspaceLifecycleBackend,
  ...workspaceSyncBackend,
  ...turnRepliesBackend,
  ...turnRetryBackend,
  ...conversationTurnObservationBackend,
  ...budgetReservationsBackend,
  ...accountingCutoverBackend,
  ...conversationRuntimeUpgradesBackend,
  ...deliveryControlsBackend,
  ...conversationLeaseBackend,
  ...conversationAdmissionsBackend,
  ...conversationAdmissionRuntimeBackend,
  ...workspaceChecksBackend,
  ...workspaceAccessBackend,
  ...workspaceReviewBackend,
  ...workspacePublishBackend,
  ...workspaceCheckDispatcherBackend,
  ...workspaceCheckCollectorBackend,
  ...workspaceOfflineSetupReportsBackend,
  ...workspaceOfflineSetupReportStoreBackend,
  ...workspaceCheckStreamBackend,
  ...workspaceFileToolsBackend,
  ...messagePipelineBackend,
  ...checkpointsBackend,
  ...sourceCheckpointBackend,
  ...slackAdapterBackend,
  ...automationsBackend,
  ...webhookSettingsBackend,
  ...controlPlaneBackend,
  ...reconciliationBackend,
  ...imagesBackend,
  ...readinessBackend,
  ...workspaceSourceCheckpointBackend,
  ...workspaceRepositoryRouteBackend,
  ...agentToolsBackend,
  ...workspacePreflightBackend,
  ...githubReviewJournalBackend,
  ...githubReviewRunnerBackend,
  ...webhookDeliveryBackend,
  ...githubReviewAutomationBackend,
  ...turnNativeCheckBackend,
  ...startupContextBackend,
  ...workspaceCheckRegistrationBackend,
  ...workspaceProjectSetupRoutesBackend,
  ...workspaceProjectSetupReportStoreBackend,
  ...workspacePreflightRouteBackend,
  ...providerRepairBackend,
  ...workspaceProjectSetupSourceBackend,
  ...workspaceProjectSetupBackend,
  ...workspaceCheckSourceBackend,
  ...archiveKeysBackend,
  ...repositoryImportBackend,
  ...branchReceiptBackend,
  ...providerOnboardingBackend,
  ...turnExecutionBackend,
  ...conversationRuntimeBackend,
  ...agentProvidersBackend,
  ...conversationTelemetryBackend,
  ...nativeCheckRegistrationBackend,
  ...nativeCheckToolsBackend,
  ...eventStreamBackend,
  ...harnessFeedbackWorkBackend,
  ...harnessFeedbackIntakeBackend,
  ...workspaceGitHubCIBackend,
  ...conversationInternetBackend,
  ...ticketIntakeWorkBackend,
  ...conversationJobsBackend,
  ...memoryShadowBackend,
  ...runtimeGateBackend,
  ...runtimeAccessBackend,
  ...repositoryInspectionBackend,
  ...workspaceRevisionBackend,
  ...memoryPortBackend,
  ...sessionHostBackend,
  ...leaseRenewalBackend,
  ...opencodeDeviceBackend,
  ...recycleRouteBackend,
  ...workRunTransferStoreBackend,
  ...workspaceTeamStoreBackend,
  ...githubReviewSourceBackend,
  ...workRunTransferRouteBackend,
  ...workspaceAccessIngressBackend,
  ...githubReviewReportBackend,
  ...githubReviewWebhookBackend,
  ...alertAggregationBackend,
  ...githubWorkflowRunsBackend,
  ...workspaceAccessRootBackend,
  ...alertSchedulingBackend,
  ...githubReviewPreviewBackend,
  ...alertDeliveryBackend,
  ...slackIngressBackend,
  ...slackCommandsBackend,
  ...automationTimingBackend,
  ...automationWebhookRouteBackend,
  ...slackIntakeBackend,
  ...ticketIntakeBackend,
  ...slackWorkspaceReviewBackend,
  ...slackInteractivityBackend,
  ...slackAccessBackend,
  ...slackDestinationBackend,
  ...slackPolicyStoreBackend,
  ...automationScheduleBackend,
  ...agentAutomationsBackend,
  ...workspaceProjectSetupIngressBackend,
  ...agentInternetBackend,
  ...agentPreferencesBackend,
  ...agentProviderRouteBackend,
  ...agentProviderStoreBackend,
  ...vaultRecordsBackend,
  ...workerRoutesBackend,
  ...workspaceCredentialVaultBackend,
  ...channelModelBackend,
  ...providerKeysBackend,
  ...browserHostBackend,
  ...channelJobsBackend,
  ...mcpBackend,
  ...runtimeQuiescenceBackend,
}
