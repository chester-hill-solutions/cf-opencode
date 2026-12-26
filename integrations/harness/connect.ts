// This file is also the standalone client. Keep it free of package and checkout dependencies.
import { createHash } from "node:crypto"

const usage = `node connect.ts doctor HTTPS_ORIGIN
node connect.ts codex|claude HTTPS_ORIGIN [SCOPE]
node connect.ts reconnect HTTPS_ORIGIN SCOPE
Set ABOITEAU_BRANCH_TOKEN in your host secret store. Never pass a token as an argument.`
const tools = ["branch_status", "cancel_branch", "list_branches", "read_branch", "start_branch"]
const tokenName = "ABOITEAU_BRANCH_TOKEN"
const sha = /^[0-9a-f]{64}$/
const invalid = "Incompatible branch connector or invalid response. Check the deployment with the operator."
class Problem extends Error {}

function requireValid(value: unknown, message = invalid): asserts value {
  if (!value) throw new Problem(message)
}

function field(value: unknown, pattern: RegExp) {
  requireValid(typeof value === "string" && pattern.test(value))
  return value
}

function endpoint(value: string) {
  const hint = "Use the trusted HTTPS origin alone, without a path, query, fragment or credentials."
  requireValid(/^https:\/\/[a-zA-Z0-9.-]+(:\d+)?\/?$/.test(value), hint)
  const url = URL.parse(value)
  requireValid(url && url.origin === value.replace(/\/$/, "").toLowerCase(), hint)
  return url.origin + "/mcp/branches"
}

const failures: Record<number, string> = {
  401: "Grant rejected. Ask the operator to renew the original run and slots.",
  403: "Agent access denied. Verify the tenant and agent with the operator.",
  404: "Branch endpoint unavailable. Verify the deployment, both pinned-start images, Worker gate and grants.",
  429: "Rate limited. Wait before checking the same run again.",
  503: "Branch service unavailable. Ask the operator to check strict tenancy and grant configuration.",
}

async function result(response: Response, id: number) {
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new Problem(failures[response.status] ?? "Branch endpoint rejected the check. Redirects are not followed.")
  }
  const type = response.headers.get("content-type")?.split(";")[0]
  requireValid(type === "application/json" || type === "text/event-stream")
  const reader = response.body?.getReader()
  requireValid(reader)
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      requireValid(bytes <= 128 * 1024)
      text += decoder.decode(value, { stream: true })
    }
  } finally { await reader.cancel() }
  return decode(text + decoder.decode(), type, id)
}

function decode(raw: string, type: string, id: number) {
  // The stateless Worker sends exactly one response, as JSON or a single SSE data event.
  const events = type === "application/json" ? [raw] : raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5))
  requireValid(events.length === 1)
  const rpc = JSON.parse(events[0] ?? "")
  requireValid(rpc.jsonrpc === "2.0" && rpc.id === id && rpc.result && !rpc.error)
  requireValid(!rpc.result.isError, "Branch inspection failed. Check the binding and original receipt in Work before retrying.")
  return rpc.result
}

export type Transport = (url: string, init: RequestInit) => Promise<Response>

function inspector(url: string, token: string, transport: Transport) {
  let sequence = 0
  async function call(name?: "list_branches" | "branch_status", slot?: string) {
    const id = ++sequence
    const method = name ? "tools/call" : "tools/list"
    const params = name ? { name, arguments: slot ? { slot } : {} } : {}
    const response = await transport(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(12_000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    })
    const data = await result(response, id)
    return name ? data.structuredContent : data
  }
  return call
}

type ObjectData = Record<string, unknown>

function verifyTools(list: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[]; nextCursor?: string }) {
  requireValid(Array.isArray(list.tools) && !list.nextCursor)
  requireValid(list.tools.length === tools.length && list.tools.map(tool => tool.name).sort().every((name, i) => name === tools[i]))
  for (const name of ["list_branches", "branch_status"]) {
    requireValid(list.tools.find(tool => tool.name === name)?.annotations?.readOnlyHint === true)
  }
}

// Two independent 128-bit tags. Verify the destination before sending a renewed token.
function tag(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32)
}

function grant(data: ObjectData, url: string) {
  const runID = field(data.runID, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i)
  const repository = field(data.repository, /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+$/i)
  const baseBranch = field(data.baseBranch, /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,199}$/)
  const expectedBaseCommit = field(data.expectedBaseCommit, /^(?!0+$)([a-f0-9]{40}|[a-f0-9]{64})$/)
  const expiresAt = field(data.expiresAt, /^[\dT:Z.-]+$/)
  requireValid(Date.parse(expiresAt) > Date.now(), "Grant expired. Renew the original run and slots.")
  requireValid(Array.isArray(data.branches) && data.branches.length >= 1 && data.branches.length <= 8)
  const branches = data.branches.map(item => {
    const slot = field(item.slot, /^[a-z][a-z0-9-]{0,27}$/)
    const workingBranch = field(item.workingBranch, /^aboiteau\/[a-f0-9]{64}\/[a-z0-9-]+$/)
    requireValid(item.expectedBaseCommit === expectedBaseCommit && workingBranch.endsWith("/" + slot))
    return { slot, workingBranch }
  }).sort((a, b) => a.slot < b.slot ? -1 : Number(a.slot !== b.slot))
  requireValid(new Set(branches.map(item => item.slot)).size === branches.length)
  requireValid(new Set(branches.map(item => item.workingBranch.split("/")[1])).size === 1)
  const identity = { url, runID, repository, baseBranch, expectedBaseCommit, branches }
  const scope = tag(url) + tag(JSON.stringify(identity))
  return { ...identity, scope, expiresAt }
}

type Branch = ReturnType<typeof grant>["branches"][number]

function workLink(value: unknown, endpointURL: string, branch: Branch, turn: string) {
  requireValid(typeof value === "string")
  const url = new URL(value)
  const key = field(url.searchParams.get("conversation"), /^tenant:[a-zA-Z0-9_-]+:agent:[a-zA-Z0-9_-]+:branch:[a-f0-9]{64}:[a-z0-9-]+$/)
  requireValid(key.endsWith(":branch:" + branch.workingBranch.slice("aboiteau/".length).replace("/", ":")))
  const expected = new URL("/workspace/", endpointURL)
  expected.search = new URLSearchParams({ conversation: key, turn }).toString()
  requireValid(value === expected.href)
  return expected.href
}

function failed(value: unknown) {
  requireValid(value === null || typeof value === "string")
  return value !== null
}

function recovery(data: ObjectData) {
  const captured = data.workspaceCheckpointAt
  requireValid(captured === null || Number.isSafeInteger(captured))
  requireValid(typeof data.checkpointPending === "boolean")
  requireValid(data.activityAfterCapture === null || typeof data.activityAfterCapture === "boolean")
  return {
    workspaceCheckpointAt: captured, checkpointPending: data.checkpointPending, activityAfterCapture: data.activityAfterCapture,
    sourceSHA256: data.sourceSHA256 === null ? null : field(data.sourceSHA256, sha),
    restoreFailed: failed(data.sourceRestoreFailure), sourceCaptureFailed: failed(data.sourceFailure), workspaceCaptureFailed: failed(data.workspaceFailure),
  }
}

function unclaimed(data: ObjectData, status: string) {
  requireValid(data.turn === undefined && data.workURL === undefined && data.recovery === undefined)
  requireValid(status !== "unused" || data.baseCommit === null)
}

function receipt(data: ObjectData, branch: Branch, scope: ReturnType<typeof grant>) {
  requireValid(data.slot === branch.slot && data.workingBranch === branch.workingBranch)
  requireValid(data.expectedBaseCommit === scope.expectedBaseCommit)
  const baseCommit = data.baseCommit
  requireValid(baseCommit === null || baseCommit === scope.expectedBaseCommit, "Observed commit differs from the pin. Stop and inspect Work.")
  const status = field(data.status, /^(unused|unclaimed|claimed|unavailable)$/)
  const row = { ...branch, status, baseCommit }
  if (status !== "claimed") {
    unclaimed(data, status)
    return row
  }
  const turn = data.turn as ObjectData
  const turnID = field(turn.id, /^[a-zA-Z0-9_-]{1,128}$/)
  const workURL = workLink(data.workURL, scope.url, branch, turnID)
  const state = field(turn.state, /^(queued|accepted|dispatched|running|completed|failed|cancelled|unknown)$/)
  const progress = field(turn.progress, /^[a-z_]{1,40}$/)
  const attention = turn.attention === null ? null : field(turn.attention, /^(approval|settlement|outcome_unknown)$/)
  return { ...row, turnID, workURL, state, progress, attention, recovery: recovery(data.recovery as ObjectData) }
}

export async function inspect(origin: string, token: string, expected: string | undefined, transport: Transport) {
  const url = endpoint(origin)
  requireValid(!expected || expected.startsWith(tag(url)), "Origin changed. Verify the original deployment before sending credentials.")
  const call = inspector(url, token, transport)
  verifyTools(await call())
  const scope = grant(await call("list_branches"), url)
  requireValid(!expected || scope.scope === expected, "Scope changed. Review the deployment, run, repository, commit and slots before proceeding.")
  const branches: ReturnType<typeof receipt>[] = []
  for (const branch of scope.branches) {
    branches.push(receipt(await call("branch_status", branch.slot), branch, scope))
  }
  return { ...scope, branches }
}

type Client = "codex" | "claude"

export function sessionArgs(client: Client, url: string, scope: string) {
  const name = "aboiteau-" + scope.slice(-12)
  if (client === "codex") {
    const option = "mcp_servers." + name + "."
    return ["--no-daemon", "-c", option + "url=" + JSON.stringify(url), "-c", option + 'bearer_token_env_var="' + tokenName + '"']
  }
  const server = { type: "http", url, headers: { Authorization: "Bearer ${ABOITEAU_BRANCH_TOKEN}" } }
  return ["--mcp-config", JSON.stringify({ mcpServers: { [name]: server } }), "--strict-mcp-config"]
}

async function confirm(question: string) {
  requireValid(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY, "Run doctor first and provide its scope fingerprint for a non-interactive launch.")
  const { createInterface } = await import("node:readline/promises")
  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await terminal.question(question + " [y/N] ")
    requireValid(answer.trim().toLowerCase() === "y", "Stopped before launching the client.")
  } finally { terminal.close() }
}

async function launch(client: Client, report: Awaited<ReturnType<typeof inspect>>, expected?: string) {
  process.stderr.write("The local client, plugins and tools may inherit the branch token. Use only a trusted project and client.\n")
  if (!expected) await confirm("Confirm the run, repository, commit and slots. Start this client?")
  requireValid(Date.parse(report.expiresAt) > Date.now(), "Grant expired. Renew the original run and slots.")
  const { spawnSync } = await import("node:child_process")
  const env = { ...process.env }
  for (const name of ["OPERATOR_TOKEN", "API_TOKEN", "MCP_TOKEN", "ABOITEAU_API_KEY"]) delete env[name]
  const child = spawnSync(client, sessionArgs(client, report.url, report.scope), { stdio: "inherit", env, shell: false })
  requireValid(!child.error, "Client unavailable. Check the executable on PATH and the supported CLI version.")
  return child.status ?? 1
}

function credential() {
  const token = process.env[tokenName]
  requireValid(token && /^[a-zA-Z0-9_-]{32,128}$/.test(token), "Set ABOITEAU_BRANCH_TOKEN to a valid scoped branch grant.")
  requireValid(token !== process.env.OPERATOR_TOKEN && token !== process.env.API_TOKEN && token !== process.env.MCP_TOKEN, "Use a branch grant. Never pass operator credentials.")
  return token
}

function parse(args: string[]) {
  const [command, origin, expected] = args
  requireValid(command === "doctor" || command === "codex" || command === "claude" || command === "reconnect", usage)
  requireValid(origin && args.length <= 3, usage)
  requireValid(expected === undefined || sha.test(expected), usage)
  requireValid(command !== "reconnect" || expected, "Reconnect requires the scope fingerprint from your original check.")
  return { command, origin, expected } as const
}

async function main(args: string[]) {
  if (args[0] === "--help") { process.stdout.write(usage + "\n"); return 0 }
  const { command, origin, expected } = parse(args)
  const token = credential()
  const url = endpoint(origin)
  requireValid(!url.includes(token), invalid)
  if (!expected && command !== "doctor") await confirm("Send the scoped branch token to " + url + "?")
  process.stderr.write("Checking branch access and saved receipts…\n")
  const report = await inspect(origin, token, expected, fetch)
  const output = JSON.stringify(report, null, 2)
  requireValid(!output.includes(token), invalid)
  process.stdout.write(output + "\n")
  requireValid(!report.branches.some(row => row.status === "unavailable"), "Receipt unavailable. Preserve the workspace and ask the operator to inspect it.")
  process.stderr.write("Scoped grant and pinned-start gate accepted. Only the operator can verify both serving images and provider access.\n")
  if (command === "doctor" || command === "reconnect") return 0
  return launch(command, report, expected)
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)) }
  catch (cause) {
    // Network errors and remote bodies can contain user data. Never print them.
    process.stderr.write((cause instanceof Problem ? cause.message : "Could not verify branch access. Check the trusted origin and try doctor again.") + "\n")
    process.exitCode = 1
  }
}
