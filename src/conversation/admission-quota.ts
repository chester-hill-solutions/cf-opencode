import { quotaBlockFromRefusal, type QuotaRefusal } from "../tenancy-quota-contract"
import type { QueuedMessage } from "../state"
import { mutateConversation } from "./mutation"
import type { ConversationAdmissionsOptions } from "./admissions"

export interface QueuedQuotaHost {
  reschedule(queued: QueuedMessage, retryAt: number, updates: Partial<QueuedMessage>, reason: string): Promise<void>
  clearAdmitting(): void
}

export async function blockQueuedQuota(
  options: ConversationAdmissionsOptions,
  queued: QueuedMessage,
  refusal: QuotaRefusal,
  host: QueuedQuotaHost,
): Promise<void> {
  host.clearAdmitting()
  const blocked = quotaBlockFromRefusal(refusal, "blocked")
  const parsed = refusal.quota.retryAt ? Date.parse(refusal.quota.retryAt) : Number.NaN
  const retryAt = Math.max(Date.now() + 1000, Number.isFinite(parsed) ? parsed : Date.now() + 30_000)
  const notice = `quota exceeded: ${refusal.quota.limit}`
  await host.reschedule(queued, retryAt, { lastError: notice, blocked }, "queue-quota-retry")
  const turnID = queued.turnID
  if (turnID) {
    await mutateConversation(options, scope =>
      scope.store.transitionTurn(turnID, { blocked }).then(() => undefined)).catch(() => undefined)
  }
  await mutateConversation(options, scope => scope.store.patch({ blocked })).catch(() => undefined)
  void options.delivery.count("quota.blocked")
  void options.delivery.count(`quota.blocked.${refusal.quota.limit}`)
  if (queued.slack && queued.lastError !== notice) {
    await options.delivery.postChunked(
      queued.slack.channel,
      `⚠️ Queued message is blocked by the tenant quota (${refusal.quota.limit}). I'll re-evaluate it after the quota resets or is raised.`,
      queued.slack.replyTs,
    ).catch(() => {})
  }
}

export async function retryQueuedQuotaUnavailable(
  options: ConversationAdmissionsOptions,
  queued: QueuedMessage,
  reason: string,
  host: QueuedQuotaHost,
): Promise<void> {
  host.clearAdmitting()
  const retryAt = Date.now() + 30_000
  const message = "quota authority unavailable"
  if (queued.slack && queued.lastError !== message) {
    await options.delivery.postChunked(
      queued.slack.channel,
      "⚠️ Queued message is waiting for quota authority: " + reason + ".",
      queued.slack.replyTs,
    ).catch(() => {})
  }
  await host.reschedule(queued, retryAt, { lastError: message }, "queue-quota-retry")
}