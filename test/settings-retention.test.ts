import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"

it("prunes expired rows and consumes OAuth state exactly once, including at expiry", async () => {
  const stub = env.SETTINGS.getByName("global")
  const now = Date.parse("2024-03-31T15:10:00Z")
  const original = new Date()
  vi.setSystemTime(new Date(now))
  const post = async (path: string, state?: string) => {
    const response = await stub.fetch(`https://settings/${path}`, {
      method: "POST", body: JSON.stringify({ state }),
    })
    return response.json()
  }
  try {
    await runInDurableObject(stub, async (_, state) => {
      await state.storage.deleteAll()
      await state.storage.put({
        "metric:2023-02-29:x": 1,
        "alert:2024-03-01:x": 1,
        "alertMark:2024-02-29:x": 1,
        "usage:2024-02-29:x": { reserved: true },
        "usage-source:bad": { date: "2023-02-29" },
        "usage-source:old": { date: "2024-02-29" },
        "oauth:old": now - 1, "oauth:equal": now, "oauth:bad": "old",
      })
    })
    expect(await post("oauth-state")).toEqual({ error: "state is required" })
    expect(await post("oauth-state/consume", "")).toEqual({ error: "state is required" })
    expect(await post("oauth-state", "fresh")).toEqual({ ok: true })
    expect(await post("alerts/check")).toMatchObject({ pruned: 4 })
    const rows = await runInDurableObject(stub, async (_, state) => Object.fromEntries(await state.storage.list()))
    expect(rows).toMatchObject({
      "alert:2024-03-01:x": 1, "usage:2024-02-29:x": { reserved: true },
      "usage-source:bad": { date: "2023-02-29" },
      "oauth:equal": now, "oauth:bad": "old", "oauth:fresh": now + 600000,
    })
    expect(await post("oauth-state/consume", "equal")).toEqual({ valid: false })
    expect(await post("oauth-state/consume", "fresh")).toEqual({ valid: true })
    expect(await post("oauth-state/consume", "fresh")).toEqual({ valid: false })
    expect(await runInDurableObject(stub, async (_, state) => state.storage.get("oauth:equal"))).toBeUndefined()
  } finally {
    vi.setSystemTime(original)
  }
})
