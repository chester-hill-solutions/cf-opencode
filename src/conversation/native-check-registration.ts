import type { NativeExecutionUsage } from "./native-execution-usage"
import type { Env } from "../env"
import type { ConversationStore } from "../state"
import { checkCollectorConfig } from "../workspace-check-collector"
import type { ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import type { ConversationWorkspaceChecks } from "./workspace-checks"
import { WORKSPACE_REVIEW_RESTORE_PATH } from "../workspace-review"
import { WORKSPACE_PROJECT_SETUP_INTENT_PATH, WORKSPACE_PROJECT_SETUP_REPORT_ACTOR_PATH } from "../workspace-project-setup-report"
import { isWorkspaceCheckPath, workspaceCheckRequest } from "./workspace-review"
import type { EmbeddedSessionHost } from "./session-host"
import { TurnNativeChecks } from "./turn-native-check"
import { TurnNativeWriter } from "./turn-native-writer"
import { OperatorNativeCheckGrants } from "./native-check-grants"

export function createOperatorNativeCheckGrants(input: {
  env: Env
  generation(): string | undefined
  embedded?: EmbeddedSessionHost
  conversationID: string
  storage: DurableObjectStorage
  store: ConversationStore
  checks: ConversationWorkspaceChecks
}): OperatorNativeCheckGrants | undefined {
  const source = input.embedded?.nativeChecks?.source
  if (!source) return undefined
  const grants = new OperatorNativeCheckGrants({ ...input, source, config: () => checkCollectorConfig(input.env), writeAvailable: Boolean(input.embedded?.nativeChecks?.writer) })
  grantAuthorities.set(input.store, grants)
  return grants
}

const grantAuthorities = new WeakMap<ConversationStore, OperatorNativeCheckGrants>()

export function operatorNativeCheckGrants(store: ConversationStore): OperatorNativeCheckGrants | undefined {
  return grantAuthorities.get(store)
}

export async function nativeCheckMaintenance(active: boolean, pendingUpgrade: () => Promise<boolean>,
  pendingWorkspace: () => Promise<boolean>, pendingProviderRepair: () => Promise<boolean>): Promise<boolean> {
  return active || await pendingUpgrade() || await pendingWorkspace() || pendingProviderRepair()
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
  if (!host || !grants) return
  host.connect(new TurnNativeChecks({ store: input.store, checks: input.checks, dispatcher: input.dispatcher,
    host, config: () => checkCollectorConfig(input.env), admission: input.admission, grants }))
  if (host.writer) {
    host.writer.connect(new TurnNativeWriter({ storage: input.storage, store: input.store, source: host.source,
      host: host.writer, usage: input.usage, grants, admission: input.admission, config: () => checkCollectorConfig(input.env) }))
  }
}

export async function revokeOperatorNativeCheckGrant(request: Request, store: ConversationStore,
  admission: <T>(task: () => Promise<T>) => Promise<T>): Promise<Response> {
  const grants = operatorNativeCheckGrants(store)
  if (!grants) return Response.json({ error: "native check grants are unavailable" }, { status: 409 })
  const body = await request.json().catch(() => undefined) as { turnID?: unknown } | undefined
  if (!body || Object.keys(body).length !== 1 || typeof body.turnID !== "string") {
    return Response.json({ error: "turnID is required" }, { status: 400 })
  }
  const turnID = body.turnID
  const revoked = await admission(() => grants.revoke(turnID))
  return Response.json({ revoked }, { status: revoked ? 200 : 404 })
}

export function nativeCheckPassiveRoute(input: {
  request: Request
  path: string
  store: ConversationStore
  checks: ConversationWorkspaceChecks
  dispatcher: ConversationWorkspaceCheckDispatcher
  revoke(): Promise<Response>
}): Promise<Response> | undefined {
  if (input.path === "/native-check/grant/revoke" && input.request.method === "POST") return input.revoke()
  if (input.path === WORKSPACE_PROJECT_SETUP_INTENT_PATH) return input.dispatcher.createProjectSetup(input.request)
  if (input.path === WORKSPACE_PROJECT_SETUP_REPORT_ACTOR_PATH) return input.dispatcher.reportProjectSetup(input.request)
  if (input.path === "/workspace/check-collector/offline-setup-receipts") return input.dispatcher.reportOfflineSetup(input.request)
  if (/^\/workspace\/check-collector(?:\/|$)/.test(input.path)) return input.dispatcher.fetch(input.request)
  if (input.path === WORKSPACE_REVIEW_RESTORE_PATH && input.request.method === "POST") return undefined
  if (isWorkspaceCheckPath(input.path)) return workspaceCheckRequest(input.request, input.store, input.checks, input.dispatcher)
  return undefined
}
