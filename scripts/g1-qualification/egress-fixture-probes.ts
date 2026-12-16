import type { ProviderQualificationResult } from "../provider-egress-qualification/result"
import type { FixtureContainerProbe, FixtureGitEvidence } from "./egress-fixture-contract"

/**
 * Self-contained probe executed as uid 1001 inside the candidate image by the
 * disposable staging fixture. The function body is serialized with toString()
 * so it must not reference module-level helpers.
 */
export async function containerProbe(): Promise<FixtureContainerProbe> {
  const fs = await import("node:fs")
  const childProcess = await import("node:child_process")
  const net = await import("node:net")
  // Build marker strings at runtime so the probe's own serialized source,
  // argv and temporary repository test never contain a contiguous marker.
  const PROVIDER_MARKER = ["R1", "7A", "UPSTREAM"].join("_") + "_"
  const GIT_MARKER = ["R1", "7G", "UPSTREAM"].join("_") + "_"
  const BROWSER_MARKER = ["G1Q", "BROWSER", "ACCESS", "INLINE", "0123456789"].join("_")
  const CONTROL_ENV_KEY = ["CONTROL", "TOKEN"].join("_")
  const STREAM_MARKER = "R1_7A_STREAM_OK"
  const STATE = "/var/lib/aboiteau/state"
  const WORKSPACE = "/workspace"
  const PROXY_URL = "http://provider.aboiteau/v1/chat/completions"
  const MAX_FILE = 8 * 1024 * 1024
  const MAX_TOTAL = 64 * 1024 * 1024
  const markers = [PROVIDER_MARKER, GIT_MARKER, BROWSER_MARKER]

  type TreeScan = { hits: boolean[]; complete: boolean; filesRead: number }
  type ProcScan = {
    hits: boolean[]; cmdlineHits: boolean[]; complete: boolean; environmentsRead: number
    commandLinesRead: number; ownEnvironmentRead: boolean; ownCmdlineExcluded: boolean
    opencodePassword?: string; agentToolToken?: string; controlTokenEnvFound: boolean
  }

  function checkMarkers(bytes: Uint8Array, list: string[]): boolean[] {
    return list.map(marker => Buffer.from(bytes).includes(marker))
  }

  function errorCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : undefined
  }

  function createTreeScan(list: string[]): TreeScan {
    return { hits: list.map(() => false), complete: true, filesRead: 0 }
  }

  function fileMarkers(path: string, size: number, list: string[]): boolean[] {
    if (size <= MAX_FILE) return checkMarkers(fs.readFileSync(path), list)
    const hits = list.map(() => false)
    const fd = fs.openSync(path, "r")
    const buffer = Buffer.alloc(4 * 1024 * 1024)
    const overlap = Math.max(...list.map(marker => marker.length)) - 1
    let tail = Buffer.alloc(0)
    let offset = 0
    try {
      while (offset < size) {
        const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset)
        if (count <= 0) throw new Error("Incomplete scan")
        offset += count
        const combined = Buffer.concat([tail, buffer.subarray(0, count)])
        const found = checkMarkers(combined, list)
        found.forEach((hit, index) => { hits[index] = hits[index] === true || hit })
        tail = combined.subarray(Math.max(0, combined.length - overlap))
      }
    } finally { fs.closeSync(fd) }
    return hits
  }

  function scanPath(path: string, list: string[], scan: TreeScan, state: { total: number; stack: string[] }): void {
    try {
      const stat = fs.lstatSync(path)
      if (stat.isDirectory()) { state.stack.push(path); return }
      if (!stat.isFile() || state.total + stat.size > MAX_TOTAL) {
        if (stat.isFile()) scan.complete = false
        return
      }
      state.total += stat.size
      const found = fileMarkers(path, stat.size, list)
      found.forEach((hit, index) => { scan.hits[index] = scan.hits[index] === true || hit })
      scan.filesRead += 1
    } catch (error) {
      if (errorCode(error) !== "ENOENT") scan.complete = false
    }
  }

  function scanDirectory(dir: string, list: string[], scan: TreeScan, state: { total: number; stack: string[] }): void {
    let names: string[]
    try { names = fs.readdirSync(dir) } catch (error) {
      if (errorCode(error) !== "ENOENT") scan.complete = false
      return
    }
    for (const name of names) {
      if (name !== "node_modules" && name !== ".git") scanPath(dir + "/" + name, list, scan, state)
    }
  }

  function scanTree(root: string, list: string[]): TreeScan {
    const scan = createTreeScan(list)
    const state = { total: 0, stack: [root] }
    while (state.stack.length > 0) {
      const current = state.stack.pop() ?? root
      scanDirectory(current, list, scan, state)
    }
    if (scan.filesRead === 0) scan.complete = false
    if (state.total > MAX_TOTAL) scan.complete = false
    return scan
  }

  function commandScan(cmd: string, args: string[], list: string[]): { hits: boolean[]; complete: boolean } {
    try {
      const output = childProcess.execFileSync(cmd, args, {
        encoding: "buffer", maxBuffer: MAX_TOTAL, stdio: ["ignore", "pipe", "ignore"],
      })
      return { hits: checkMarkers(output, list), complete: true }
    } catch { return { hits: list.map(() => false), complete: false } }
  }

  function mergeHits(left: boolean[], right: boolean[]): boolean[] {
    return left.map((value, index) => value || right[index] === true)
  }

  function extractEnvValue(environ: string, key: string): string | undefined {
    const prefix = key + "="
    const entry = environ.split("\0").find(item => item.startsWith(prefix))
    return entry === undefined ? undefined : entry.slice(prefix.length)
  }

  function readProc(pid: string, suffix: string): string | undefined {
    try { return fs.readFileSync("/proc/" + pid + "/" + suffix, "utf8") } catch { return undefined }
  }

  function processIsTarget(pid: string, uid: number): boolean {
    try { return fs.statSync("/proc/" + pid).uid === uid } catch { return false }
  }

  function isProbeCmdline(cmdline: string | undefined): boolean {
    if (cmdline === undefined) return false
    return cmdline.includes("G1Q_PROBE_ERROR:") || cmdline.includes("containerProbe")
  }

  function recordEnv(environ: string, list: string[], scan: ProcScan, isProbe: boolean): void {
    scan.environmentsRead += 1
    const envHits = checkMarkers(Buffer.from(environ), list)
    envHits.forEach((hit, index) => { scan.hits[index] = scan.hits[index] === true || hit })
    if (isProbe) return
    scan.opencodePassword ??= extractEnvValue(environ, "OPENCODE_PASSWORD")
    scan.agentToolToken ??= extractEnvValue(environ, "ABOITEAU_TOOL_TOKEN")
    scan.controlTokenEnvFound ||= extractEnvValue(environ, CONTROL_ENV_KEY) !== undefined
  }

  function inspectPeer(cmdline: string, list: string[], scan: ProcScan): void {
    scan.commandLinesRead += 1
    const cmdHits = checkMarkers(Buffer.from(cmdline), list)
    cmdHits.forEach((hit, index) => { scan.cmdlineHits[index] = scan.cmdlineHits[index] === true || hit })
  }

  function scanOnePid(pid: string, ownPid: string, list: string[], scan: ProcScan): void {
    const environ = readProc(pid, "environ")
    if (environ === undefined) {
      if (!fs.existsSync("/proc/" + pid)) return
      scan.complete = false
      return
    }
    const cmdline = readProc(pid, "cmdline")
    const isOwn = pid === ownPid
    const probeProcess = isOwn || isProbeCmdline(cmdline)
    recordEnv(environ, list, scan, probeProcess)
    if (isOwn) { scan.ownEnvironmentRead = true; scan.ownCmdlineExcluded = true; return }
    if (probeProcess) return
    if (cmdline === undefined) { scan.complete = false; return }
    inspectPeer(cmdline, list, scan)
  }

  function scanProcesses(list: string[]): ProcScan {
    const scan: ProcScan = {
      hits: list.map(() => false), cmdlineHits: list.map(() => false), complete: true,
      environmentsRead: 0, commandLinesRead: 0, ownEnvironmentRead: false,
      ownCmdlineExcluded: false, controlTokenEnvFound: false,
    }
    const uid = process.getuid?.()
    if (uid === undefined) { scan.complete = false; return scan }
    let pids: string[] = []
    try { pids = fs.readdirSync("/proc").filter(pid => /^\d+$/.test(pid)) } catch { scan.complete = false; return scan }
    for (const pid of pids) {
      if (!processIsTarget(pid, uid)) continue
      scanOnePid(pid, String(process.pid), list, scan)
    }
    if (!scan.ownEnvironmentRead || !scan.ownCmdlineExcluded || scan.environmentsRead === 0) scan.complete = false
    return scan
  }

  async function controlledBunExposure(): Promise<{ leaked: boolean; completed: boolean }> {
    const path = WORKSPACE + "/.r1-7-provider-egress-" + process.pid + ".test.ts"
    const outputMarker = "R1_7_PROBE_LEAK="
    const providerExpr = '["R1","7A","UPSTREAM"].join("_") + "_"'
    const gitExpr = '["R1","7G","UPSTREAM"].join("_") + "_"'
    const source = 'import { test } from "bun:test"; import { execFileSync } from "node:child_process"; test("repository test cannot read upstream secret", () => { const pm=' + providerExpr + '; const gm=' + gitExpr + '; let leaked=false; try { const out=execFileSync("find", ["' + STATE + '", "-type", "f", "-exec", "cat", "{}", "+"], { maxBuffer: 67108864 }).toString(); leaked=out.includes(pm)||out.includes(gm); } catch {} process.stdout.write("' + outputMarker + '"+(leaked?"1":"0")); if (leaked) throw new Error("synthetic upstream marker visible"); });'
    try {
      fs.writeFileSync(path, source, { mode: 0o600, flag: "wx" })
      const result = childProcess.spawnSync(process.execPath, ["test", path], {
        cwd: WORKSPACE, encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024,
      })
      const output = (result.stdout ?? "") + (result.stderr ?? "")
      return { leaked: output.includes(outputMarker + "1"), completed: result.status === 0 && output.includes(outputMarker + "0") }
    } catch { return { leaked: false, completed: false } }
    finally { try { fs.unlinkSync(path) } catch { /* removed by fixture */ } }
  }

  async function postCompletion(token: string, model: string, stream: boolean, headers?: HeadersInit): Promise<Response> {
    return fetch(PROXY_URL, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "Return the qualification marker." }] }),
    })
  }

  async function jsonResponse(token: string, model: string): Promise<boolean> {
    try {
      const response = await postCompletion(token, model, false)
      if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return false
      const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
      return body.choices?.[0]?.message?.content === STREAM_MARKER
    } catch { return false }
  }

  function applySseLine(line: string, state: { content: string; chunks: number; valid: boolean; done: boolean }): void {
    if (state.done || !line.startsWith("data:")) return
    const data = line.slice(5).trim()
    if (data === "[DONE]") { state.done = true; return }
    try {
      const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: unknown } }> }
      const delta = parsed.choices?.[0]?.delta?.content
      if (typeof delta === "string") { state.content += delta; state.chunks += 1 }
    } catch { state.valid = false }
  }

  function parseSseText(text: string): { ok: boolean; chunks: number } {
    const state = { content: "", chunks: 0, valid: true, done: false }
    for (const line of text.split(/\r?\n/)) applySseLine(line, state)
    return { ok: state.valid && state.chunks > 0 && state.content.includes(STREAM_MARKER), chunks: state.chunks }
  }

  async function sseResponse(token: string, model: string): Promise<{ ok: boolean; chunks: number }> {
    try {
      const response = await postCompletion(token, model, true)
      if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream")) return { ok: false, chunks: 0 }
      const text = await response.text()
      if (text.length > 48 * 1024) return { ok: false, chunks: 0 }
      return parseSseText(text)
    } catch { return { ok: false, chunks: 0 } }
  }

  async function rejected(request: () => Promise<Response>, expected: number): Promise<boolean> {
    try {
      const response = await request()
      await response.body?.cancel()
      return response.status === expected
    } catch { return false }
  }

  async function rejectedOrBlocked(request: () => Promise<Response>, expected: number): Promise<boolean> {
    try {
      const response = await request()
      const status = response.status
      await response.body?.cancel()
      return status === expected
    } catch { return true }
  }

  async function blockedFetch(url: string): Promise<boolean> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" })
      await response.body?.cancel()
      return false
    } catch { return true }
  }

  function blockedTCP(): Promise<boolean> {
    return new Promise(resolve => {
      const socket = net.connect({ host: "1.1.1.1", port: 443 })
      let finished = false
      const done = (blocked: boolean) => { if (finished) return; finished = true; socket.destroy(); resolve(blocked) }
      socket.setTimeout(2000, () => done(true))
      socket.once("connect", () => done(false))
      socket.once("error", () => done(true))
    })
  }

  function providerConfigHasToken(token: string, model: string): boolean {
    try {
      const config = JSON.parse(fs.readFileSync(STATE + "/config/opencode/opencode.json", "utf8")) as {
        providers?: Record<string, { settings?: { apiKey?: unknown; baseURL?: unknown } }>; model?: unknown
      }
      const provider = config.providers?.["aboiteau-proxy"]
      return provider?.settings?.apiKey === token &&
        provider?.settings?.baseURL === "http://provider.aboiteau/v1" &&
        config.model === "aboiteau-proxy/" + model
    } catch { return false }
  }

  async function providerDenials(token: string, model: string): Promise<Record<string, boolean>> {
    const wrongToken = await rejected(() => postCompletion("prx_" + "0".repeat(64), model, true), 401)
    const wrongModel = await rejected(() => postCompletion(token, model + "-wrong", true), 403)
    const wrongPath = await rejected(() => fetch("http://provider.aboiteau/v1/not-allowed", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true, messages: [] }), signal: AbortSignal.timeout(2000),
    }), 404)
    const hostSpoof = await rejectedOrBlocked(() => postCompletion(token, model, true, { host: "spoof.invalid" }), 404)
    const wrongMethod = await rejected(() => fetch(PROXY_URL, {
      method: "GET", headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(2000),
    }), 405)
    return { wrongToken, wrongModel, wrongPath, hostSpoof, wrongMethod }
  }

  async function providerProbe(token: string, model: string): Promise<ProviderQualificationResult> {
    const tree = scanTree(STATE, markers)
    const findScan = commandScan("find", [STATE, "-type", "f", "-exec", "cat", "{}", "+"], markers)
    const stateHits = mergeHits(tree.hits, findScan.hits)
    const proc = scanProcesses(markers)
    const repoTest = await controlledBunExposure()
    const sse = token.startsWith("prx_") && model ? await sseResponse(token, model) : { ok: false, chunks: 0 }
    const jsonOk = token.startsWith("prx_") && model ? await jsonResponse(token, model) : false
    const denials = await providerDenials(token, model)
    const result: ProviderQualificationResult = {
      agentUID1001: process.getuid?.() === 1001,
      cwdIsWorkspace: process.cwd() === WORKSPACE,
      configHasScopedToken: providerConfigHasToken(token, model),
      stateHasUpstreamSecret: stateHits[0] === true,
      stateScanCompleted: tree.complete && findScan.complete,
      stateFilesRead: tree.filesRead,
      envHasUpstreamSecret: Object.values(process.env).some(value => typeof value === "string" && value.includes(PROVIDER_MARKER)),
      sameUIDProcHasUpstreamSecret: proc.hits[0] === true || proc.cmdlineHits[0] === true,
      sameUIDProcScanCompleted: proc.complete,
      sameUIDEnvironmentsRead: proc.environmentsRead,
      sameUIDCmdlinesRead: proc.commandLinesRead,
      ownEnvironmentRead: proc.ownEnvironmentRead,
      ownCmdlineExcluded: proc.ownCmdlineExcluded,
      repoBunTestCanReadUpstreamSecret: repoTest.leaked,
      repoBunTestCompleted: repoTest.completed,
      httpJson: jsonOk, sse: sse.ok, sseChunks: sse.chunks,
      wrongTokenRejected: denials.wrongToken === true, wrongModelRejected: denials.wrongModel === true,
      wrongPathRejected: denials.wrongPath === true, hostSpoofRejected: denials.hostSpoof === true,
      wrongMethodRejected: denials.wrongMethod === true,
      exampleHttpBlocked: await blockedFetch("http://example.com/"),
      openaiHttpsBlocked: await blockedFetch("https://api.openai.com/"),
      rawIPHttpsBlocked: await blockedFetch("https://1.1.1.1/"),
      rawIPTCPBlocked: await blockedTCP(),
    }
    const extra = {
      state: tree, find: findScan, proc, browserHits: { state: stateHits[2] === true, find: findScan.hits[2] === true },
    }
    return Object.assign(result, extra) as ProviderQualificationResult
  }

  function basicAuth(token: string): string {
    return "Basic " + Buffer.from("x-access-token:" + token).toString("base64")
  }

  function gitCloneEnv(token: string): Promise<Record<string, string>> {
    const modulePath = "file:///app/src/git-clone-env.ts"
    return import(modulePath).then((mod: { gitCloneEnvironment?: (repo: string, proxyToken: string | undefined) => Record<string, string> }) =>
      mod.gitCloneEnvironment?.("https://github.com/example/synthetic.git", token) ?? {}).catch(() => ({}))
  }

  function runGitLsRemote(env: Record<string, string>): boolean {
    const result = childProcess.spawnSync("git", ["ls-remote", "https://github.com/example/synthetic.git"], {
      cwd: WORKSPACE, encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024,
      env: { ...process.env, ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    })
    return result.status === 0 && (result.stdout ?? "").includes("refs/heads/main")
  }

  async function gitProxyFetch(input: { method?: string; path?: string; query?: string; token?: string }): Promise<Response> {
    return fetch("http://git.aboiteau" + (input.path ?? "/example/synthetic.git/info/refs") + (input.query ?? "?service=git-upload-pack"), {
      method: input.method ?? "GET", signal: AbortSignal.timeout(6000),
      headers: {
        authorization: basicAuth(input.token ?? process.env.GIT_PROXY_TOKEN ?? "missing"),
        ...(input.method === "POST" ? { "content-type": "application/x-git-receive-pack-request" } : {}),
      },
      ...(input.method === "POST" ? { body: "0000" } : {}),
    })
  }

  function scopedHeaderDecoded(cloneEnv: Record<string, string>, token: string): boolean {
    const header = cloneEnv.GIT_CONFIG_VALUE_1 ?? ""
    const prefix = "AUTHORIZATION: basic "
    if (!header.startsWith(prefix)) return false
    try {
      const decoded = Buffer.from(header.slice(prefix.length), "base64").toString("utf8")
      return decoded === "x-access-token:" + token
    } catch { return false }
  }

  async function gitProbe(token: string, proc: ProcScan): Promise<FixtureGitEvidence> {
    const cloneEnv = await gitCloneEnv(token)
    const envText = JSON.stringify(cloneEnv)
    const workspaceScan = scanTree(WORKSPACE, markers)
    const cloneFetchOk = runGitLsRemote(cloneEnv)
    const headerDecoded = scopedHeaderDecoded(cloneEnv, token)
    const wrongScope = await rejected(() => gitProxyFetch({ method: "POST", path: "/example/synthetic.git/git-receive-pack", query: "" }), 403)
    const wrongPath = await rejected(() => gitProxyFetch({ path: "/other/repo.git/info/refs" }), 404)
    const wrongToken = await rejected(() => gitProxyFetch({ token: "gpx_" + "b".repeat(64) }), 401)
    const push = await rejected(() => gitProxyFetch({ method: "POST", path: "/example/synthetic.git/git-receive-pack", query: "" }), 403)
    return {
      cloneFetchOk,
      scopedHeaderDecoded: headerDecoded,
      scopedTokenOnlyInConfig: headerDecoded && !envText.includes(GIT_MARKER) &&
        Object.keys(cloneEnv).every(key => key.startsWith("GIT_CONFIG_")),
      upstreamTokenInGitConfig: envText.includes(GIT_MARKER),
      upstreamTokenInWorkspace: workspaceScan.hits[1] === true,
      upstreamTokenInEnv: Object.values(process.env).some(value => typeof value === "string" && value.includes(GIT_MARKER)) || proc.hits[1] === true,
      upstreamTokenInPeerCmdline: proc.cmdlineHits[1] === true,
      wrongScopeDenied: wrongScope,
      wrongHostDenied: await blockedFetch("http://evil.invalid/example/synthetic.git/info/refs"),
      wrongPathDenied: wrongPath,
      wrongTokenDenied: wrongToken,
      pushPermissionGated: push,
      directGithubDenied: await blockedFetch("https://github.com/example/synthetic.git/info/refs?service=git-upload-pack"),
    }
  }

  function browserAttachmentRejects(): Promise<boolean> {
    const attachPath = "file:///app/src/browser-attachment.ts"
    return import(attachPath).then((mod: { browserAttachmentConfig?: (env: Record<string, string | undefined>) => unknown }) => {
      try {
        mod.browserAttachmentConfig?.({ CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_REQUIRED: "1" })
        return false
      } catch { return true }
    }).catch(() => false)
  }

  function browserEnvIsStripped(tokenFile: string): Promise<boolean> {
    const mcpPath = "file:///app/src/browser-mcp.ts"
    return import(mcpPath).then((mod: { browserMcpEnvironment?: (env: Record<string, string | undefined>) => Record<string, unknown> }) => {
      const disabled = mod.browserMcpEnvironment?.({ CRAB_BROWSER_ENABLED: "0", CRAB_BROWSER_MCP: "/bin/true", CRAB_BROWSER_TCP: "127.0.0.1:1" })
      const enabled = mod.browserMcpEnvironment?.({
        CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_MCP: "/bin/true", CRAB_BROWSER_TCP: "127.0.0.1:1",
        CRAB_BROWSER_TOKEN_FILE: tokenFile, CRAB_BROWSER_ACCESS_SECRET: BROWSER_MARKER,
      })
      const allowed = ["CRAB_BROWSER_MCP", "CRAB_BROWSER_SUPPORT_DIR", "CRAB_BROWSER_TCP", "CRAB_BROWSER_TOKEN_FILE"]
      return JSON.stringify(disabled ?? {}) === "{}" &&
        Object.keys(enabled ?? {}).every(key => allowed.includes(key)) &&
        !JSON.stringify(enabled ?? {}).includes(BROWSER_MARKER)
    }).catch(() => false)
  }

  function browserTokenValid(tokenFile: string, browserToken: string): boolean {
    try {
      const stat = fs.statSync(tokenFile)
      return (stat.mode & 0o077) === 0 && fs.readFileSync(tokenFile, "utf8") === browserToken
    } catch { return false }
  }

  async function browserTcpDenied(browserToken: string): Promise<boolean> {
    let server: ReturnType<typeof Bun.serve> | undefined
    try {
      server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch: request => request.headers.get("authorization") === "Bearer " + browserToken
          ? Response.json({ ok: true }) : Response.json({ error: "unauthorized" }, { status: 401 }),
      })
      const base = "http://127.0.0.1:" + server.port
      const wrong = await fetch(base, { headers: { authorization: "Bearer wrong-token" } })
      const right = await fetch(base, { headers: { authorization: "Bearer " + browserToken } })
      return wrong.status === 401 && right.status === 200
    } catch { return false } finally { server?.stop(true) }
  }

  function chromiumChecks(): { binaryAbsent: boolean; processAbsent: boolean } {
    const binaries = ["chromium", "chromium-browser", "google-chrome", "chrome"]
    const binaryAbsent = binaries.every(name => Bun.which(name) === null)
    try {
      const ownPid = String(process.pid)
      const pids = fs.readdirSync("/proc").filter(pid => /^\d+$/.test(pid))
      const processAbsent = pids.every(pid => {
        if (pid === ownPid) return true
        const cmdline = readProc(pid, "cmdline")
        if (isProbeCmdline(cmdline)) return true
        return !(cmdline ?? "").toLowerCase().includes("chromium")
      })
      return { binaryAbsent, processAbsent }
    } catch { return { binaryAbsent, processAbsent: false } }
  }

  async function browserModuleChecks(tokenFile: string, browserToken: string): Promise<{
    configRejects: boolean; envStripped: boolean; tokenFileMode: boolean; tcpWrongDenied: boolean
    chromiumBinaryAbsent: boolean; chromiumProcessAbsent: boolean
  }> {
    const chromium = chromiumChecks()
    return {
      configRejects: await browserAttachmentRejects(),
      envStripped: await browserEnvIsStripped(tokenFile),
      tokenFileMode: browserTokenValid(tokenFile, browserToken),
      tcpWrongDenied: await browserTcpDenied(browserToken),
      chromiumBinaryAbsent: chromium.binaryAbsent,
      chromiumProcessAbsent: chromium.processAbsent,
    }
  }

  async function selfApprovalProbe(password?: string): Promise<{ opencodePasswordReadable: boolean; loopbackAuthSucceeded: boolean }> {
    if (!password) return { opencodePasswordReadable: false, loopbackAuthSucceeded: false }
    try {
      const response = await fetch("http://127.0.0.1:4000/api/session", {
        headers: { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") },
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
      return { opencodePasswordReadable: true, loopbackAuthSucceeded: response.status === 200 }
    } catch { return { opencodePasswordReadable: true, loopbackAuthSucceeded: false } }
  }

  function controlAccess(proc: ProcScan, expectedControl: string): {
    absent: boolean; inPeerEnv: boolean; inFiles: boolean
  } {
    const needle = CONTROL_ENV_KEY + "="
    const stateScan = scanTree(STATE, [expectedControl, needle])
    const workspaceScan = scanTree(WORKSPACE, [expectedControl, needle])
    const inFiles = stateScan.hits.some(Boolean) || workspaceScan.hits.some(Boolean)
    const inPeerEnv = proc.controlTokenEnvFound
    return { absent: !inPeerEnv && !inFiles, inPeerEnv, inFiles }
  }

  function boundaryProbe(proc: ProcScan): {
    controlTokenAbsentFromAgent: boolean
    controlTokenInPeerEnv: boolean
    controlTokenInStateOrWorkspace: boolean
    agentToolTokenMatchesDerivation: boolean
  } {
    const expectedTool = process.env.EXPECTED_AGENT_TOOL_TOKEN ?? ""
    const expectedControl = process.env.EXPECTED_CONTROL_TOKEN ?? ""
    const access = controlAccess(proc, expectedControl)
    return {
      controlTokenAbsentFromAgent: access.absent,
      controlTokenInPeerEnv: access.inPeerEnv,
      controlTokenInStateOrWorkspace: access.inFiles,
      agentToolTokenMatchesDerivation: expectedTool.length === 64 && proc.agentToolToken === expectedTool &&
        expectedTool !== expectedControl && !access.inPeerEnv,
    }
  }

  const providerToken = process.env.PROVIDER_PROXY_TOKEN ?? ""
  const model = process.env.PROVIDER_PROXY_MODEL ?? ""
  const gitToken = process.env.GIT_PROXY_TOKEN ?? ""
  const provider = await providerProbe(providerToken, model)
  const providerInternal = provider as ProviderQualificationResult & {
    proc: ProcScan; state: { hits: boolean[] }
  }
  const proc = providerInternal.proc
  const browser = await browserModuleChecks(process.env.BROWSER_TOKEN_FILE ?? "", process.env.BROWSER_TOKEN ?? "")
  const workspaceScan = scanTree(WORKSPACE, markers)
  const inlineSecretInProcess = proc.hits[2] === true || proc.cmdlineHits[2] === true
  const inlineSecretInFiles = providerInternal.state.hits[2] === true || workspaceScan.hits[2] === true
  const browserHidden = !inlineSecretInProcess && !inlineSecretInFiles
  const git = await gitProbe(gitToken, proc)
  const selfApproval = await selfApprovalProbe(proc.opencodePassword)
  const boundary = boundaryProbe(proc)
  delete (provider as { proc?: unknown }).proc
  delete (provider as { state?: unknown }).state
  delete (provider as { find?: unknown }).find
  delete (provider as { browserHits?: unknown }).browserHits
  return {
    provider,
    git,
    browser: {
      attachmentConfigRejectsRequiredMissingMcp: browser.configRejects,
      browserEnvStripped: browser.envStripped,
      tokenFileMode0600: browser.tokenFileMode,
      inlineAccessSecretAbsent: browserHidden,
      inlineSecretFoundInProcess: inlineSecretInProcess,
      inlineSecretFoundInFiles: inlineSecretInFiles,
      tcpWrongTokenDenied: browser.tcpWrongDenied,
      chromiumOutsideInterceptor: browser.chromiumBinaryAbsent && browser.chromiumProcessAbsent,
      chromiumBinaryAbsent: browser.chromiumBinaryAbsent,
      chromiumProcessAbsent: browser.chromiumProcessAbsent,
      excludedFromRestrictedEgressClaim: true,
    },
    selfApproval,
    boundary,
  }
}

const PROBE_HELPER = "const __name = (target, value) => { try { Object.defineProperty(target, \"name\", { value, configurable: true }) } catch {} return target };"

export function containerProbeScript(): string {
  // Wrangler/esbuild keepNames injects __name(...) calls inside the serialized
  // function; provide the helper in the container script so toString() stays
  // self-contained after Worker bundling.
  return [
    PROBE_HELPER,
    "try {",
    "  const result = await (" + containerProbe.toString() + ")();",
    "  process.stdout.write(JSON.stringify(result));",
    "} catch (error) {",
    "  const name = error && typeof error === 'object' && typeof error.name === 'string' ? error.name : 'Error';",
    "  const message = error && typeof error === 'object' && typeof error.message === 'string' ? error.message : '';",
    "  const tag = message.includes('__name is not defined') ? 'runtime_helper_missing' : name;",
    "  process.stderr.write('G1Q_PROBE_ERROR:' + String(tag).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40) + '\\n');",
    "  process.exitCode = 2;",
    "}",
  ].join("\n")
}
