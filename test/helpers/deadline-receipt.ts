import { expect } from "vitest"

/** Only the bounded, non-enforcing preview may appear; private clock fields never do. */
export function expectReceiptPreview(path: string, turnID: string | undefined, body: string) {
  const keys = [
    "activeElapsedMs", "asOfMs", "due", "enforced", "remainingActiveMs",
    "remainingMs", "remainingWallMs", "stopReason", "wallElapsedMs",
  ]
  if (path === "state" || path === "debug") {
    const preview = (JSON.parse(body) as { turnObservation?: { deadlinePreview?: Record<string, unknown> } }).turnObservation?.deadlinePreview
    expect(preview).toBeDefined()
    expect(preview?.enforced).toBe(false)
    expect(Object.keys(preview ?? {}).sort()).toEqual(keys)
    return
  }
  // Work shows the same bounded preview; the private clock stays absent.
  if (path === "turns" || path === "turns/" + turnID) {
    const preview = (JSON.parse(body) as { deadline?: Record<string, unknown> }).deadline
    expect(preview).toBeDefined()
    expect(preview?.enforced).toBe(false)
    expect(Object.keys(preview ?? {}).sort()).toEqual(keys)
    return
  }
  expect(body).not.toContain("deadlinePreview")
  expect(body).not.toContain('"deadline"')
}
