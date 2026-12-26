import { Alert, AlertDescription, AlertTitle, LinkButton } from "@aboiteau/ui"
import { connectionMessage, money } from "./display"
import type { Overview, Usage } from "./data"

function usageOvershoot(usage: Usage): string {
  const value = usage.exposure?.overshootUSD
  return value === undefined || value === null ? "Not measured" : money(value)
}

function usageUnknownCount(usage: Usage): number {
  return usage.exposure?.unknown.acknowledgedCount ?? usage.unknownReconciliationCount ?? 0
}

function usageExposureNote(usage: Usage): string {
  const defaultLabel = "Daily admission gate: gates new turns and authorized calls. It is not a provider spending cap; running or unpriced usage can exceed it."
  const exposure = usage.exposure
  if (!exposure) return defaultLabel + " Overshoot is not measured for usage without exposure metadata."
  const live = exposure.exposureStatus === "live"
  const status = live ? "" : " Exposure status unavailable; showing daily totals only."
  const overshoot = live
    ? (exposure.overshootUSD === null ? " No settled source recorded a hold, so overshoot is not measured." : "")
    : " Overshoot is unavailable while exposure status is unavailable."
  return exposure.guarantee.label + ` Price catalog ${exposure.catalogVersion}.` + status + overshoot
}

function reservedDisplay(usage: Usage): { label: string; amountUSD: number } {
  if (usage.exposure?.exposureStatus === "live") {
    return { label: "Reserved (worst-case holds)", amountUSD: usage.exposure.worstCaseReservedUSD }
  }
  return { label: "Reserved (daily hold total)", amountUSD: usage.reservedUSD }
}

function UsageGrid({ usage }: { usage: Usage }) {
  return (
    <dl className="usage-grid">
      <div>
        <dt>Reported spend (actual)</dt>
        <dd>{money(usage.costUSD)}</dd>
      </div>
      <div>
        <dt>{reservedDisplay(usage).label}</dt>
        <dd>{money(reservedDisplay(usage).amountUSD)}</dd>
      </div>
      <div>
        <dt>Admitted total</dt>
        <dd>{money(usage.admittedUSD)}</dd>
      </div>
      <div>
        <dt>Daily admission budget</dt>
        <dd>{usage.budgetUSD === 0 ? "No limit" : money(usage.budgetUSD)}</dd>
      </div>
      <div>
        <dt>Overshoot above holds</dt>
        <dd>{usageOvershoot(usage)}</dd>
      </div>
      <div>
        <dt>Unknown reconciliation receipts</dt>
        <dd>{usageUnknownCount(usage)}</dd>
      </div>
    </dl>
  )
}

export function UsageSection({ data }: { data: Overview }) {
  const usage = data.usage.kind === "ready" ? data.usage.data : null
  return (
    <section className="overview-section" aria-labelledby="usage-heading">
      <div className="overview-section-heading">
        <div>
          <h2 id="usage-heading">Today’s reported usage</h2>
        </div>
        <LinkButton href="/settings/#permissions" variant="outline">
          Review limits
        </LinkButton>
      </div>
      {data.usage.kind === "error" ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>Usage unavailable</AlertTitle>
          <AlertDescription>{connectionMessage(data.usage.message)}</AlertDescription>
        </Alert>
      ) : (
        usage && (
          <>
            <p className="section-description">{usage.date} · UTC day · All amounts in USD</p>
            <UsageGrid usage={usage} />
            <p className="connection-note">{usageExposureNote(usage)}</p>
            {usage.historicalUsageUnreconciled && (
              <Alert className="setup-notice" role="status">
                <AlertTitle>Some usage remains unreconciled</AlertTitle>
                <AlertDescription>
                  Reported totals may be incomplete. Unknown costs are not zero.
                  {usage.unknownReconciliationCount
                    ? ` ${usage.unknownReconciliationCount} unknown reconciliation receipt(s) recorded.`
                    : ""}
                </AlertDescription>
              </Alert>
            )}
          </>
        )
      )}
    </section>
  )
}
