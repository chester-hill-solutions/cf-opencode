import type { ConversationClientWasmExports } from "./wasm-conversation-client.js"
import type { SettingsValidationWasmExports } from "./wasm-settings-validation.js"
import type { StateQueueWasmExports } from "./wasm-state-queue.js"
import type { ConversationWakesWasmExports } from "./wasm-conversation-wakes.js"
import type { SettingsRoutingWasmExports } from "./wasm-settings-routing.js"
import type { WorkerOnboardingWasmExports } from "./wasm-worker-onboarding.js"
import type { ProviderEgressWasmExports } from "./api-provider-egress.js"
import type { CredentialBrokerWasmExports } from "./api-credential-broker.js"
import type { ChannelRoutesWasmExports } from "./api-channel-routes.js"
import type { ConversationRouteWasmExports } from "./api-conversation-route.js"
import type { StatePermissionsWasmExports } from "./wasm-state-permissions.js"
import type { StateRepositoryWasmExports } from "./wasm-state-repository.js"
import type { StateHoldsWasmExports } from "./wasm-state-holds.js"
import type { StateEventsWasmExports } from "./state-events.js"
import type { RepositoryBrokerCallsWasmExports } from "./api-repository-broker-calls.js"
import type { BranchMcpWasmExports } from "./api-branch-mcp.js"
import type { ProviderAgentWasmExports } from "./api-provider-agent.js"
import type { ProviderBrokerWasmExports } from "./api-provider-broker.js"
import type { BrowserTunnelWasmExports } from "./api-browser-tunnel.js"
import type { BrowserAttachmentWasmExports } from "./api-browser-attachment.js"
import type { ChannelJobsWasmExports } from "./api-channel-jobs.js"
import type { ChannelModelWasmExports } from "./api-channel-model.js"
import type { VaultAccessWasmExports } from "./wasm-vault-access.js"
import type { AuthFactoryWasmExports } from "./wasm-auth-factory.js"
import type { SlackSignInWasmExports } from "./wasm-auth-slack.js"
import type { AuthSessionWasmExports } from "./wasm-auth-session.js"
import type { BrowserWorkScopeWasmExports } from "./wasm-browser-work-scope.js"
import type { BrowserAgentAccessWasmExports } from "./wasm-browser-agent-access.js"
import type { FeedbackGithubWasmExports } from "./wasm-feedback-github.js"
import type { HarnessFeedbackRoutesWasmExports } from "./wasm-harness-feedback-routes.js"
import type { FeedbackConfigWasmExports } from "./wasm-feedback-config.js"
import type { ObjectiveIntegrationWasmExports } from "./api-objective-integration.js"
import type { TenantProvisioningWasmExports } from "./wasm-tenant-provisioning.js"
import type { AuthEmailWasmExports } from "./wasm-auth-email.js"
import type { AccountingCutoverWasmExports } from "./wasm-accounting-cutover.js"
import type { BudgetReservationWasmExports } from "./wasm-budget-reservations.js"
import type { ConversationTurnObservationWasmExports } from "./wasm-conversation-turn-observation.js"
import type { ConversationRuntimeUpgradesWasmExports } from "./wasm-conversation-runtime-upgrades.js"
import type { DeliveryControlsWasmExports } from "./wasm-delivery-controls.js"
import type { ConversationLeaseWasmExports } from "./wasm-conversation-lease.js"
import type { ConversationAdmissionsWasmExports } from "./wasm-conversation-admissions.js"
import type { SlackWorkspaceReviewWasmExports } from "./wasm-slack-workspace-review.js"
import type { WorkspaceReviewWasmExports } from "./wasm-workspace-review.js"
import type { WorkspaceChecksWasmExports } from "./wasm-workspace-checks.js"
import type { WorkspaceAccessWasmExports } from "./wasm-workspace-access.js"
import type { WorkspacePublishWasmExports } from "./wasm-workspace-publish.js"
import type { WorkspaceCheckDispatcherWasmExports } from "./wasm-workspace-check-dispatcher.js"
import type { WorkspaceCheckCollectorWasmExports } from "./wasm-workspace-check-collector.js"
import type { WorkspaceProjectSetupIngressWasmExports } from "./wasm-workspace-project-setup-ingress.js"
import type { WorkspaceOfflineSetupReportsWasmExports } from "./wasm-workspace-offline-setup-reports.js"
import type { WorkspaceOfflineSetupReportStoreWasmExports } from "./wasm-workspace-offline-setup-report-store.js"
import type { WorkspaceFileToolsWasmExports } from "./wasm-workspace-file-tools.js"
import type { MessagePipelineWasmExports } from "./wasm-message-pipeline.js"
import type { CheckpointsWasmExports } from "./wasm-checkpoints.js"
import type { SourceCheckpointWasmExports } from "./wasm-source-checkpoint.js"
import type { SlackAdapterWasmExports } from "./wasm-slack-adapter.js"
import type { AutomationsWasmExports } from "./wasm-automations.js"
import type { WebhookSettingsWasmExports } from "./wasm-webhook-settings.js"
import type { ControlPlaneWasmExports } from "./wasm-control-plane.js"
import type { SettingsRetentionWasmExports } from "./wasm-settings-retention.js"
import type { SettingsBudgetWasmExports } from "./wasm-settings-budget.js"
import type { SettingsOperatorWasmExports } from "./wasm-settings-operator.js"
import type { SettingsSourcesWasmExports } from "./wasm-settings-sources.js"
import type { SettingsCutoverWasmExports } from "./wasm-settings-cutover.js"
import type { ReconciliationWasmExports } from "./wasm-reconciliation.js"
import type { ImagesWasmExports } from "./wasm-images.js"
import type { ReadinessWasmExports } from "./wasm-readiness.js"
import type { WorkspaceSourceCheckpointWasmExports } from "./wasm-workspace-source-checkpoint.js"
import type { WorkspaceCheckStreamWasmExports } from "./wasm-workspace-check-stream.js"
import type { WorkspaceRepositoryRouteWasmExports } from "./wasm-workspace-repository-route.js"
import type { AgentToolsWasmExports } from "./wasm-agent-tools.js"
import type { WorkspacePreflightWasmExports } from "./wasm-workspace-preflight.js"
import type { GitHubReviewJournalWasmExports } from "./wasm-github-review-journal.js"
import type { GitHubReviewRunnerWasmExports } from "./wasm-github-review-runner.js"
import type { WebhookDeliveryWasmExports } from "./wasm-webhook-delivery.js"
import type { GitHubReviewAutomationWasmExports } from "./wasm-github-review-automation.js"
import type { TurnNativeCheckWasmExports } from "./wasm-turn-native-check.js"
import type { StartupContextWasmExports } from "./wasm-startup-context.js"
import type { WorkspaceCheckRegistrationWasmExports } from "./wasm-workspace-check-registration.js"
import type { WorkspaceProjectSetupRoutesWasmExports } from "./wasm-workspace-project-setup-routes.js"
import type { WorkspaceProjectSetupReportStoreWasmExports } from "./wasm-workspace-project-setup-report-store.js"
import type { WorkspacePreflightRouteWasmExports } from "./wasm-workspace-preflight-route.js"
import type { ProviderRepairWasmExports } from "./wasm-provider-repair.js"
import type { WorkspaceProjectSetupSourceWasmExports } from "./wasm-workspace-project-setup-source.js"
import type { WorkspaceProjectSetupWasmExports } from "./wasm-workspace-project-setup.js"
import type { WorkspaceCheckSourceWasmExports } from "./wasm-workspace-check-source.js"
import type { ArchiveKeysWasmExports } from "./wasm-archive-keys.js"
import type { RepositoryImportWasmExports } from "./wasm-repository-import.js"
import type { BranchReceiptWasmExports } from "./wasm-branch-receipt.js"
import type { ProviderOnboardingWasmExports } from "./wasm-provider-onboarding.js"
import type { TurnExecutionWasmExports } from "./wasm-turn-execution.js"
import type { ConversationRuntimeWasmExports } from "./wasm-conversation-runtime.js"
import type { AgentAutomationsWasmExports } from "./wasm-agent-automations.js"
import type { VaultRecordsWasmExports } from "./wasm-vault-records.js"
import type { AgentProvidersWasmExports } from "./wasm-agent-providers.js"
import type { AgentProviderRouteWasmExports } from "./wasm-agent-provider-route.js"
import type { AgentProviderStoreWasmExports } from "./wasm-agent-provider-store.js"
import type { ProviderKeysWasmExports } from "./wasm-provider-keys.js"
import type { ConversationTelemetryWasmExports } from "./wasm-conversation-telemetry.js"
import type { NativeCheckRegistrationWasmExports } from "./wasm-native-check-registration.js"
import type { EventStreamWasmExports } from "./wasm-event-stream.js"
import type { NativeCheckToolsWasmExports } from "./wasm-native-check-tools.js"
import type { HarnessFeedbackWorkWasmExports } from "./wasm-harness-feedback-work.js"
import type { WorkspaceGitHubCIWasmExports } from "./wasm-workspace-github-ci.js"
import type { ConversationInternetWasmExports } from "./wasm-conversation-internet.js"
import type { TicketIntakeWasmExports } from "./wasm-ticket-intake.js"
import type { TicketIntakeWorkWasmExports } from "./wasm-ticket-intake-work.js"
import type { ConversationJobsWasmExports } from "./wasm-conversation-jobs.js"
import type { MemoryShadowWasmExports } from "./wasm-memory-shadow.js"
import type { RuntimeGateWasmExports } from "./wasm-runtime-gate.js"
import type { RuntimeAccessWasmExports } from "./wasm-runtime-access.js"
import type { RepositoryInspectionWasmExports } from "./wasm-repository-inspection.js"
import type { WorkspaceRevisionWasmExports } from "./wasm-workspace-revision.js"
import type { MemoryPortWasmExports } from "./wasm-memory-port.js"
import type { SessionHostWasmExports } from "./wasm-session-host.js"
import type { HarnessFeedbackIntakeWasmExports } from "./wasm-harness-feedback-intake.js"
import type { LeaseRenewalWasmExports } from "./wasm-lease-renewal.js"
import type { OpencodeDeviceWasmExports } from "./wasm-opencode-device.js"
import type { AgentNameSuggestionWasmExports } from "./wasm-agent-name-suggestion.js"
import type { AccessGrantWasmExports } from "./wasm-agent-access-grant.js"
import type { ConversationRegistryWasmExports } from "./wasm-conversation-registry.js"
import type { IdentityHealthWasmExports } from "./wasm-identity-health.js"
import type { AgentAccessWasmExports } from "./wasm-agent-access.js"
import type { AccessStoreWasmExports } from "./wasm-agent-access-store.js"
import type { AgentNameRouteWasmExports } from "./wasm-agent-name-route.js"
import type { WorkerRoutesWasmExports } from "./wasm-worker-routes.js"
import type { RecycleRouteWasmExports } from "./wasm-recycle-route.js"
import type { WorkRunTransferStoreWasmExports } from "./wasm-work-run-transfer-store.js"
import type { WorkspaceTeamRouteWasmExports } from "./wasm-workspace-team-route.js"
import type { WorkspaceTeamStoreWasmExports } from "./wasm-workspace-team-store.js"
import type { GitHubReviewSourceWasmExports } from "./wasm-github-review-source.js"
import type { WorkRunTransferRouteWasmExports } from "./wasm-work-run-transfer-route.js"
import type { WorkspaceCredentialVaultWasmExports } from "./wasm-workspace-credential-vault.js"
import type { WorkspaceAccessIngressWasmExports } from "./wasm-workspace-access-ingress.js"
import type { GitHubReviewReportWasmExports } from "./wasm-github-review-report.js"
import type { GitHubReviewWebhookWasmExports } from "./wasm-github-review-webhook.js"
import type { AlertAggregationWasmExports } from "./wasm-alert-aggregation.js"
import type { GitHubWorkflowRunsWasmExports } from "./wasm-github-workflow-runs.js"
import type { WorkspaceAccessRootWasmExports } from "./wasm-workspace-access-root.js"
import type { AlertSchedulingWasmExports } from "./wasm-alert-scheduling.js"
import type { GitHubReviewPreviewWasmExports } from "./wasm-github-review-preview.js"
import type { AlertDeliveryWasmExports } from "./wasm-alert-delivery.js"
import type { SlackPolicyStoreWasmExports } from "./wasm-slack-policy-store.js"
import type { SlackIngressWasmExports } from "./wasm-slack-ingress.js"
import type { SlackAccessWasmExports } from "./wasm-slack-access.js"
import type { SlackDestinationWasmExports } from "./wasm-slack-destination.js"
import type { SlackInteractivityWasmExports } from "./wasm-slack-interactivity.js"
import type { SlackCommandWasmExports } from "./wasm-slack-commands.js"
import type { AutomationScheduleWasmExports } from "./wasm-automation-schedule.js"
import type { AutomationTimingWasmExports } from "./wasm-automation-timing.js"
import type { AutomationWebhookRouteWasmExports } from "./wasm-automation-webhook-route.js"
import type { SlackIntakeWasmExports } from "./wasm-slack-intake.js"
export interface BloodExports extends ConversationClientWasmExports, ProviderEgressWasmExports, CredentialBrokerWasmExports, ChannelRoutesWasmExports, ConversationTurnObservationWasmExports, BudgetReservationWasmExports, AccountingCutoverWasmExports, ConversationRuntimeUpgradesWasmExports, DeliveryControlsWasmExports, ConversationLeaseWasmExports, ConversationAdmissionsWasmExports, WorkspaceReviewWasmExports, WorkspaceChecksWasmExports, WorkspaceAccessWasmExports, WorkspacePublishWasmExports, WorkspaceCheckDispatcherWasmExports, WorkspaceCheckCollectorWasmExports, WorkspaceOfflineSetupReportsWasmExports, WorkspaceOfflineSetupReportStoreWasmExports, WorkspaceCheckStreamWasmExports, WorkspaceFileToolsWasmExports, MessagePipelineWasmExports, CheckpointsWasmExports, SourceCheckpointWasmExports, SlackAdapterWasmExports, AutomationsWasmExports, WebhookSettingsWasmExports, ControlPlaneWasmExports, ReconciliationWasmExports, ImagesWasmExports, ReadinessWasmExports, WorkspaceSourceCheckpointWasmExports, WorkspaceRepositoryRouteWasmExports, AgentToolsWasmExports, WorkspacePreflightWasmExports, GitHubReviewJournalWasmExports, GitHubReviewRunnerWasmExports, WebhookDeliveryWasmExports, GitHubReviewAutomationWasmExports, TurnNativeCheckWasmExports, StartupContextWasmExports, WorkspaceCheckRegistrationWasmExports, WorkspaceProjectSetupRoutesWasmExports, WorkspaceProjectSetupReportStoreWasmExports, WorkspacePreflightRouteWasmExports, ProviderRepairWasmExports, WorkspaceProjectSetupSourceWasmExports, WorkspaceProjectSetupWasmExports, WorkspaceCheckSourceWasmExports, ArchiveKeysWasmExports, RepositoryImportWasmExports, BranchReceiptWasmExports, ProviderOnboardingWasmExports, TurnExecutionWasmExports, ConversationRuntimeWasmExports, AgentProvidersWasmExports, ConversationTelemetryWasmExports, NativeCheckRegistrationWasmExports, NativeCheckToolsWasmExports, EventStreamWasmExports, HarnessFeedbackWorkWasmExports, HarnessFeedbackIntakeWasmExports, WorkspaceGitHubCIWasmExports, ConversationInternetWasmExports, TicketIntakeWorkWasmExports, ConversationJobsWasmExports, MemoryShadowWasmExports, RuntimeGateWasmExports, RuntimeAccessWasmExports, RepositoryInspectionWasmExports, WorkspaceRevisionWasmExports, MemoryPortWasmExports, SessionHostWasmExports, LeaseRenewalWasmExports, OpencodeDeviceWasmExports, RecycleRouteWasmExports, WorkRunTransferStoreWasmExports, WorkspaceTeamStoreWasmExports, GitHubReviewSourceWasmExports, WorkRunTransferRouteWasmExports, WorkspaceAccessIngressWasmExports, GitHubReviewReportWasmExports, GitHubReviewWebhookWasmExports, AlertAggregationWasmExports, GitHubWorkflowRunsWasmExports, WorkspaceAccessRootWasmExports, AlertSchedulingWasmExports, GitHubReviewPreviewWasmExports, AlertDeliveryWasmExports, SlackIngressWasmExports, SlackCommandWasmExports, AutomationTimingWasmExports, AutomationWebhookRouteWasmExports, SlackIntakeWasmExports, TicketIntakeWasmExports, SlackWorkspaceReviewWasmExports, SlackInteractivityWasmExports, SlackAccessWasmExports, SlackDestinationWasmExports, SlackPolicyStoreWasmExports, AutomationScheduleWasmExports, AgentAutomationsWasmExports, WorkspaceProjectSetupIngressWasmExports, AgentNameRouteWasmExports, AgentNameSuggestionWasmExports, WorkspaceTeamRouteWasmExports, BrowserAgentAccessWasmExports, AgentProviderRouteWasmExports, AgentProviderStoreWasmExports, AccessGrantWasmExports, AccessStoreWasmExports, AgentAccessWasmExports, ConversationRegistryWasmExports, IdentityHealthWasmExports, BrowserWorkScopeWasmExports, TenantProvisioningWasmExports, AuthEmailWasmExports, AuthFactoryWasmExports, SlackSignInWasmExports, AuthSessionWasmExports, VaultRecordsWasmExports, WorkerRoutesWasmExports, WorkspaceCredentialVaultWasmExports, ChannelModelWasmExports, VaultAccessWasmExports, BrowserAttachmentWasmExports, ProviderKeysWasmExports, ProviderBrokerWasmExports, BrowserTunnelWasmExports, ChannelJobsWasmExports, ProviderAgentWasmExports, BranchMcpWasmExports, ObjectiveIntegrationWasmExports, FeedbackConfigWasmExports, HarnessFeedbackRoutesWasmExports, FeedbackGithubWasmExports, RepositoryBrokerCallsWasmExports, SettingsRetentionWasmExports, SettingsBudgetWasmExports, SettingsRoutingWasmExports, SettingsSourcesWasmExports, SettingsCutoverWasmExports, ConversationRouteWasmExports, StateEventsWasmExports, StateHoldsWasmExports, StatePermissionsWasmExports, WorkerOnboardingWasmExports, StateRepositoryWasmExports, StateQueueWasmExports, SettingsOperatorWasmExports, ConversationWakesWasmExports, SettingsValidationWasmExports {
  agent_internet_route(input: number, length: number, out: number, outLength: number): number
  agent_preferences(input: number, length: number, out: number, outLength: number): number
  [name: string]: unknown
  tenancy_admin_layout(out: number, size: number): number
  tenancy_admin_step(key: number, keySize: number, text: number, length: number, value: number, flag: number, out: number, size: number): number
  browser_host_launch(out: number, size: number): number
  browser_host_error(key: number, keySize: number, text: number, length: number, value: number, flag: number, out: number, size: number): number
  memory: WebAssembly.Memory
  __wasm_call_ctors(): void
  blood_alloc(bytes: number, align: number): number
  blood_free(pointer: number, bytes: number): void
  budget_exceeded(spentUsd: number, budgetUsd: number): number
  next_budget_reset(now: number): number
  retry_after_seconds(value: number, length: number, max: number): number
  decide_container_lease(input: number, length: number, out: number, outLength: number): number
  capacity_error(out: number, outLength: number): number
  capacity_retry_ms(): number
  blocked_queue_retry_ms(): number
  default_queue_capacity(): number
  max_queue_capacity(): number
  queue_retry_delay(dispatched: number, pollMs: number): number
  queue_capacity(value: number): number
  is_capacity_rejection(message: number, length: number): number
  plaintext_archives_allowed(masterPresent: number, allowPlaintext: number, length: number): number
  encryption_required(masterPresent: number, allowPlaintext: number, length: number): number
  slow_subscriber_bytes(): number
  is_slow_subscriber(desiredSize: number, present: number): number
  decide_secret_read(input: number, length: number): number
  constant_time_equal(a: number, aLength: number, b: number, bLength: number): number
  bearer_authorized(header: number, headerLength: number, token: number, tokenLength: number): number
  bytes_to_hex(input: number, inputLength: number, out: number, outLength: number): number
  safe_archive_members(list: number, length: number): number
  safe_relative_link(target: number, length: number): number
  link_stays_inside(root: number, rootLength: number, target: number, targetLength: number): number
  cron_parse(expression: number, length: number, out: number, outLength: number): number
  cron_matches_masks(monthsMask: number, daysMask: number, weekMask: number, either: number, month: number, day: number, weekday: number): number
  internet_hostname(hostname: number, length: number, out: number, outLength: number): number
  parse_internet_policy(input: number, length: number, out: number, outLength: number): number
  allows_internet_host(input: number, inputLength: number, hostname: number, hostnameLength: number): number
  workspace_egress_plan(out: number, length: number): number
  internet_policy(input: number, length: number, out: number, outLength: number): number
  slack_actor_verdict(input: number, length: number): number
  slack_channel_allowlisted(allowed: number, allowedLength: number, allowedPresent: number, channel: number, channelLength: number, channelPresent: number): number
  approval_verdict(input: number, length: number): number
  evaluate_alerts(input: number, length: number, out: number, outLength: number): number
  recommend_model(input: number, length: number): number
  find_model(input: number, length: number, reference: number, referenceLength: number): number
  group_models(input: number, length: number, out: number, outLength: number): number
  work_order_detail_limit(): number
  work_order_goal_limit(): number
  parse_work_order(input: number, length: number, out: number, outLength: number): number
  parse_message_work_order(input: number, length: number, out: number, outLength: number): number
  work_order_prompt(goal: number, goalLength: number, order: number, orderLength: number, out: number, outLength: number): number
  printable(value: number, length: number): number
  is_turn_model(input: number, length: number): number
  sse_parse(buffer: number, bufferLength: number, chunk: number, chunkLength: number, out: number, outLength: number): number
  checked_edit_text(utf16: number, length: number): number
  max_edit_file_bytes(): number
  agent_tool_allowed(input: number, length: number): number
  workspace_status_allowed(input: number, length: number): number
  advertised_head(bytes: number, bytesLength: number, branch: number, branchLength: number, out: number, outLength: number): number
  format_sse(input: number, length: number, out: number, outLength: number): number
  to_millis(value: number): number
  messages_observe(input: number, length: number, out: number, outLength: number): number
  turn_retry_limit(): number
  linear_retry_attempts(): number
  linear_retry_step(attempt: number, attempts: number): number
  linear_retry_delay(attempt: number, delayMs: number, useDefault: number): number
  auth_config_plans(out: number, length: number): number
  auth_local_origin(http: number, hostname: number, length: number): number
  auth_config_length(units: number): number
  turn_retry_delay(attempt: number): number
  turn_retry_reason(message: number, messageLength: number, out: number, outLength: number): number
  is_retryable_turn_failure(message: number, messageLength: number): number
  turn_retry_status(input: number, length: number, out: number, outLength: number): number
  turn_retry_active(input: number, length: number, out: number, outLength: number): number
  turn_retry_resume_plan(input: number, length: number, out: number, outLength: number): number
  turn_retry_gate(input: number, length: number, out: number, outLength: number): number
  turn_retry_schedule_plan(input: number, length: number, out: number, outLength: number): number
  turn_retry_delivery_plan(input: number, length: number, out: number, outLength: number): number
  turn_retry_delivery_success_plan(input: number, length: number, out: number, outLength: number): number
  turn_retry_delivery_failure_plan(input: number, length: number, out: number, outLength: number): number
  parse_operator_reconciliation_proposal(input: number, length: number, out: number, outLength: number): number
  canonical_operator_quiescence_proof(input: number, length: number, out: number, outLength: number): number
  canonical_operator_reconciliation_proposal(input: number, length: number, out: number, outLength: number): number
  operator_receipt_key(receiptID: number, receiptLength: number, out: number, outLength: number): number
  operator_owner_key(conversationID: number, conversationLength: number, reservationID: number, reservationLength: number, out: number, outLength: number): number
  operator_coverage_key(conversationID: number, conversationLength: number, sessionID: number, sessionLength: number, assistantMessageID: number, assistantLength: number, out: number, outLength: number): number
  operator_overlap_warning_key(conversationID: number, conversationLength: number, sessionID: number, sessionLength: number, out: number, outLength: number): number
  parse_triage(input: number, length: number, out: number, outLength: number): number
  verify_triage_sections(input: number, length: number, out: number, outLength: number): number
  should_suggest(input: number, length: number): number
  render_triage_comment(input: number, length: number, out: number, outLength: number): number
  priority_variables(input: number, length: number, out: number, outLength: number): number
  slack_max_reply_bytes(): number
  slack_max_segment_chars(): number
  slack_max_segments(): number
  slack_max_segment_bytes(): number
  slack_fallback_text(out: number, outLength: number): number
  prepare_slack_reply_segments(input: number, length: number, out: number, outLength: number): number
  turn_timeout_ms(): number
  stale_settle_ms(): number
  stale_action(input: number, length: number): number
  workspace_sync_mode(input: number, length: number): number
  workspace_sync_commit(input: number, length: number): number
  workspace_sync_outcome(input: number, length: number): number
  workspace_sync_constants(input: number, length: number, out: number, outLength: number): number
  workspace_sync_binding(input: number, length: number, out: number, outLength: number): number
  workspace_sync_status(input: number, length: number, out: number, outLength: number): number
  workspace_sync_stored(input: number, length: number, out: number, outLength: number): number
  workspace_sync_route(input: number, length: number, out: number, outLength: number): number
  workspace_sync_get_plan(input: number, length: number, out: number, outLength: number): number
  workspace_sync_parse_mode(input: number, length: number, out: number, outLength: number): number
  workspace_sync_mode_binding(input: number, length: number, out: number, outLength: number): number
  workspace_sync_status_mode(input: number, length: number, out: number, outLength: number): number
  workspace_sync_mode_warm(input: number, length: number): number
  workspace_sync_mode_effects(input: number, length: number, out: number, outLength: number): number
  workspace_sync_manual_eligibility(input: number, length: number, out: number, outLength: number): number
  workspace_sync_manual_busy(input: number, length: number, out: number, outLength: number): number
  workspace_sync_automatic_gate(input: number, length: number): number
  workspace_sync_automatic_mode(input: number, length: number): number
  workspace_sync_automatic_record(input: number, length: number): number
  workspace_sync_arm_read(input: number, length: number): number
  workspace_sync_arm_plan(input: number, length: number, out: number, outLength: number): number
  workspace_sync_automatic_result(input: number, length: number, out: number, outLength: number): number
  workspace_sync_record_update(input: number, length: number, out: number, outLength: number): number
  workspace_sync_after_head(input: number, length: number, out: number, outLength: number): number
  workspace_sync_after_target(input: number, length: number, out: number, outLength: number): number
  workspace_sync_control_plan(input: number, length: number, out: number, outLength: number): number
  workspace_sync_after_control(input: number, length: number, out: number, outLength: number): number
  workspace_sync_response_outcome(input: number, length: number, out: number, outLength: number): number
  objective_control_layout(out: number, length: number): number
  objective_control_authorized(pointer: number, length: number): number
  objective_control_step(pointer: number, length: number, out: number, size: number): number
  objective_plan(input: number, length: number, out: number, outLength: number): number
  github_onboarding_step(stage: number, fact: number, length: number): number
  github_onboarding_layout(out: number, length: number): number
  is_onboarding_proxy_path(path: number, pathLength: number, method: number, methodLength: number): number
  has_connected_provider(input: number, length: number): number
  summarize_native_execution(input: number, length: number, out: number, outLength: number): number
  code_chat_text(input: number, length: number, out: number, outLength: number): number
  truncate_message(input: number, length: number, out: number, outLength: number): number
  code_chat_channel_kind(input: number, length: number): number
  automation_reason_text(input: number, length: number, out: number, outLength: number): number
  automation_reason_advice(out: number, outLength: number): number
  format_automation_slack_delivery(input: number, length: number, out: number, outLength: number): number
  repository_inspection_path(input: number, length: number, out: number, outLength: number): number
  repository_inspection_request(input: number, length: number, out: number, outLength: number): number
  workspace_patch_max_bytes(): number
  workspace_patch_header_max_bytes(): number
  parse_workspace_patch_revision(input: number, length: number, out: number, outLength: number): number
  workspace_patch_filename(commit: number, commitLength: number, out: number, outLength: number): number
  workspace_patch_header(input: number, length: number, out: number, outLength: number): number
  parse_workspace_patch(bytes: number, bytesLength: number, expected: number, expectedLength: number, expectedPresent: number, out: number, outLength: number): number
  state_read_defaults(out: number, length: number): number
  state_read_queue(array: number, legacy: number): 0 | 1 | 2
  state_read_field(stage: number, yes: boolean): 0 | 1 | 2
  allowed_from(out: number, outLength: number): number
  can_transition(from: number, fromLength: number, to: number, toLength: number): number
  is_conversation_lease_record(input: number, length: number): number
  is_fresh_legacy_alarm_migration(input: number, length: number): number
  is_container_idle_record(input: number, length: number): number
  is_embedded_marker(input: number, length: number): number
  is_embedded_session_owner_metadata(key: number, keyLength: number, value: number, valueLength: number): number
  parse_workspace_profile(input: number, length: number, out: number, outLength: number): number
  parse_workspace_discard_record(input: number, length: number, out: number, outLength: number): number
  parse_workspace_discard_alias(input: number, length: number, out: number, outLength: number): number
  parse_workspace_control_event(input: number, length: number, out: number, outLength: number): number
  workspace_control_event_key(input: number, length: number, out: number, outLength: number): number
  is_workspace_lifecycle_metadata(key: number, keyLength: number, value: number, valueLength: number): number
  feedback_report(input: number, length: number, out: number, outLength: number): number
  mrkdwn_escape(input: number, length: number, out: number, outLength: number): number
  chunk_text(input: number, length: number, limit: number, out: number, outLength: number): number
  format_slack_context(input: number, length: number, out: number, outLength: number): number
  parse_interaction_body(input: number, length: number, out: number, outLength: number): number
  email_from(input: number, length: number, out: number, outLength: number): number
  email_link(input: number, length: number, out: number, outLength: number): number
  verification_email(input: number, length: number, out: number, outLength: number): number
  password_reset_email(input: number, length: number, out: number, outLength: number): number
  parse_system_one(input: number, length: number, out: number, outLength: number): number
  memory_verdict(input: number, length: number, out: number, outLength: number): number
  has_memory_marker(input: number, length: number): number
  decision_trim(input: number, length: number, out: number, outLength: number): number
  sniff_image_mime(bytes: number, bytesLength: number): number
  check_slack_image_model(input: number, length: number, out: number, outLength: number): number
  format_slack_image_model_suggestions(input: number, length: number, out: number, outLength: number): number
  job_descriptor(kind: number, kindLength: number, out: number, outLength: number): number
  job_kind_for_function(fnName: number, fnLength: number, out: number, outLength: number): number
  parse_job_payload(input: number, length: number, out: number, outLength: number): number
  same_job_owner(input: number, length: number): number
  coalesced_job_time(input: number, length: number): number
  memory_team_chars(): number
  memory_user_chars(): number
  memory_entry_chars(): number
  memory_entry_limit(): number
  memory_valid_user(input: number, length: number): number
  memory_checked_text(input: number, length: number, out: number, outLength: number): number
  memory_scope_user(input: number, length: number, out: number, outLength: number): number
  memory_usage(input: number, length: number, out: number, outLength: number): number
  memory_render(input: number, length: number, out: number, outLength: number): number
  memory_add_check(input: number, length: number, out: number, outLength: number): number
  memory_parse_action(input: number, length: number, out: number, outLength: number): number
  rate_limit_client_key(direct: number, directLength: number, real: number, realLength: number, forwarded: number, forwardedLength: number, out: number, outLength: number): number
  parse_thread_request(input: number, length: number, out: number, outLength: number): number
  valid_thread_row(input: number, length: number): number
  valid_opencode_catalogue(input: number, length: number): number
  comparison_profile(input: number, length: number, out: number, outLength: number): number
  compare_retained_checks(input: number, length: number, out: number, outLength: number): number
  parse_workspace_revision(input: number, length: number, out: number, outLength: number): number
  parse_workspace_review_changes(input: number, length: number, out: number, outLength: number): number
  is_hidden_path_character(input: number, length: number): number
  workspace_github_ci_run_url(repository: number, repositoryLength: number, runId: number, attempt: number, out: number, outLength: number): number
  turn_messages_start(input: number, length: number): number
  latest_assistant_reply(input: number, length: number, out: number, outLength: number): number
  last_turn_pair(input: number, length: number, out: number, outLength: number): number
  is_settled(input: number, length: number): number
  turn_failure(input: number, length: number, out: number, outLength: number): number
  latest_tool_activity_at(input: number, length: number): number
  failure_key(atPresent: number, at: number, message: number, messageLength: number, out: number, outLength: number): number
  durable_usage_event(input: number, length: number, out: number, outLength: number): number
  reconcile_usage_cost(input: number, length: number, out: number, outLength: number): number
  parse_github_review_event(input: number, length: number, out: number, outLength: number): number
  match_github_review_state(input: number, length: number, out: number, outLength: number): number
  match_github_review(input: number, length: number, out: number, outLength: number): number
  revalidate_github_review(input: number, length: number, out: number, outLength: number): number
  github_review_occurrence_identity(input: number, length: number, out: number, outLength: number): number
  settlement_backoff_after_ms(): number
  settlement_status(input: number, length: number, now: number, out: number, outLength: number): number
  is_branch_conversation(key: number, keyLength: number, present: number): number
  safe_decode(value: number, valueLength: number, out: number, outLength: number): number
  publication_block_reason(input: number, length: number, out: number, outLength: number): number
  parse_publication_receipt(input: number, length: number, out: number, outLength: number): number
  validate_publication_string(input: number, length: number, pattern: number, out: number, outLength: number): number
  validate_publication_integer(input: number, length: number, minimum: number): number
  validate_publication_boolean(input: number, length: number): number
  slack_model_ref(input: number, length: number, out: number, outLength: number): number
  slack_clean_arg(input: number, length: number, out: number, outLength: number): number
  slack_model_suggestions(input: number, length: number, out: number, outLength: number): number
  slack_relative_time(input: number, length: number, out: number, outLength: number): number
  slack_format_model_list(input: number, length: number, out: number, outLength: number): number
  slack_parse_command(input: number, length: number, out: number, outLength: number): number
  slack_format_session_list(input: number, length: number, out: number, outLength: number): number
  slack_resolve_session_choice(input: number, length: number, out: number, outLength: number): number
  decode_slack_command_entities(input: number, length: number, out: number, outLength: number): number
  slack_workspace_command_entry(input: number, length: number, out: number, outLength: number): number
  slack_workspace_command_request_input(input: number, length: number, out: number, outLength: number): number
  slack_workspace_command_request_id(input: number, length: number, out: number, outLength: number): number
  slack_workspace_discard_request_id(input: number, length: number, out: number, outLength: number): number
  slack_workspace_publish_request_id(input: number, length: number, out: number, outLength: number): number
  describe_workspace_profile(input: number, length: number, out: number, outLength: number): number
  slack_workspace_status_reply(input: number, length: number, out: number, outLength: number): number
  slack_workspace_retention_reply(input: number, length: number, out: number, outLength: number): number
  parse_slack_workspace_command(input: number, length: number, out: number, outLength: number): number
  slack_workspace_publish_control_kind(input: number, length: number, out: number, outLength: number): number
  slack_workspace_discard_reply(input: number, length: number, out: number, outLength: number): number
  parse_slack_repo_command(input: number, length: number, out: number, outLength: number): number
  slack_workspace_repo_reply(input: number, length: number, out: number, outLength: number): number
  parse_slack_check_command(input: number, length: number, out: number, outLength: number): number
  parse_slack_publication(input: number, length: number, out: number, outLength: number): number
  describe_publication_reply(input: number, length: number, out: number, outLength: number): number
  slack_workspace_publish_status_reply(input: number, length: number, out: number, outLength: number): number
  slack_workspace_publish_preview_reply(input: number, length: number, out: number, outLength: number): number
  slack_workspace_publish_now_reply(input: number, length: number, out: number, outLength: number): number
  slack_workspace_profile_response(input: number, length: number, out: number, outLength: number): number
  slack_workspace_message(input: number, length: number, out: number, outLength: number): number
  is_work_turn(conversation: number, conversationLength: number, turnId: number, turnIdLength: number): number
  work_turn_path(conversation: number, conversationLength: number, turnId: number, turnIdLength: number, out: number, outLength: number): number
  work_turn_protocol_valid(protocol: number, protocolLength: number): number
  work_turn_url(protocol: number, protocolLength: number, origin: number, originLength: number, conversation: number, conversationLength: number, turnId: number, turnIdLength: number, out: number, outLength: number): number
  read_work_turn_link(search: number, searchLength: number, out: number, outLength: number): number
  body_read_layout(out: number, length: number): number
  body_exceeds_limit(observed: number, available: number): number
  body_json_result(status: number, parsed: number, object: number): number
  max_json_bytes(): number
  request_body_limit(path: number, pathLength: number): number
  assess_objective_evidence(input: number, length: number, out: number, outLength: number): number
  objective_evidence_limit_facts(): number
  objective_evidence_limit_history(): number
  objective_evidence_limit_inputs(): number
  parse_publication_request(input: number, length: number, out: number, outLength: number): number
  publication_repository_identity(input: number, length: number, out: number, outLength: number): number
  matching_branch(input: number, length: number, out: number, outLength: number): number
  github_pull(input: number, length: number, out: number, outLength: number): number
  branch_status_origin(input: number, length: number, out: number, outLength: number): number
  valid_base_commit(input: number, length: number): number
  parse_workspace_repository_url(input: number, length: number, out: number, outLength: number): number
  parse_workspace_branch(input: number, length: number, out: number, outLength: number): number
  parse_workspace_repository_selection(input: number, length: number, out: number, outLength: number): number
  parse_workspace_repository_binding(input: number, length: number, out: number, outLength: number): number
  parse_workspace_repository_receipt(input: number, length: number, out: number, outLength: number): number
  parse_workspace_repository_import_identity(input: number, length: number, out: number, outLength: number): number
  branch_reference(input: number, length: number, out: number, outLength: number): number
  same_workspace_repository_selection(input: number, length: number): number
  format_workspace_review_summary(input: number, length: number, out: number, outLength: number): number
  workspace_review_summary_filename(input: number, length: number, out: number, outLength: number): number
  normalize_settings(input: number, length: number, out: number, outLength: number): number
  validate_settings(input: number, length: number, out: number, outLength: number): number
  valid_settings_model(input: number, length: number): number
  max_permission_patterns(): number
  max_pattern_length(): number
  default_poll_seconds(): number
  default_settings(input: number, length: number, out: number, outLength: number): number
  default_allow(out: number, outLength: number): number
  default_ask(out: number, outLength: number): number
  default_deny(out: number, outLength: number): number
  catalog_slot(input: number, length: number, out: number, outLength: number): number
  attach_connections(input: number, length: number, out: number, outLength: number): number
  cache_read_allowed(input: number, length: number): number
  cache_read(input: number, length: number, out: number, outLength: number): number
  cache_expires(asOf: number, credentials: number, credentialsLength: number): number
  cache_retain_memory(bytes: number): number
  cache_retain_storage(bytes: number): number
  live_cache_entry(input: number, length: number, out: number, outLength: number): number
  is_secret_field(input: number, length: number, out: number, outLength: number): number
  secret_vault_key(input: number, length: number, out: number, outLength: number): number
  select_secret_fields(input: number, length: number, out: number, outLength: number): number
  plan_secret_fields(input: number, length: number, out: number, outLength: number): number
  visible_fields(input: number, length: number, out: number, outLength: number): number
  describe_slack_form(input: number, length: number, out: number, outLength: number): number
  slack_answer_hint(input: number, length: number, out: number, outLength: number): number
  slack_form_buttons(input: number, length: number, out: number, outLength: number): number
  parse_slack_form_answer(input: number, length: number, out: number, outLength: number): number
  describe_slack_form_answer(input: number, length: number, out: number, outLength: number): number
  safe_commands(out: number, outLength: number): number
  deny_commands(out: number, outLength: number): number
  build_permission_rules(input: number, length: number, out: number, outLength: number): number
  review_evidence_marker(input: number, length: number, out: number, outLength: number): number
  parse_review_evidence_record(input: number, length: number, out: number, outLength: number): number
  compose_review_evidence(input: number, length: number, out: number, outLength: number): number
  summarize_review_evidence(input: number, length: number, out: number, outLength: number): number
  format_review_evidence_comment(input: number, length: number, out: number, outLength: number): number
  changed_rows(input: number, length: number, out: number, outLength: number): number
  valid_tenant_id(input: number, length: number): number
  valid_agent_ref(input: number, length: number): number
  agent_key_prefix(input: number, length: number, out: number, outLength: number): number
  conversation_key(input: number, length: number, out: number, outLength: number): number
  parse_conversation_key(input: number, length: number, out: number, outLength: number): number
  account_state_key(input: number, length: number, out: number, outLength: number): number
  tenancy_mode(input: number, length: number, out: number, outLength: number): number
  select_agents(input: number, length: number, out: number, outLength: number): number
  resolve_channel_agent_decision(input: number, length: number, out: number, outLength: number): number
  require_tenant_role_decision(input: number, length: number, out: number, outLength: number): number
  agent_registry_decision(input: number, length: number, out: number, outLength: number): number
  tenant_role_rank(input: number, length: number, out: number, outLength: number): number
  legacy_account_state_key(out: number, outLength: number): number
  tenant_role_owner_rank(): number
  parse_workspace_check_argv(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_request(input: number, length: number, out: number, outLength: number): number
  workspace_check_request_from(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_intent(input: number, length: number, out: number, outLength: number): number
  same_workspace_check_request(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_local_receipt(input: number, length: number, out: number, outLength: number): number
  workspace_check_record(input: number, length: number, out: number, outLength: number): number
  workspace_check_string(input: number, length: number, out: number, outLength: number): number
  workspace_check_integer(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_collector_claim_request(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_collector_claim(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_collector_completion(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_execution(input: number, length: number, out: number, outLength: number): number
  workspace_check_tree_entries(input: number, length: number, out: number, outLength: number): number
  parse_workspace_check_snapshot_header(input: number, length: number, out: number, outLength: number): number
  verify_workspace_check_snapshot(input: number, length: number, out: number, outLength: number): number
  project_questions(input: number, length: number, out: number, outLength: number): number
  permission_options(input: number, length: number, out: number, outLength: number): number
  turn_progress(input: number, length: number, out: number, outLength: number): number
  conversation_progress(input: number, length: number, out: number, outLength: number): number
  turn_attention(input: number, length: number, out: number, outLength: number): number
  runtime_quiescence_timeout(value: number): number
  runtime_quiescence(input: number, length: number, out: number, outLength: number): number
  mcp_plan(input: number, length: number, out: number, outLength: number): number
  wait_can_return(input: number, length: number): number
  work_progress_labels(out: number, outLength: number): number
  admission_failure_guidances(out: number, outLength: number): number
  work_attention_labels(out: number, outLength: number): number
  is_recovery_action(input: number, length: number, out: number, outLength: number): number
  recovery_request(input: number, length: number, out: number, outLength: number): number
  recovery_queue_summary(input: number, length: number, out: number, outLength: number): number
  classify_recovery(input: number, length: number, out: number, outLength: number): number
  recovery_snapshot_payload(input: number, length: number, out: number, outLength: number): number
  recovery_snapshot_id(input: number, length: number, out: number, outLength: number): number
  parse_commit_request(input: number, length: number, out: number, outLength: number): number
  parse_runtime_upgrade_pending(input: number, length: number, out: number, outLength: number): number
  runtime_upgrade_timeout_ms(input: number, length: number, out: number, outLength: number): number
  verify_restored_runtime_upgrade(input: number, length: number, out: number, outLength: number): number
  runtime_upgrade_restore_error(input: number, length: number, out: number, outLength: number): number
  turn_retention_count(): number
  turn_retention_ms(): number
  turn_key_window_ms(): number
  turn_key_limit(): number
  terminal_turn_states(out: number, outLength: number): number
  is_terminal_turn(input: number, length: number): number
  has_verified_stop(input: number, length: number): number
  turn_digest_body(input: number, length: number, out: number, outLength: number): number
  new_turn(input: number, length: number, out: number, outLength: number): number
  retain_turns(input: number, length: number, out: number, outLength: number): number
  public_turn(input: number, length: number, out: number, outLength: number): number
  waiting_key(input: number, length: number, out: number, outLength: number): number
  admit_turn(input: number, length: number, out: number, outLength: number): number
  is_fresh_turn_state(input: number, length: number): number
  existing_turn_key(input: number, length: number, out: number, outLength: number): number
  reconcile_lost_queue_turn(input: number, length: number, out: number, outLength: number): number
  abandoned_turn(input: number, length: number, out: number, outLength: number): number
  transitioned_turn(input: number, length: number, out: number, outLength: number): number
  turn_by_id(input: number, length: number, out: number, outLength: number): number
  claimed_queued_revision(input: number, length: number, out: number, outLength: number): number
  blocked_queued_revision(input: number, length: number, out: number, outLength: number): number
  cancel_waiting_turns(input: number, length: number, out: number, outLength: number): number
  has_interruption_evidence(input: number, length: number): number
  dispatch_conversation_turn(input: number, length: number, out: number, outLength: number): number
  without_queue_entry(input: number, length: number, out: number, outLength: number): number
  turn_list_turns(input: number, length: number, out: number, outLength: number): number
  turn_list_view(input: number, length: number, now: number, out: number, outLength: number): number
  same_run(input: number, length: number, out: number, outLength: number): number
  branch_targets(input: number, length: number, out: number, outLength: number): number
  branch_scope(input: number, length: number, out: number, outLength: number): number
  branch_bearer_token(input: number, length: number, out: number, outLength: number): number
  branch_token_allowed(input: number, length: number, out: number, outLength: number): number
  with_agent_bounds(input: number, length: number, out: number, outLength: number): number
  with_operator_bounds(input: number, length: number, out: number, outLength: number): number
  parse_owner_policy(input: number, length: number, out: number, outLength: number): number
  changed_policy(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_inventory(input: number, length: number, out: number, outLength: number): number
  same_project_setup_inventory(input: number, length: number): number
  parse_workspace_project_setup_approval(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_approval_sha256_input(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_argv(input: number, length: number, out: number, outLength: number): number
  is_workspace_project_setup_argv(input: number, length: number): number
  parse_workspace_project_setup_work_receipt(input: number, length: number, out: number, outLength: number): number
  parse_workspace_project_setup_report(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_sha256_input(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_review(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_evidence(input: number, length: number, out: number, outLength: number): number
  is_workspace_offline_setup(input: number, length: number): number
  parse_workspace_offline_setup_report(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_sha256_input(input: number, length: number, out: number, outLength: number): number
  parse_workspace_offline_setup_report_ack(input: number, length: number, out: number, outLength: number): number
  parse_workspace_offline_setup_record(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_review(input: number, length: number, out: number, outLength: number): number
  project_turn_observation(input: number, length: number, out: number, outLength: number): number
  assert_open_code_version(input: number, length: number, out: number, outLength: number): number
  assert_accounting_policy(input: number, length: number, out: number, outLength: number): number
  parse_github_review_provider_config(input: number, length: number, out: number, outLength: number): number
  github_review_reserve_cost(input: number, length: number, out: number, outLength: number): number
  github_review_usage_cost(input: number, length: number, out: number, outLength: number): number
  github_review_valid_date(input: number, length: number, out: number, outLength: number): number
  github_review_valid_usage_amounts(input: number, length: number, out: number, outLength: number): number
  github_review_usage_acknowledged(input: number, length: number, out: number, outLength: number): number
  github_review_release_acknowledged(input: number, length: number, out: number, outLength: number): number
  github_review_reserve_response(input: number, length: number, out: number, outLength: number): number
  settings_reservation_retirement_key(input: number, length: number, out: number, outLength: number): number
  settings_legacy_usage_owner(input: number, length: number, out: number, outLength: number): number
  settings_is_stored_usage_date(input: number, length: number, out: number, outLength: number): number
  settings_positive_usage_amount(input: number, length: number, out: number, outLength: number): number
  settings_usage_has_positive_amounts(input: number, length: number, out: number, outLength: number): number
  settings_parse_reserve_input(input: number, length: number, out: number, outLength: number): number
  settings_parse_release_input(input: number, length: number, out: number, outLength: number): number
  settings_reserve_prior(input: number, length: number, out: number, outLength: number): number
  settings_reserve_rows(input: number, length: number, out: number, outLength: number): number
  settings_reserve_final(input: number, length: number, out: number, outLength: number): number
  settings_release_decision(input: number, length: number, out: number, outLength: number): number
  provider_response_messages(input: number, length: number, out: number, outLength: number): number
  provider_complete_history(input: number, length: number, out: number, outLength: number): number
  provider_agent_prompt(input: number, length: number, out: number, outLength: number): number
  objective_payload_fits(length: number): number
  objective_delivery_bound(task: number, turn: number, expected: number, recomputed: number,
    delivered: number, expires: number, now: number): number
  objective_mailbox_inbox(input: number, length: number, out: number, outLength: number): number
  objective_message_digest_json(input: number, length: number, out: number, outLength: number): number
  valid_objective_timeline(input: number, length: number, out: number, outLength: number): number
  objective_message_digest(input: number, length: number, out: number, outLength: number): number
  objective_live_layout(out: number, length: number): number
  objective_live_gate(stage: number, fact: number): number
  objective_live_headroom(limit: number, admitted: number, requested: number, current: number, reconciled: number): number
  objective_authority_reason(input: number, length: number, out: number, outLength: number): number
  objective_budget_reason(input: number, length: number, out: number, outLength: number): number
  objective_decision(input: number, length: number, out: number, outLength: number): number
  exceeds_objective_budget(admitted: number, limit: number): number
  agent_name_accepts_raw(hasControl: number): number
  agent_name(input: number, length: number, hasContent: number, maxLength: number, out: number, outLength: number): number
  agent_name_quota_day(now: number): number
  agent_name_quota_action(get: number, post: number, put: number): 0 | 1 | 405
  agent_name_quota_edit(policy: number, model: number, version: number, limit: number): 0 | 1
  agent_name_quota_state(today: number, day: number, count: number, version: number, model: number, limit: number): 0 | 1 | 503
  agent_name_quota_view(input: number, length: number, out: number, outLength: number): number
  agent_name_quota_mutate(input: number, length: number, out: number, outLength: number): number
  job_failure_reason(input: number, length: number, out: number, outLength: number): number
  scheduler_observation_retry(input: number, length: number, out: number, outLength: number): number
  scheduler_owned_work(input: number, length: number, out: number, outLength: number): number
  scheduler_needs_observation(input: number, length: number, out: number, outLength: number): number
  scheduler_observation_has_work(input: number, length: number, out: number, outLength: number): number
  settings_usage_valid_date(input: number, length: number, out: number, outLength: number): number
  settings_usage_high_water(input: number, length: number, out: number, outLength: number): number
  settings_usage_receipt_key(input: number, length: number, out: number, outLength: number): number
  settings_usage_actual_key(input: number, length: number, out: number, outLength: number): number
  settings_usage_keys(input: number, length: number, out: number, outLength: number): number
  settings_usage_receipt_outcome(input: number, length: number, out: number, outLength: number): number
  settings_usage_coverage_conflict(input: number, length: number, out: number, outLength: number): number
  settings_usage_update_conflict(input: number, length: number, out: number, outLength: number): number
  settings_usage_after_coverage(input: number, length: number, out: number, outLength: number): number
  settings_usage_aggregate(input: number, length: number, out: number, outLength: number): number
  settings_usage_valid_totals(input: number, length: number, out: number, outLength: number): number
  settings_usage_positive_amounts(input: number, length: number, out: number, outLength: number): number
  settings_usage_snapshot_rows(input: number, length: number, out: number, outLength: number): number
  settings_usage_new_hold(input: number, length: number, out: number, outLength: number): number
  settings_usage_legacy_hold(input: number, length: number, out: number, outLength: number): number
  objective_mailbox_receipt(input: number, length: number, out: number, outLength: number): number
  objective_mailbox_access(input: number, length: number, out: number, outLength: number): number
  objective_mailbox_accept(input: number, length: number, out: number, outLength: number): number
  objective_mailbox_deliver_precheck(input: number, length: number, out: number, outLength: number): number
  objective_mailbox_deliver_apply(input: number, length: number, out: number, outLength: number): number
  objective_mailbox_incorporate(input: number, length: number, out: number, outLength: number): number
  provider_normalize_request(input: number, length: number, out: number, outLength: number): number
  provider_serialize_reply(input: number, length: number, out: number, outLength: number): number
  usage_execution_terminal(input: number, length: number, out: number, outLength: number): number
  usage_replay_plan(input: number, length: number, out: number, outLength: number): number
  usage_cursor_decision(input: number, length: number, out: number, outLength: number): number
  usage_terminal_proof(input: number, length: number, out: number, outLength: number): number
  conversation_session_parse_model_ref(input: number, length: number, out: number, outLength: number): number
  conversation_session_model_plan(input: number, length: number, out: number, outLength: number): number
  conversation_session_model_matches(input: number, length: number, out: number, outLength: number): number
  conversation_session_model_listed(input: number, length: number, out: number, outLength: number): number
  conversation_session_title(input: number, length: number, out: number, outLength: number): number
  conversation_session_not_found(input: number, length: number, out: number, outLength: number): number
  conversation_session_baseline(input: number, length: number, out: number, outLength: number): number
  conversation_session_retention_ok(input: number, length: number, out: number, outLength: number): number
  conversation_session_reset(input: number, length: number, out: number, outLength: number): number
  cleanup_usage_replay_plan(input: number, length: number, out: number, outLength: number): number
  cleanup_usage_execution_unsafe(input: number, length: number, out: number, outLength: number): number
  cleanup_usage_error(input: number, length: number, out: number, outLength: number): number
  idle_close_parse_ms(input: number, length: number, out: number, outLength: number): number
  idle_close_ineligible_reason(input: number, length: number, out: number, outLength: number): number
  idle_close_deadline(input: number, length: number, out: number, outLength: number): number
  final_reply_parse(input: number, length: number, out: number, outLength: number): number
  final_reply_payload(input: number, length: number, out: number, outLength: number): number
  final_reply_source_matches(input: number, length: number, out: number, outLength: number): number
  final_reply_same_owner(input: number, length: number, out: number, outLength: number): number
  final_reply_retry_plan(input: number, length: number, out: number, outLength: number): number
  native_execution_inputs(input: number, length: number, out: number, outLength: number): number
  native_execution_merge(input: number, length: number, out: number, outLength: number): number
  native_execution_identity(input: number, length: number, out: number, outLength: number): number
  native_execution_turn_ids(input: number, length: number, out: number, outLength: number): number
  native_execution_read(input: number, length: number, out: number, outLength: number): number
  native_execution_charge(input: number, length: number, out: number, outLength: number): number
  native_writer_intent_sha256(input: number, length: number, out: number, outLength: number): number
  native_writer_validate_proof(input: number, length: number, out: number, outLength: number): number
  native_writer_usage_sample(input: number, length: number, out: number, outLength: number): number
  native_writer_inspect_setup(input: number, length: number, out: number, outLength: number): number
  native_writer_inspect_result(input: number, length: number, out: number, outLength: number): number
  native_writer_settle_setup(input: number, length: number, out: number, outLength: number): number
  native_writer_published(input: number, length: number, out: number, outLength: number): number
  native_writer_discarded(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_call_valid(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_request_id_valid(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_reduce_handoff(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_claim_decision(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_handoff_ready(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_cancellation_fenced(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_pinned_unresolved(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_stopped_decision(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_observed(input: number, length: number, out: number, outLength: number): number
  stow_history_step(stage: number, yes: boolean, size: number): number
  stow_history_error(code: number, out: number, length: number): number
  stow_workspace_id(input: number, length: number): number
  stow_workspace_endpoint(input: number, length: number): number
  stow_native_writer_config_valid(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_valid_nonce(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_same_claim(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_pinned_machine(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_reservation(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_parse_owner(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_matches_unverified_claim(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_complete(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_unresolved(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_matches_machine_receipt(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_can_settle(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_can_cancel_prepared(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_cancellation_claim(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_cancelled_post(input: number, length: number, out: number, outLength: number): number
  native_writer_proof_parse_ref(input: number, length: number, out: number, outLength: number): number
  recovery_orphan_free_state(input: number, length: number, out: number, outLength: number): number
  recovery_missing_session_constants(input: number, length: number, out: number, outLength: number): number
  recovery_missing_session_plan(input: number, length: number, out: number, outLength: number): number
  recovery_missing_session_report(input: number, length: number, out: number, outLength: number): number
  native_check_grant_constants(out: number, outLength: number): number
  native_check_grant_key(input: number, length: number, out: number, outLength: number): number
  native_check_grant_parse(input: number, length: number, out: number, outLength: number): number
  native_check_grant_has_admission(input: number, length: number, out: number, outLength: number): number
  native_check_grant_pinned_request(input: number, length: number, out: number, outLength: number): number
  native_check_grant_reserve_request(input: number, length: number, out: number, outLength: number): number
  native_check_grant_admission(input: number, length: number, out: number, outLength: number): number
  native_check_grant_reserve(input: number, length: number, out: number, outLength: number): number
  native_check_grant_access_precheck(input: number, length: number, out: number, outLength: number): number
  native_check_grant_assert(input: number, length: number, out: number, outLength: number): number
  native_check_grant_assert_action(input: number, length: number, out: number, outLength: number): number
  native_check_grant_pin_owner(input: number, length: number, out: number, outLength: number): number
  native_check_grant_source_check(input: number, length: number, out: number, outLength: number): number
  native_check_grant_pin_reusable(input: number, length: number, out: number, outLength: number): number
  native_check_grant_current_owner(input: number, length: number, out: number, outLength: number): number
  native_check_grant_revoke_target(input: number, length: number, out: number, outLength: number): number
  native_check_grant_revoke(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_constants(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_parse_update(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_update_decision(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_profile_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_new_profile(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_profile_view(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_parse_discard(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_parse_legacy(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_legacy_intent(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_legacy_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_canonical_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_record_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_pending_id_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_has_pending_record_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_get_plan(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_previous(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_current_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_legacy_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_record(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_pending(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_before_cleanup(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_saved_check(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_completion(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_alias_completion(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_pending_value_matches(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_pending_fence(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_discard_pending_guard(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_fetch_error(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_legacy_error(input: number, length: number, out: number, outLength: number): number
  workspace_lifecycle_route(input: number, length: number, out: number, outLength: number): number
  turn_queue_entry(input: number, length: number, out: number, outLength: number): number
  turn_queue_receipt(input: number, length: number, out: number, outLength: number): number
  turn_receipt_plan(input: number, length: number, out: number, outLength: number): number
  turn_refused_plan(input: number, length: number, out: number, outLength: number): number
  turn_replay_plan(input: number, length: number, out: number, outLength: number): number
  turn_queue_refusal(input: number, length: number, out: number, outLength: number): number
  turn_queue_accepted(input: number, length: number, out: number, outLength: number): number
  turn_cancel_plan(input: number, length: number, out: number, outLength: number): number
  turn_reply_plan(input: number, length: number, out: number, outLength: number): number
  turn_id_plan(input: number, length: number, out: number, outLength: number): number
  turn_status_projection(input: number, length: number, out: number, outLength: number): number
  turn_route_plan(input: number, length: number, out: number, outLength: number): number
  turn_transfer_reply_check(input: number, length: number, out: number, capacity: number): number
  turn_transfer_reply_fits(input: number, length: number): number
  turn_transfer_source_plan(input: number, length: number, out: number, outLength: number): number
}
