export const money = (amount: number) =>
  new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(amount)

function rejectedToken(message: string): boolean {
  return /token (?:was )?rejected|unauthori[sz]ed|401/i.test(message)
}

export function connectionMessage(message: string): string {
  return rejectedToken(message) ? "Your session expired. Sign in again." : message
}
