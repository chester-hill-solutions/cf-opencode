import { runtimeCache } from "./helpers/runtime-cache"
import { env, runInDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { providerAccountKey } from "../src/agent-provider-store"
import { assertWarmInternet, internetChanged } from "../src/conversation/internet"
import { internetPolicy, type InternetPolicy } from "../src/internet-policy"
import { defaultSettings } from "../src/settings"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"
import { interceptWorkspaceRequest, policyHash, workspaceSettings } from "../src/workspace-egress"

const off: InternetPolicy = { mode: "off", hosts: [] }
const on: InternetPolicy = { mode: "on", hosts: [] }
const filtered: InternetPolicy = { mode: "filtered", hosts: ["api\\.example\\.org"] }

async function fixture(internetBounds: InternetPolicy, account = false) {
  const agent = { tenantID: "egress", agentID: crypto.randomUUID() }
  const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))
  const update = (bounds: InternetPolicy, expectedVersion: number) => settings().fetch("https://settings/agent-internet", {
    method: "PUT", body: JSON.stringify({ internetBounds: bounds, expectedVersion }),
  })
  expect((await update(internetBounds, 1)).ok).toBe(true)
  const key = account ? providerAccountKey(agent) : conversationKey(agent, "network-test")
  const current = await workspaceSettings(settings())
  const scope = { agent, policyHash: await policyHash(internetPolicy(current)) }
  return { key, scope, current, update, conversation: env.CONVERSATION.getByName(key) }
}

interface Boot {
  startOptions(): ContainerStartupOptions
  startBoundContainer(container: object): Promise<boolean>
}

async function startup(mode: InternetPolicy, options: { account?: boolean; unsupported?: boolean; snapshot?: boolean; stale?: boolean; browser?: "required" | "optional" } = {}) {
  const { conversation, update, current } = await fixture(mode, options.account)
  return runInDurableObject(conversation, async (instance, ctx) => {
    const events: string[] = []
    const starts: ContainerStartupOptions[] = []
    let handler: Fetcher | undefined
    const container = {
      running: false,
      images: { base: "image" },
      async inspect() { return null },
      async setInactivityTimeout() {},
      async interceptAllOutboundHttp(binding: Fetcher) { events.push("http"); handler = binding },
      async interceptOutboundHttps(host: string, binding: Fetcher) {
        if (options.unsupported) throw new Error("HTTPS not supported")
        if (binding !== handler) throw new Error("unexpected intercept")
        events.push("https:" + host)
      },
      start(args: ContainerStartupOptions) {
        starts.push(args)
        events.push(args.containerSnapshot ? "restore" : "image")
        if (options.stale && args.containerSnapshot) throw new Error("stale snapshot")
      },
    }
    Object.defineProperty(ctx, "container", { configurable: true, value: container })
    if (options.snapshot) await ctx.storage.put("snapshot", { id: "before-restrictions", size: 1 })
    const boot = instance as unknown as Boot
    if (options.browser) {
      const original = boot.startOptions.bind(boot)
      boot.startOptions = () => ({ ...original(), env: {
        CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_REQUIRED: options.browser === "required" ? "1" : "0",
        CRAB_BROWSER_MCP: "/browser", CRAB_BROWSER_TCP_TOKEN: "fixture", CRAB_BROWSER_ACCESS_CLIENT_SECRET: "synthetic",
        CONTROL_TOKEN: "preserved",
      } })
    }
    const failure = await boot.startBoundContainer(container).then(() => null, (error: Error) => error.message)
    const denied = await handler?.fetch("https://blocked.example.org/")
    if (!options.unsupported) return { starts, events, failure, denied: denied?.status }
    // An interceptor installed before a failed start can outlive that attempt.
    // Off must not forward even a formerly allowed origin through the stale binding.
    const changed = await update(off, current.version)
    if (!changed.ok) throw new Error("policy update failed")
    const stale = await handler?.fetch("https://api.example.org/")
    await boot.startBoundContainer(container)
    return { starts, events, failure, denied: stale?.status }
  })
}

describe("native Internet enforcement", () => {
  it("keeps unrestricted startups and the dedicated provider discovery runtime unchanged", async () => {
    for (const result of [await startup(on), await startup(off, { account: true })]) {
      expect(result.events).toEqual(["image"])
      expect(result.starts[0]?.enableInternet).toBe(true)
      expect(result.starts[0]?.entrypoint).toBeUndefined()
    }
  })

  it("withholds external Chromium and its secrets on restricted starts", async () => {
    expect((await startup(on, { browser: "optional" })).starts[0]?.env?.CRAB_BROWSER_MCP).toBe("/browser")
    for (const policy of [off, filtered]) {
      for (const snapshot of [true, false]) {
        const { starts } = await startup(policy, { snapshot, browser: "optional" })
        expect(starts[0]?.env).toEqual({ CONTROL_TOKEN: "preserved" })
      }
      const blocked = await startup(policy, { browser: "required" })
      expect(blocked.failure).toContain("required Crab browser")
      expect(blocked.starts).toHaveLength(0)
    }
  })

  it("starts offline without authorizing any host on images and snapshots", async () => {
    for (const snapshot of [false, true]) {
      const result = await startup(off, { snapshot })
      expect(result.failure).toBeNull()
      expect(result.events).toEqual([snapshot ? "restore" : "image"])
      expect(result.starts[0]).toMatchObject({ enableInternet: false, labels: { "internet-policy": await policyHash([off]) } })
    }
  })

  it("uses the real loopback handler and registers both intercepts before restore or fallback", async () => {
    const result = await startup(filtered, { snapshot: true, stale: true })
    expect(result.failure).toBeNull()
    expect(result.events).toEqual(["http", "https:*", "restore", "http", "https:*", "image"])
    expect(result.denied).toBe(403)
    for (const start of result.starts) {
      expect(start.enableInternet).toBe(false)
      expect(start.entrypoint?.join(" ")).toContain("cloudflare-containers-ca.crt")
      expect(start.labels?.["internet-policy"]).toBe(await policyHash([filtered]))
    }
  })

  it("never tries an unfiltered start when HTTPS registration fails", async () => {
    const result = await startup(filtered, { unsupported: true, snapshot: true })
    expect(result.failure).toBe("HTTPS not supported")
    expect(result.events).toEqual(["http", "restore"])
    expect(result.denied).toBe(403)
    expect(result.starts).toHaveLength(1)
    expect(result.starts[0]).toMatchObject({ enableInternet: false, labels: { "internet-policy": await policyHash([off]) } })
  })

  it("blocks warm use and a new admission on an unlabelled runtime even at the same settings version", async () => {
    const { conversation, current } = await fixture(off)
    const calls = await runInDurableObject(conversation, async (instance, ctx) => {
      const events: string[] = []
      const container = {
        running: true, async inspect() { return { image: "image", labels: {} } },
        async setInactivityTimeout() {}, async destroy() { events.push("destroy") },
      }
      Object.defineProperty(ctx, "container", { configurable: true, value: container })
      await ctx.storage.put("state", { phase: "admitting", seen: [], pending: {}, settingsVersion: current.version,
        budgetReservation: { reservationID: "waiting", dispatched: false } })
      const internal = instance as unknown as {
        readiness: { prepare(): Promise<unknown> }
        runtimeAccess: { useWarm(task: () => Promise<void>): Promise<void> }
        checkpoints: { captureOwned(): Promise<boolean> }
      }
      internal.checkpoints.captureOwned = async () => { events.push("checkpoint"); return false }
      runtimeCache(instance).markVerified({ fetch: async () => new Response() }, "unrestricted", true)
      await expect(internal.runtimeAccess.useWarm(async () => { events.push("use") })).rejects.toThrow("Restart required")
      await expect(internal.readiness.prepare()).rejects.toThrow("checkpoint failed")
      await ctx.storage.deleteAlarm()
      return events
    })
    expect(calls).toEqual(["checkpoint"])
  })

  it("refuses external transports, detects warm policy mismatches and validates matching labels", async () => {
    const { key, current, scope } = await fixture(filtered)
    const labels: Record<string, string> = {}
    const container = { running: true, inspect: async () => ({ image: "image", labels }) }
    const platform = { transportEnabled: () => false, container: () => container }
    const workspace = { key, settings: async () => current, platform }
    await expect(assertWarmInternet(workspace)).rejects.toThrow("Restart required")
    labels["internet-policy"] = scope.policyHash
    await expect(assertWarmInternet(workspace)).resolves.toBeUndefined()
    expect(await internetChanged(key, defaultSettings({}), platform)).toBe(true)
    await expect(internetChanged(key, current, { ...platform, transportEnabled: () => true })).rejects.toThrow("native")
    await expect(internetChanged(key, current, { ...platform, container: () => undefined })).rejects.toThrow("native")
  })
})

describe("intercepted workspace requests", () => {
  it("forwards only the allowed host using a fresh request with manual redirects and no routing overrides", async () => {
    const { scope } = await fixture(filtered)
    const request = new Request("https://API.Example.org:443/data", {
      method: "POST", body: "payload", redirect: "follow",
      headers: {
        "x-forwarded-host": "elsewhere.org", "cf-worker": "test", "x-real-ip": "127.0.0.1", authorization: "Bearer fixture",
        "x-original-url": "/other", "x-rewrite-url": "/private", "proxy-test": "discard", "via-extra": "keep",
      },
    })
    const calls: string[] = []
    const result = await interceptWorkspaceRequest(request, scope, env, async outbound => {
      calls.push(outbound.url)
      expect(outbound.redirect).toBe("manual")
      expect(outbound.headers.get("x-forwarded-host")).toBeNull()
      expect(outbound.headers.get("cf-worker")).toBeNull()
      expect(outbound.headers.get("x-real-ip")).toBeNull()
      expect(outbound.headers.get("x-original-url")).toBeNull()
      expect(outbound.headers.get("x-rewrite-url")).toBeNull()
      expect(outbound.headers.get("proxy-test")).toBeNull()
      expect(outbound.headers.get("via-extra")).toBe("keep")
      expect(outbound.headers.get("authorization")).toBe("Bearer fixture")
      expect(await outbound.text()).toBe("payload")
      return Response.redirect("https://blocked.example.org/", 307)
    })
    expect(result.status).toBe(307)
    expect(calls).toEqual(["https://api.example.org/data"])
    expect((await interceptWorkspaceRequest(new Request(result.headers.get("location") ?? ""), scope, env, async outbound => {
      calls.push(outbound.url)
      return new Response()
    })).status).toBe(403)
    expect(calls).toHaveLength(1)
  })

  it("blocks disallowed and private destinations, overrides, tunnels and stale scopes before any fetch", async () => {
    const { update, current, scope } = await fixture({ mode: "filtered", hosts: [".*"] })
    let calls = 0
    const probe = (request: Request) => interceptWorkspaceRequest(request, scope, env, async () => { calls++; return new Response() })
    const allowed = "https://api.example.org"
    const blocked = ["http://localhost", "http://169.254.169.254", "http://[::1]", allowed + ":8443", "http://metadata.google.internal"]
    for (const url of blocked) expect((await probe(new Request(url))).status).toBe(403)
    for (const headers of [new Headers({ host: "other.example.org" }), new Headers({ upgrade: "websocket" })]) {
      expect((await probe(new Request(allowed, { headers }))).status).toBe(403)
    }
    expect((await update(on, current.version)).ok).toBe(true)
    expect((await probe(new Request(allowed))).status).toBe(403)
    expect(calls).toBe(0)
  })
})
