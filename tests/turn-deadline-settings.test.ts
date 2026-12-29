import { describe, expect, test } from "bun:test"
import { defaultSettings, normalizeSettings, validateSettings } from "../src/settings"
import { parseTurnDeadlineOverrides, resolveTurnDeadline } from "../src/turn-deadline"
import { parseWorkOrder } from "../src/work-order"

const minute = 60_000
const base = defaultSettings({})
const admin = { enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute }
const defaults = { warnAfterMs: 20 * minute, steerAfterMs: 30 * minute, stopAfterMs: 40 * minute, wallAfterMs: 90 * minute }

function accepted(input: unknown, current = base) {
  const result = validateSettings(input, current)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

function rejected(input: unknown, current = base): string {
  const result = validateSettings(input, current)
  if (result.ok) throw new Error("expected rejection")
  return result.error
}

describe("turn deadline settings", () => {
  test("defaults to observation-only and preserves absence across saves", () => {
    expect(base.turnDeadline).toBeUndefined()
    expect(resolveTurnDeadline(base.turnDeadline)).toBeNull()
    const saved = accepted({ pollSeconds: 4 })
    expect(saved).not.toHaveProperty("turnDeadline")
    expect(saved).not.toHaveProperty("turnDeadlineAgent")
  })

  test("reuses the 20/30/40 minute defaults within explicit administrator caps", () => {
    const value = accepted({ turnDeadline: admin })
    expect(value.turnDeadline).toEqual(admin)
    expect(resolveTurnDeadline(value.turnDeadline)).toEqual(defaults)
    const saved = { ...base, turnDeadline: value.turnDeadline }
    const unrelated = validateSettings({ streaming: false }, saved)
    expect(unrelated.ok).toBe(true)
    if (unrelated.ok) expect(unrelated.value.turnDeadline).toEqual(admin)
  })

  test("accepts operator thresholds and an agent override inside the caps", () => {
    const value = accepted({
      turnDeadline: { ...admin, warnAfterMs: 15 * minute, steerAfterMs: 28 * minute },
      turnDeadlineAgent: { warnAfterMs: 10 * minute, stopAfterMs: 35 * minute },
    })
    expect(resolveTurnDeadline(value.turnDeadline, value.turnDeadlineAgent)).toEqual({
      warnAfterMs: 10 * minute, steerAfterMs: 28 * minute, stopAfterMs: 35 * minute, wallAfterMs: 90 * minute,
    })
    const optOut = accepted({ turnDeadlineAgent: { warnAfterMs: null, steerAfterMs: null } }, value)
    expect(resolveTurnDeadline(optOut.turnDeadline, optOut.turnDeadlineAgent)).toEqual({
      warnAfterMs: null, steerAfterMs: null, stopAfterMs: 40 * minute, wallAfterMs: 90 * minute,
    })
    const cleared = accepted({ turnDeadlineAgent: null }, value)
    expect(cleared).not.toHaveProperty("turnDeadlineAgent")
  })

  test("rejects missing caps, invalid ordering and cap breaches", () => {
    expect(rejected({ turnDeadline: { enabled: true, maxWallMs: 90 * minute } })).toContain("maxActiveMs")
    expect(rejected({ turnDeadline: { enabled: true, maxActiveMs: 60 * minute } })).toContain("maxWallMs")
    expect(rejected({ turnDeadline: { ...admin, stopAfterMs: 30 * minute, steerAfterMs: 35 * minute } })).toContain("steerAfterMs")
    expect(rejected({ turnDeadline: { ...admin, warnAfterMs: 30 * minute } })).toContain("warnAfterMs")
    expect(rejected({ turnDeadline: admin, turnDeadlineAgent: { stopAfterMs: 61 * minute } })).toContain("stopAfterMs")
    expect(rejected({ turnDeadline: admin, turnDeadlineAgent: { wallAfterMs: 91 * minute } })).toContain("wallAfterMs")
    expect(rejected({ turnDeadline: admin, turnDeadlineAgent: { steerAfterMs: 40 * minute, stopAfterMs: 40 * minute } })).toContain("steerAfterMs")
    expect(rejected({ turnDeadline: { ...admin, maxActiveMs: defaults.stopAfterMs - 1 } })).toContain("stopAfterMs")
  })

  test("rejects unknown, spending, extension and control fields", () => {
    for (const extra of [
      { spendLimitUSD: 1 }, { maxSpendUSD: 1 }, { extensionMs: 15 * minute },
      { grantedExtensionMs: 15 * minute }, { [Symbol("extensionMs")]: 15 * minute },
    ]) {
      expect(rejected({ turnDeadline: { ...admin, ...extra } })).toMatch(/unknown field/)
    }
    for (const extra of [
      { enabled: true }, { maxActiveMs: 1 }, { maxWallMs: 1 }, { spendLimitUSD: 0 },
      { maxSpendUSD: 1 }, { extensionMs: 15 * minute }, { grantedExtensionMs: 15 * minute },
    ]) {
      expect(rejected({ turnDeadline: admin, turnDeadlineAgent: extra })).toContain("unknown field")
    }
    for (const value of [[], null, "enabled", 1, { enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute, warnAfterMs: "soon" }]) {
      expect(rejected({ turnDeadline: value })).toContain("turnDeadline")
    }
  })

  test("rejects caps or resolved deadlines beyond the usable clock range", () => {
    for (const extra of [
      { maxWallMs: 8_640_000_000_000_000 },
      { maxActiveMs: 8_640_000_000_000_000 },
    ]) {
      const error = rejected({ turnDeadline: { ...admin, ...extra } })
      expect(error).toContain(Object.hasOwn(extra, "maxWallMs") ? "maxWallMs" : "maxActiveMs")
      expect(error).toContain("usable clock range")
    }
    for (const extra of [
      { wallAfterMs: 8_640_000_000_000_000 },
      { stopAfterMs: 8_640_000_000_000_000 },
    ]) {
      const error = rejected({
        turnDeadline: { enabled: true, maxActiveMs: 8_640_000_000_000_000 / 2, maxWallMs: 8_640_000_000_000_000 / 2 },
        turnDeadlineAgent: extra,
      })
      expect(error).toContain(Object.hasOwn(extra, "wallAfterMs") ? "wallAfterMs" : "stopAfterMs")
    }
  })

  test("requires complete enabled admin limits before validating overrides", () => {
    for (const malformed of [
      undefined, null, { enabled: false, maxActiveMs: 60 * minute, maxWallMs: 90 * minute },
      { enabled: true, maxActiveMs: 60 * minute }, { enabled: true, maxWallMs: 90 * minute },
      { enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute, extra: 1 },
    ]) {
      expect(() => parseTurnDeadlineOverrides({ stopAfterMs: 35 * minute }, malformed)).toThrow(RangeError)
    }
    const corrupted = { ...base, turnDeadline: { enabled: true, maxActiveMs: 60 * minute } }
    expect(rejected({ turnDeadlineAgent: { stopAfterMs: 61 * minute } }, corrupted)).toContain("maxWallMs")
  })

  test("keeps agent overrides inactive and invalid below disabled or missing authority", () => {
    expect(rejected({ turnDeadlineAgent: { warnAfterMs: null } })).toContain("must be enabled")
    expect(rejected({ turnDeadline: { enabled: false }, turnDeadlineAgent: { warnAfterMs: null } })).toContain("must be enabled")
    const disabled = accepted({ turnDeadline: { enabled: false } })
    expect(disabled.turnDeadline).toEqual({ enabled: false })
    expect(resolveTurnDeadline(disabled.turnDeadline)).toBeNull()
    const configured = accepted({ turnDeadline: admin, turnDeadlineAgent: { stopAfterMs: 35 * minute } })
    const optOut = accepted({ turnDeadline: { enabled: false } }, configured)
    expect(optOut.turnDeadline).toEqual({ enabled: false })
    expect(resolveTurnDeadline(optOut.turnDeadline, optOut.turnDeadlineAgent)).toBeNull()
    expect(rejected({ turnDeadline: { ...admin, maxActiveMs: 34 * minute, maxWallMs: 90 * minute } }, configured))
      .toContain("stopAfterMs")
  })

  test("keeps a retained agent deadline dormant across a cap reduction and revalidates it on enable", () => {
    const wide = { enabled: true, maxActiveMs: 90 * minute, maxWallMs: 120 * minute }
    const disabled = { ...wide, enabled: false, maxActiveMs: 45 * minute }
    const override = { stopAfterMs: 60 * minute }
    const configured = accepted({ turnDeadline: wide, turnDeadlineAgent: override })
    const saved = accepted({ turnDeadline: disabled }, configured)
    const loaded = normalizeSettings(saved, base)
    expect(loaded).toMatchObject({ turnDeadline: disabled, turnDeadlineAgent: override })
    expect(resolveTurnDeadline(loaded.turnDeadline, loaded.turnDeadlineAgent)).toBeNull()

    const narrow = { ...disabled, enabled: true }
    expect(rejected({ turnDeadline: narrow }, loaded)).toContain("turnDeadlineAgent: stopAfterMs")
    expect(() => resolveTurnDeadline(narrow, override)).toThrow("stopAfterMs exceeds the admin limit")
    const restored = accepted({ turnDeadline: wide }, loaded)
    expect(resolveTurnDeadline(restored.turnDeadline, restored.turnDeadlineAgent)?.stopAfterMs).toBe(60 * minute)
  })

  test("still validates malformed fields while a retained agent deadline is dormant", () => {
    const disabled = { ...admin, enabled: false }
    expect(() => resolveTurnDeadline({ ...disabled, maxActiveMs: 0 })).toThrow("maxActiveMs")
    expect(() => resolveTurnDeadline(disabled, { stopAfterMs: 0 })).toThrow("stopAfterMs")
    expect(() => resolveTurnDeadline(disabled, { enabled: true })).toThrow("unknown field")
    expect(() => resolveTurnDeadline(disabled, undefined, { wallAfterMs: "later" })).toThrow("wallAfterMs")
  })

  test("normalizes persisted policy records and rejects raw invalid override shapes", () => {
    const stored = { ...base, turnDeadline: admin, turnDeadlineAgent: { steerAfterMs: null } }
    expect(normalizeSettings(stored, base)).toMatchObject({
      turnDeadline: admin, turnDeadlineAgent: { steerAfterMs: null },
    })
    for (const invalid of [null, [], "override", 1, { warnAfterMs: 0 }, { steerAfterMs: NaN }, { wallAfterMs: "10" }, { extensionMs: 1 }]) {
      expect(() => parseTurnDeadlineOverrides(invalid, admin)).toThrow(RangeError)
    }
    expect(parseTurnDeadlineOverrides({ stopAfterMs: 35 * minute }, admin)).toEqual({ stopAfterMs: 35 * minute })
  })

  test("work orders still refuse deadline, spending and control fields", () => {
    for (const extra of [{ deadline: { stopAfterMs: 10 * minute } }, { spendLimitUSD: 1 }, { extensionMs: minute }]) {
      expect(parseWorkOrder({ context: "keep", ...extra }, "goal")).toEqual({ error: "invalid_work_order" })
    }
  })
})
