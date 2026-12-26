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
import { providerBroker } from "../blood/api-provider-broker"
import { channelModel } from "./types"

const { repository, checkGuards } = providerBroker
const turnPattern = new RegExp(repository.turnPattern)
export const callLimit = repository.callLimit
export const denied = () => new Error(repository.unavailable)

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
  return checkGuards(repository.eligible, {
    enabled: () => brokerEnabled(env),
    local: () => !env.CONTAINER_URL,
    pinned: () => env.WORKSPACE_PINNED_STARTS === "true",
    dispatch: () => intent.operation === repository.operation,
    audience: () => intent.audience === repository.label,
  })
}

async function checkBinding(env: Env, turn: RepositoryTurn) {
  const { authorization, key, intent } = turn
  if (!eligible(env, intent)) throw denied()
  const scope = await resolveBranchScope(authorization, env)
  if (scope instanceof Response || scope.branches.length !== 1) throw denied()
  const target = scope.branches[0]
  if (!target || !checkGuards(repository.target, {
    key: () => target.key === key,
    slot: () => target.slot === intent.slot,
  })) throw denied()
  const receipt = parseWorkspaceRepositoryReceipt(turn.repository)
  if (!checkGuards(repository.checkout, {
    selection: () => sameWorkspaceRepositorySelection(receipt, target.selection),
    commit: () => receipt.baseCommit === scope.expectedBaseCommit,
  })) throw denied()
  return { scope, receipt }
}

async function settingsFor(env: Env, actor: AgentRef) {
  const service = env.SETTINGS.getByName(agentSettingsName(actor))
  const [config, today] = await Promise.all([service.fetch("https://settings/get"), service.fetch("https://settings/usage/today")])
  if (!checkGuards(repository.responsesOK, { config: () => config.ok, today: () => today.ok })) throw denied()
  const [settings, usage] = await Promise.all([
    config.json<HarnessSettings>(), today.json<{ date: string; admittedUSD: number; historicalUsageUnreconciled: boolean }>(),
  ])
  if (!checkGuards(repository.usage, {
    reconciled: () => usage.historicalUsageUnreconciled === false,
    current: () => usage.date === new Date().toISOString().slice(0, 10),
    budget: () => !(settings.dailyBudgetUSD > 0 && exceedsObjectiveBudget(usage.admittedUSD, settings.dailyBudgetUSD)),
    model: () => settings.model === "openai/" + channelModel,
    isolated: () => !internetPolicy(settings).length,
  })) throw denied()
  return settings
}

function hasCredentials<T>(facts: { owner: T | undefined; revision?: number }): facts is { owner: T; revision: number } {
  return checkGuards(repository.credential, { owner: () => !!facts.owner, revision: () => !!facts.revision })
}

async function authorizeTurn(env: Env, turn: RepositoryTurn, actor: AgentRef) {
  const { snapshot, intent, key, turnID } = turn
  const [{ scope, receipt }, identityOwner, settings] = await Promise.all([checkBinding(env, turn), ownerIdentity(env, actor), settingsFor(env, actor)])
  const credentials = { owner: identityOwner, revision: settings.onboarding.providerRevision }
  if (!hasCredentials(credentials)) throw denied()
  const { owner, revision } = credentials
  if (!await openAIKey(env, actor, revision)) throw denied()
  if (!turnPattern.test(turnID)) throw denied()
  // Conservative envelope for the bounded read/edit/finish loop across every
  // sibling. Settings still acquires one real hold for each actual attempt.
  const budget = { ...snapshot.budget, requestedUSD: providerBroker.requestedUSD() }
  if (providerBroker.budgetExceeded(budget.spentUSD, budget.reservedUSD, snapshot.parent.slots.length, snapshot.parent.budgetUSD)) throw denied()
  const result = await decideObjectiveAuthority({
    ...snapshot, budget, scope, subjectID: owner.hash, actor, now: Date.now(), intent,
  })
  if (!checkGuards(repository.decision, {
    allow: () => result.decision === "allow",
    fingerprint: () => !!result.fingerprint,
  })) throw denied()
  const identity = [key, turnID, receipt.bindingID, result.fingerprint, revision, settings.version, channelModel]
  return { actor, revision, key, receipt, generation: turn.generation, fingerprint: await sha256Hex(JSON.stringify(identity)), permissions: settings.permissions }
}

export async function repositoryAuthority(host: RepositoryHost) {
  const turn = await host.current()
  const actor = parseConversationKey(turn?.key)
  if (!turn || !actor) throw denied()
  return authorizeTurn(host.env, turn, actor)
}
