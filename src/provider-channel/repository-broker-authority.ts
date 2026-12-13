import { resolveBranchScope } from "../branch-grant"
import { sha256Hex } from "../control-auth"
import type { Env } from "../env"
import { internetPolicy } from "../internet-policy"
import { decideObjectiveAuthority, exceedsObjectiveBudget, type ObjectiveIntent } from "../objective-authority"
import type { ObjectiveSnapshot } from "../objective-authority-check"
import type { HarnessSettings } from "../settings"
import { parseConversationKey, type AgentRef } from "../tenancy"
import { agentSettingsName } from "../vault"
import { ownerIdentity } from "../workspace-owner-identity"
import { parseWorkspaceRepositoryReceipt, sameWorkspaceRepositorySelection, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { brokerEnabled, openAIKey } from "./keys"
import { modelReservationUSD } from "./model"
import { channelChargeBoundUSD } from "./pricing"
import { channelModel } from "./types"

export const callLimit = 3
export const envelopeUSD = modelReservationUSD * callLimit
export const denied = () => new Error("Repository broker unavailable")

// Host-only facts. Re-read the live turn, trusted checkout receipt, grant,
// and objective spend outside this port. No fields come from repository HTTP.
export type RepositoryTurn = {
  authorization: Request
  snapshot: ObjectiveSnapshot
  intent: ObjectiveIntent
  key: string
  turnID: string
  generation?: string
  repository: WorkspaceRepositoryReceipt
}

export type RepositoryHost = {
  env: Env
  storage: Pick<DurableObjectStorage, "transaction"> & { get<T>(key: string): Promise<T | undefined> }
  container: Pick<Container, "running" | "inspect" | "interceptOutboundHttp">
  /** Return undefined for a cancelled, settled, replaced or unowned turn. */
  current(): Promise<RepositoryTurn | undefined>
}

function eligible(env: Env, intent: ObjectiveIntent) {
  return channelChargeBoundUSD() <= modelReservationUSD && brokerEnabled(env) && !env.CONTAINER_URL && env.WORKSPACE_PINNED_STARTS === "true"
    && intent.operation === "dispatch" && intent.audience === "repository-broker"
}

async function checkBinding(env: Env, turn: RepositoryTurn) {
  const { authorization, key, intent } = turn
  if (!eligible(env, intent)) throw denied()
  const scope = await resolveBranchScope(authorization, env)
  if (scope instanceof Response || scope.branches.length !== 1) throw denied()
  const target = scope.branches[0]
  if (target?.key !== key || target.slot !== intent.slot) throw denied()
  const receipt = parseWorkspaceRepositoryReceipt(turn.repository)
  if (!sameWorkspaceRepositorySelection(receipt, target.selection) || receipt.baseCommit !== scope.expectedBaseCommit) throw denied()
  return { scope, receipt }
}

async function settingsFor(env: Env, actor: AgentRef) {
  const service = env.SETTINGS.getByName(agentSettingsName(actor))
  const [config, today] = await Promise.all([service.fetch("https://settings/get"), service.fetch("https://settings/usage/today")])
  if (!config.ok || !today.ok) throw denied()
  const [settings, usage] = await Promise.all([
    config.json<HarnessSettings>(), today.json<{ date: string; admittedUSD: number; historicalUsageUnreconciled: boolean }>(),
  ])
  if (usage.historicalUsageUnreconciled !== false || usage.date !== new Date().toISOString().slice(0, 10)) throw denied()
  if (settings.dailyBudgetUSD > 0 && exceedsObjectiveBudget(usage.admittedUSD, settings.dailyBudgetUSD)) throw denied()
  if (settings.model !== "openai/" + channelModel || internetPolicy(settings).length) throw denied()
  return settings
}

async function authorizeTurn(env: Env, turn: RepositoryTurn, actor: AgentRef) {
  const { snapshot, intent, key, turnID } = turn
  const [{ scope, receipt }, owner, settings] = await Promise.all([checkBinding(env, turn), ownerIdentity(env, actor), settingsFor(env, actor)])
  const revision = settings.onboarding.providerRevision
  if (!owner || !revision || !await openAIKey(env, actor, revision)) throw denied()
  if (!/^turn_[a-zA-Z0-9_-]{1,120}$/.test(turnID)) throw denied()
  // Conservative envelope for the bounded read/edit/finish loop across every
  // sibling. Settings still acquires one real hold for each actual attempt.
  const budget = { ...snapshot.budget, requestedUSD: envelopeUSD }
  const envelope = budget.spentUSD + budget.reservedUSD + budget.requestedUSD * snapshot.parent.slots.length
  if (exceedsObjectiveBudget(envelope, snapshot.parent.budgetUSD)) throw denied()
  const result = await decideObjectiveAuthority({
    ...snapshot, budget, scope, subjectID: owner.hash, actor, now: Date.now(), intent,
  })
  if (result.decision !== "allow" || !result.fingerprint) throw denied()
  const identity = [key, turnID, receipt.bindingID, result.fingerprint, revision, settings.version, channelModel]
  const allocation = { objectiveID: intent.objectiveID, slot: intent.slot, turnID, envelopeUSD }
  return { actor, revision, key, receipt, allocation, generation: turn.generation, fingerprint: await sha256Hex(JSON.stringify(identity)), permissions: settings.permissions }
}

export async function repositoryAuthority(host: RepositoryHost) {
  const turn = await host.current()
  const actor = parseConversationKey(turn?.key)
  if (!turn || !actor) throw denied()
  return authorizeTurn(host.env, turn, actor)
}
