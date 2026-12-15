import type { Env } from "./env"
import { quotaRefusalResponse, quotaUnavailableResponse } from "./tenancy-quota"
import { asQuotaDatabase, reserveQuotaStorageWrite, revertQuotaStorageWrite } from "./tenancy-quota-integration"
import { seedAgent } from "./vault"
import { accountStateKey } from "./tenancy"

export interface SeedStorageReservation {
  response?: Response
  revert?: () => Promise<void>
}

/** Reserve tenant seed storage before the onboarding snapshot R2 put. */
export async function reserveOnboardingSeed(env: Env, objectKey: string, bytes: number): Promise<SeedStorageReservation> {
  const db = asQuotaDatabase(env.TENANCY)
  if (!db) return {}
  const seed = seedAgent(env, "onboarding")
  const registered = await db.prepare("SELECT id FROM agents WHERE id = ?1 AND tenant_id = ?2")
    .bind(seed.agentID, seed.tenantID).first<{ id: string }>()
  if (!registered) return {}
  const reservation = await reserveQuotaStorageWrite(db, {
    tenantID: seed.tenantID, agentID: seed.agentID, objectKey, bytes,
  })
  if (reservation.kind === "refused") return { response: quotaRefusalResponse(reservation.refusal) }
  if (reservation.kind === "unavailable") return { response: quotaUnavailableResponse() }
  if (reservation.kind !== "allowed") return {}
  return {
    revert: async () => {
      await revertQuotaStorageWrite(db, {
        tenantID: seed.tenantID, agentID: seed.agentID, objectKey, previous: reservation.previous,
      }).catch(() => undefined)
    },
  }
}

export { accountStateKey }