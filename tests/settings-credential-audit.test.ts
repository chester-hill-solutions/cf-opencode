import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type { CredentialAuditEvent } from "../src/credential-broker"
import { recentCredentialAudit, recordCredentialAudit, type CredentialAuditStorage } from "../src/settings-credential-audit"

const BASE = 1_800_000_000_000

function fakeStorage() {
  const rows = new Map<string, unknown>()
  const storage: CredentialAuditStorage = {
    put: async (key, value) => { rows.set(key, value) },
    list: async <T>(options: { prefix: string; limit?: number; reverse?: boolean }) => {
      const keys = [...rows.keys()].filter((key) => key.startsWith(options.prefix)).sort()
      const ordered = options.reverse ? keys.reverse() : keys
      const limited = ordered.slice(0, options.limit ?? ordered.length)
      return new Map(limited.map((key) => [key, rows.get(key) as T] as const))
    },
    delete: async (key) => rows.delete(key),
  }
  return { rows, storage }
}

function event(index: number): CredentialAuditEvent {
  return {
    at: new Date(BASE + index).toISOString(),
    provider: "resend",
    method: "GET",
    path: "/domains",
    status: 200,
    durationMs: index,
    outcome: "ok",
  }
}

afterEach(() => setSystemTime())

describe("settings credential audit", () => {
  test("keeps the newest records first", async () => {
    const { storage } = fakeStorage()
    setSystemTime(new Date(BASE))
    await recordCredentialAudit(storage, event(1))
    setSystemTime(new Date(BASE + 1))
    await recordCredentialAudit(storage, event(2))
    const recent = await recentCredentialAudit(storage, 10)
    expect(recent).toEqual([event(2), event(1)])
  })

  test("prunes beyond the cap", async () => {
    const { rows, storage } = fakeStorage()
    for (let index = 0; index < 205; index += 1) {
      setSystemTime(new Date(BASE + index))
      await recordCredentialAudit(storage, event(index))
    }
    expect(rows.size).toBe(200)
    const recent = await recentCredentialAudit(storage, 1)
    expect(recent).toEqual([event(204)])
  })
})
