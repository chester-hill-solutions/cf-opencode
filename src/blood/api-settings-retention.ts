import { callOut, jsonForBlood, wasm, writePair } from "./runtime.js"

interface DayScan {
  prefix: string
  protectReserved?: boolean
}

export const dayScans: readonly DayScan[] = JSON.parse(callOut(wasm.settings_retention_scans))

export function oauthDeadline(now: number) {
  return wasm.settings_oauth_deadline(now)
}

export function validOAuthExpiry(expires: unknown) {
  return typeof expires === "number" && wasm.settings_oauth_expiry(expires - Date.now()) === 1
}

function classify(day: string, cutoff: string, source: boolean) {
  const pair = writePair(day, cutoff)
  return wasm.settings_retention_date(pair.firstPointer, pair.firstLength,
    pair.secondPointer, pair.secondLength, Number(source))
}

export function retention(now: number) {
  const cutoffMs = wasm.settings_retention_cutoff(now)
  const cutoff = new Date(cutoffMs).toISOString().slice(0, 10)
  // Listed keys are ordered by date. Cache only a day decision within this
  // pass, never a row's reserved flag or a source getter.
  let lastDay: string | undefined
  let old = false

  function removeDay(scan: DayScan, key: string, row: { reserved?: boolean } | undefined) {
    const day = key.slice(scan.prefix.length, scan.prefix.length + 10)
    if (day !== lastDay) {
      old = classify(day, cutoff, false) === 2
      lastDay = day
    }
    return old && !(scan.protectReserved && row?.reserved === true)
  }

  function removeSource(row: { date: string } | undefined) {
    const first = row?.date
    // Match the old JSON validator's toJSON/throw behavior for malformed
    // fields without sending objects or other stored metadata to Wasm.
    const date: unknown = typeof first === "string" ? first : JSON.parse(jsonForBlood(first))
    if (typeof date !== "string") return false
    const decision = classify(date, cutoff, true)
    if (!decision || !row) return false
    const second = row.date
    // Keep native relational coercion for getters that change after validation.
    return second === date ? decision === 2 : second < cutoff
  }

  function removeOAuth(expires: unknown) {
    return typeof expires === "number" && wasm.settings_oauth_expiry(expires - now) === -1
  }

  return { cutoffMs, removeDay, removeSource, removeOAuth }
}
