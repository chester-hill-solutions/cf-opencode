import type { NativeExecutionUsage } from "./native-execution-usage"
import type { Env } from "../env"
import type { ConversationStore } from "../state"
import { checkCollectorConfig } from "../workspace-check-collector"
import type { ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import type { ConversationWorkspaceChecks } from "./workspace-checks"
import { workspaceCheckRequest } from "./workspace-review"
import type { EmbeddedSessionHost } from "./session-host"
import { TurnNativeChecks } from "./turn-native-check"
import { TurnNativeWriter } from "./turn-native-writer"
import { OperatorNativeCheckGrants } from "./native-check-grants"
import { nativeCheckRegistrationBackend as backend } from "../blood/api-native-check-registration"
import type { NativeCheckMaintenanceProbe } from "../blood/api-native-check-registration"

export function createOperatorNativeCheckGrants(input: {
  env: Env
  generation(): string | undefined
  embedded?: EmbeddedSessionHost
  conversationID: string
  storage: DurableObjectStorage
  store: ConversationStore
  checks: ConversationWorkspaceChecks
}): OperatorNativeCheckGrants | undefined {
  const host = input.embedded?.nativeChecks
  const source = host?.source
  const plan = backend.nativeCheckRegistrationPlan({ hasSource: Boolean(source), hasWriter: Boolean(host?.writer) })
  if (plan.action !== "register" || !source) return undefined
  const grants = new OperatorNativeCheckGrants({ ...input, source, config: () => checkCollectorConfig(input.env), writeAvailable: plan.writeAvailable })
  grantAuthorities.set(input.store, grants)
  return grants
}

const grantAuthorities = new WeakMap<ConversationStore, OperatorNativeCheckGrants>()

export function operatorNativeCheckGrants(store: ConversationStore): OperatorNativeCheckGrants | undefined {
  return grantAuthorities.get(store)
}

export async function nativeCheckMaintenance(active: boolean, pendingUpgrade: () => Promise<boolean>,
  pendingWorkspace: () => Promise<boolean>, pendingProviderRepair: () => Promise<boolean>): Promise<boolean> {
  const plan = backend.nativeCheckMaintenancePlan({ active })
  if (plan.action === "result") return plan.value
  return runNativeCheckMaintenanceProbes(plan.order, 0, {
    upgrade: pendingUpgrade,
    workspace: pendingWorkspace,
    provider_repair: pendingProviderRepair,
  })
}

async function runNativeCheckMaintenanceProbes(order: NativeCheckMaintenanceProbe[], index: number,
  probes: Record<NativeCheckMaintenanceProbe, () => Promise<boolean>>): Promise<boolean> {
  const probe = order[index]
  if (!probe) return false
  const step = backend.nativeCheckMaintenanceStep({ probe, pending: Boolean(await probes[probe]()) })
  if (step.action === "result") return step.value
  return runNativeCheckMaintenanceProbes(order, index + 1, probes)
}

export function connectOperatorNativeChecks(input: {
  usage?: NativeExecutionUsage
  embedded?: EmbeddedSessionHost
  grants?: OperatorNativeCheckGrants
  storage: DurableObjectStorage
  store: ConversationStore
  checks: ConversationWorkspaceChecks
  dispatcher: ConversationWorkspaceCheckDispatcher
  env: Env
  admission<T>(task: () => Promise<T>): Promise<T>
}): void {
  const host = input.embedded?.nativeChecks
  const grants = input.grants
  const plan = backend.nativeCheckConnectPlan({
    hasHost: Boolean(host), hasGrants: Boolean(grants), hasWriter: Boolean(host?.writer),
  })
  if (!host || !grants) return
  for (const effect of plan.effects) {
    if (effect.kind === "checks") {
      host.connect(new TurnNativeChecks({ store: input.store, checks: input.checks, dispatcher: input.dispatcher,
        host, config: () => checkCollectorConfig(input.env), admission: input.admission, grants }))
    } else if (host.writer) {
      host.writer.connect(new TurnNativeWriter({ storage: input.storage, store: input.store, source: host.source,
        host: host.writer, usage: input.usage, grants, admission: input.admission, config: () => checkCollectorConfig(input.env) }))
    }
  }
}

export async function revokeOperatorNativeCheckGrant(request: Request, store: ConversationStore,
  admission: <T>(task: () => Promise<T>) => Promise<T>): Promise<Response> {
  const grants = operatorNativeCheckGrants(store)
  const gate = backend.nativeCheckRevokeGate({ available: Boolean(grants) })
  if (gate.action !== "read" || !grants) return Response.json(gate.body, { status: gate.status })
  const body: unknown = await request.json().catch(() => undefined)
  const plan = backend.nativeCheckRevokePlan({ body: body === undefined ? null : body })
  if (plan.action !== "revoke") return Response.json(plan.body, { status: plan.status })
  const revoked = await admission(() => grants.revoke(plan.turnID))
  const result = backend.nativeCheckRevokeResult({ revoked })
  return Response.json(result.body, { status: result.status })
}

export function nativeCheckPassiveRoute(input: {
  request: Request
  path: string
  store: ConversationStore
  checks: ConversationWorkspaceChecks
  dispatcher: ConversationWorkspaceCheckDispatcher
  revoke(): Promise<Response>
}): Promise<Response> | undefined {
  const route = backend.nativeCheckPassiveRoute({ path: input.path, method: input.request.method })
  if (route.action === "revoke") return input.revoke()
  if (route.action === "project_setup_intent") return input.dispatcher.createProjectSetup(input.request)
  if (route.action === "project_setup_report") return input.dispatcher.reportProjectSetup(input.request)
  if (route.action === "offline_setup_report") return input.dispatcher.reportOfflineSetup(input.request)
  if (route.action === "collector") return input.dispatcher.fetch(input.request)
  if (route.action === "workspace_check") return workspaceCheckRequest(input.request, input.store, input.checks, input.dispatcher)
  return undefined
}
