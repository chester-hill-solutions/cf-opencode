export interface AlertCheckBody {
  metrics?: Record<string, number>
  spendUSD?: number
  budgetUSD?: number
  leases?: { cap: number; active: number }
}

/** The cron supplies the aggregate, but an operator POST may omit the body. */
export async function readAlertCheckBody(request: Request): Promise<AlertCheckBody> {
  const raw: unknown = await request.json().catch(() => undefined)
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as AlertCheckBody : {}
}
