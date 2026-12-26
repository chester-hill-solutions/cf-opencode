import { gitCloneEnvironment } from "../src/git-clone-env"
import { GIT_PROXY_TTL_MS } from "../src/git-egress"
import { expect, setSystemTime, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { startPortableAgentHost, type PortableAgentRuntimeContext } from "../scripts/portable-agent-host"
import { conversationKey } from "../src/tenancy"
import { providerDispatch } from "../scripts/standalone-session-recovery"

const PROVIDER_SECRET = "real-provider-secret"
const GIT_SECRET = "real-github-secret"

function restoreEnv(saved: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

test("portable agent host wires both loopback proxies and refuses an unbound conversation end to end", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-agent-host-"))
  const credentials = ["ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_UPSTREAM", "ABOITEAU_PROVIDER_MODEL",
    "ABOITEAU_GIT_CREDENTIAL", "OPENAI_API_KEY", "GITHUB_TOKEN", "GIT_PROXY_TOKEN"]
  const saved = Object.fromEntries(credentials.map(name => [name, process.env[name]]))
  process.env.ABOITEAU_PROVIDER_CREDENTIAL = PROVIDER_SECRET
  process.env.ABOITEAU_PROVIDER_UPSTREAM = "https://provider.example.test/v1/chat/completions"
  process.env.ABOITEAU_PROVIDER_MODEL = "real-model"
  process.env.ABOITEAU_GIT_CREDENTIAL = GIT_SECRET
  process.env.OPENAI_API_KEY = PROVIDER_SECRET
  process.env.GITHUB_TOKEN = GIT_SECRET
  process.env.GIT_PROXY_TOKEN = GIT_SECRET

  const realFetch = globalThis.fetch
  const upstreams: { providerAuth?: string; providerBody?: string; gitAuth?: string } = {}
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    if (request.url === "https://provider.example.test/v1/chat/completions") {
      upstreams.providerAuth = request.headers.get("authorization") ?? ""
      upstreams.providerBody = await request.text()
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\ndata: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    }
    if (request.url === "https://github.com/acme/repo.git/info/refs?service=git-upload-pack") {
      upstreams.gitAuth = request.headers.get("authorization") ?? ""
      return new Response("001e# service=git-upload-pack\n0000", {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      })
    }
    throw new Error("unexpected egress " + request.url)
  }) as typeof fetch

  let runtimeClosed = false
  let seen: PortableAgentRuntimeContext | undefined
  let providerStatus = 0, providerSSE = "", gitStatus = 0, gitBody = "", wrongGrant = 0
  try {
    await expect(startPortableAgentHost(root, { conversationID: "team-a:task-a" })).rejects.toThrow("Provider dispatch")
    const host = await startPortableAgentHost(root, {
      gitRepository: "acme/repo",
      async runtime(context) {
        seen = context
        const provider = Object.values(context.config.providers)[0]
        if (!provider) throw new Error("provider config missing")
        const base = provider.settings.baseURL
        expect(base).toBe(context.providerBase + "/v1")
        expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
        expect(context.gitBase).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        expect(provider.settings.apiKey).toMatch(/^prx_[0-9a-f]{64}$/)
        expect(context.gitToken).toMatch(/^gpx_[0-9a-f]{64}$/)
        expect(context.env.GIT_PROXY_TOKEN).toBe(context.gitToken)
        expect(context.env.GIT_PROXY_BASE_URL).toBe(context.gitBase)
        expect(context.env.OPENCODE_CONFIG).toBe(context.configPath)
        expect(context.env.OPENCODE_CONFIG_CONTENT).toBe(JSON.stringify(context.config))
        expect(statSync(context.configPath).mode & 0o777).toBe(0o600)
        expect(existsSync(context.configPath)).toBe(true)
        expect(readFileSync(context.configPath, "utf8")).not.toContain(PROVIDER_SECRET)
        expect(readFileSync(context.configPath, "utf8")).not.toContain(GIT_SECRET)
        for (const value of [PROVIDER_SECRET, GIT_SECRET]) {
          expect(JSON.stringify(context.env)).not.toContain(value)
          expect(JSON.stringify(context.config)).not.toContain(value)
          expect(context.configPath.startsWith(root)).toBe(false)
        }
        expect(process.env.ABOITEAU_PROVIDER_CREDENTIAL).toBeUndefined()
        expect(process.env.ABOITEAU_PROVIDER_UPSTREAM).toBeUndefined()
        expect(process.env.ABOITEAU_PROVIDER_MODEL).toBeUndefined()
        expect(process.env.ABOITEAU_GIT_CREDENTIAL).toBeUndefined()

        const models = await (await realFetch(base + "/models")).json() as { data: { id: string; object: string }[] }
        expect(models.data).toEqual([{ id: "portable", object: "model" }])
        const completion = await realFetch(base + "/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer " + provider.settings.apiKey, "content-type": "application/json" },
          body: JSON.stringify({ model: "portable", stream: true, messages: [{ role: "user", content: "hi" }] }),
        })
        providerStatus = completion.status
        expect(completion.headers.get("content-type")).toContain("text/event-stream")
        providerSSE = await completion.text()

        const gitURL = context.gitBase + "/acme/repo.git/info/refs?service=git-upload-pack"
        const gitToken = Buffer.from("x-access-token:" + context.gitToken).toString("base64")
        const git = await realFetch(gitURL, { headers: { authorization: "Basic " + gitToken } })
        gitStatus = git.status
        gitBody = await git.text()
        expect(git.headers.get("content-type")).toContain("application/x-git-upload-pack-advertisement")
        const refused = await realFetch(gitURL, {
          headers: { authorization: "Basic " + Buffer.from("x-access-token:" + GIT_SECRET).toString("base64") },
        })
        wrongGrant = refused.status
        expect(context.gitRepository).toBe("acme/repo")
        const crossRepository = await realFetch(context.gitBase + "/other/repo.git/info/refs?service=git-upload-pack", {
          headers: { authorization: "Basic " + Buffer.from("x-access-token:" + context.gitToken).toString("base64") },
        })
        expect(crossRepository.status).toBe(403)
        return { close: async () => { runtimeClosed = true } }
      },
    })
    expect(providerStatus).toBe(200)
    expect(providerSSE).toContain("data: [DONE]")
    expect(upstreams.providerAuth).toBe("Bearer " + PROVIDER_SECRET)
    expect(upstreams.providerBody).toContain("real-model")
    expect(upstreams.providerBody).toContain('"stream":true')
    expect(gitStatus).toBe(200)
    expect(gitBody).toContain("# service=git-upload-pack")
    expect(upstreams.gitAuth).toBe("Basic " + Buffer.from("x-access-token:" + GIT_SECRET).toString("base64"))
    expect(wrongGrant).toBe(401)
    for (const value of [PROVIDER_SECRET, GIT_SECRET]) {
      expect(JSON.stringify(host)).not.toContain(value)
      expect(JSON.stringify(seen)).not.toContain(value)
      expect(process.argv.join(" ")).not.toContain(value)
    }
    const providerBase = host.providerBase + "/v1/models"
    await host.close()
    await host.close()
    expect(runtimeClosed).toBe(true)
    expect(existsSync(host.configPath)).toBe(false)
    expect(existsSync(dirname(host.configPath))).toBe(false)
    await expect(realFetch(providerBase)).rejects.toThrow()
    await expect(realFetch(host.gitBase + "/acme/repo.git/info/refs?service=git-upload-pack")).rejects.toThrow()
  } finally {
    globalThis.fetch = realFetch
    restoreEnv(saved)
  }
})

test("portable agent host fails closed without provider or git credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-agent-host-missing-"))
  const configPath = join(root, "opencode.json")
  const credentials = ["ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_CREDENTIAL_FILE", "ABOITEAU_PROVIDER_UPSTREAM",
    "ABOITEAU_GIT_CREDENTIAL", "ABOITEAU_GIT_CREDENTIAL_FILE"]
  const saved = Object.fromEntries(credentials.map(name => [name, process.env[name]]))
  for (const name of credentials) delete process.env[name]
  try {
    await expect(startPortableAgentHost(root, { configPath })).rejects.toThrow(/provider credentials/)
    process.env.ABOITEAU_PROVIDER_CREDENTIAL = PROVIDER_SECRET
    process.env.ABOITEAU_PROVIDER_UPSTREAM = "https://provider.example.test/v1/chat/completions"
    await expect(startPortableAgentHost(root, { configPath })).rejects.toThrow(/git credentials/)
    expect(process.env.ABOITEAU_PROVIDER_CREDENTIAL).toBe(PROVIDER_SECRET)
    expect(existsSync(configPath)).toBe(false)
  } finally { restoreEnv(saved) }
})

test("portable agent host refuses an unmetered dispatch without direct provider fallback", async () => {
  const root = "."
  const conversationID = conversationKey({ tenantID: "first", agentID: "default" }, "unmetered")
  const credentials = ["ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_UPSTREAM", "ABOITEAU_PROVIDER_MODEL", "ABOITEAU_GIT_CREDENTIAL"]
  const saved = Object.fromEntries(credentials.map(name => [name, process.env[name]]))
  for (const name of credentials) delete process.env[name]
  process.env.ABOITEAU_PROVIDER_CREDENTIAL = PROVIDER_SECRET
  process.env.ABOITEAU_PROVIDER_UPSTREAM = "https://provider.example.test/v1/chat/completions"
  process.env.ABOITEAU_PROVIDER_MODEL = "synthetic-model"
  process.env.ABOITEAU_GIT_CREDENTIAL = GIT_SECRET
  const realFetch = globalThis.fetch
  let upstreamCalls = 0
  let meteringReads = 0
  let runtimeClosed = false
  const dispatch = providerDispatch(conversationID, 7, () => true, async () => {
    meteringReads++
    return false
  })
  dispatch.issued("session-a", "operation-a")
  expect(dispatch.current()).toBeUndefined()
  globalThis.fetch = (async (_request: Request) => {
    upstreamCalls++
    return new Response(null, { status: 403 })
  }) as typeof fetch
  try {
    await expect(startPortableAgentHost(root, { conversationID })).rejects.toThrow("Provider dispatch")
    dispatch.issued("session-a", "operation-a", "2026-12-20")
    const grant = dispatch.current()
    if (!grant) throw new Error("Expected a dated grant")
    const host = await startPortableAgentHost(root, {
      conversationID, providerDispatch: grant,
      async runtime(context) {
        const provider = Object.values(context.config.providers)[0]
        if (!provider) throw new Error("provider config missing")
        const response = await realFetch(provider.settings.baseURL + "/chat/completions", {
          method: "POST", headers: { authorization: "Bearer " + provider.settings.apiKey, "content-type": "application/json" },
          body: JSON.stringify({ model: "portable", messages: [{ role: "user", content: "synthetic" }] }),
        })
        // A refused final claim is masked as an upstream failure by the outer proxy.
        expect(response.status).toBe(502)
        return { close: async () => { runtimeClosed = true } }
      },
    })
    await host.close()
    expect(meteringReads).toBe(1)
    expect(upstreamCalls).toBe(0)
    expect(runtimeClosed).toBe(true)
  } finally {
    globalThis.fetch = realFetch
    restoreEnv(saved)
  }
})

test("portable agent host removes an explicit config and closes proxies when runtime start fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-agent-host-failure-"))
  const configPath = join(root, "opencode.json")
  writeFileSync(configPath, "old")
  const credentials = ["ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_UPSTREAM", "ABOITEAU_GIT_CREDENTIAL"]
  const saved = Object.fromEntries(credentials.map(name => [name, process.env[name]]))
  process.env.ABOITEAU_PROVIDER_CREDENTIAL = PROVIDER_SECRET
  process.env.ABOITEAU_PROVIDER_UPSTREAM = "https://provider.example.test/v1/chat/completions"
  process.env.ABOITEAU_GIT_CREDENTIAL = GIT_SECRET
  try {
    await expect(startPortableAgentHost(root, {
      configPath,
      runtime: () => { throw new Error("runtime refused") },
    })).rejects.toThrow("runtime refused")
    expect(existsSync(configPath)).toBe(false)
  } finally { restoreEnv(saved) }
})

async function readRefs(root: string, env: Record<string, string>, allowed: boolean) {
  const child = Bun.spawn(["git", "-c", "protocol.version=0", "ls-remote", "https://github.com/acme/repo.git"], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const [code, output, trace] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  for (const value of [GIT_SECRET, btoa("x-access-token:" + GIT_SECRET), PROVIDER_SECRET]) {
    expect(JSON.stringify([env, output, trace]).includes(value)).toBe(false)
  }
  expect(trace).toContain("127.0.0.1")
  expect(trace).not.toContain("remote-https ")
  expect(code === 0).toBe(allowed)
  expect(output).toBe(allowed ? "a".repeat(40) + "\trefs/heads/main\n" : "")
}

test("scoped Git accepts only the declared live fetch and fails closed after broker shutdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-git-loopback-"))
  const conversationID = conversationKey({ tenantID: "first", agentID: "default" }, "git")
  const dispatch = providerDispatch(conversationID, 7, () => true, async () => false)
  const saved = { ...process.env }
  const realFetch = globalThis.fetch
  let attempts = 0, received = 0
  const destination = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      received++
      if (request.headers.get("authorization") !== "Basic " + btoa("x-access-token:" + GIT_SECRET)) return new Response(null, { status: 403 })
      const ref = "a".repeat(40) + " refs/heads/main\n"
      return new Response("001e# service=git-upload-pack\n0000" + (ref.length + 4).toString(16).padStart(4, "0") + ref + "0000", {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      })
    },
  })
  const path = "/acme/repo.git/info/refs?service=git-upload-pack"
  globalThis.fetch = (async (request: Request) => {
    attempts++
    if (request.url !== "https://github.com" + path) throw new Error("Unexpected upstream")
    return realFetch(`http://127.0.0.1:${destination.port}${path}`, { headers: request.headers, redirect: "error" })
  }) as typeof fetch
  const credentials = ["ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_UPSTREAM", "ABOITEAU_GIT_CREDENTIAL"]
  async function launch(operation: string, gitRepository?: string) {
    process.env.ABOITEAU_PROVIDER_CREDENTIAL = PROVIDER_SECRET
    process.env.ABOITEAU_PROVIDER_UPSTREAM = "https://provider.example.test/v1/chat/completions"
    process.env.ABOITEAU_GIT_CREDENTIAL = GIT_SECRET
    dispatch.issued("session-a", operation, "2026-12-20")
    return startPortableAgentHost(root, { conversationID, providerDispatch: dispatch.current(), gitRepository,
      runtime: () => ({ async close() {} }) })
  }
  const get = (host: Awaited<ReturnType<typeof launch>>, route = path, token = host.gitToken) =>
    realFetch(host.gitBase + route, { headers: { authorization: "Basic " + btoa("x-access-token:" + token) } })
  try {
    const unbound = await launch("no-repo")
    try { expect((await get(unbound)).status).toBe(503) } finally { await unbound.close() }
    const host = await launch("read", "acme/repo")
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "http", GIT_TERMINAL_PROMPT: "0", GIT_TRACE: "1", GIT_CEILING_DIRECTORIES: root,
      ...gitCloneEnvironment("https://github.com/acme/repo.git", host.gitToken),
    }
    try {
      expect(JSON.stringify(host.env).includes(GIT_SECRET)).toBe(false)
      expect(env.GIT_CONFIG_KEY_0).toBe(`url.${host.gitBase}/.insteadOf`)
      expect((await get(host, path.replace("acme", "other"))).status).toBe(403)
      expect((await get(host, path.replace("upload", "receive"))).status).toBe(403)
      expect((await get(host, path, unbound.gitToken)).status).toBe(401)
      setSystemTime(Date.now() + GIT_PROXY_TTL_MS + 1)
      try { expect((await get(host)).status).toBe(403) } finally { setSystemTime() }
      expect([attempts, received]).toEqual([0, 0])
      await readRefs(root, env, true)
      expect([attempts, received]).toEqual([1, 1])
      dispatch.issued("session-a", "replacement", "2026-12-20")
      expect((await get(host)).status).toBe(403)
    } finally { await host.close() }
    await readRefs(root, env, false)
    expect([attempts, received]).toEqual([1, 1])
  } finally {
    globalThis.fetch = realFetch
    await destination.stop(true)
    restoreEnv(Object.fromEntries(credentials.map(name => [name, saved[name]])))
    rmSync(root, { recursive: true, force: true })
  }
  console.log("Scoped Git loopback: declared fetch 1; rejects 0 sends; stale 0 sends; stopped broker 0 sends")
}, 15_000)
