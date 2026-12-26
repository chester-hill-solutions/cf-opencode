import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { check, pending, queueDir, readReport } from "../scripts/abby/queue"
import { reviewFile } from "../scripts/abby/review"
import { deliver } from "../scripts/abby/delivery"
import { install } from "../scripts/abby/install"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim()
}

function repository() {
  const root = mkdtempSync(join(tmpdir(), "abby local "))
  roots.push(root)
  git(root, "init", "-q", "--template=")
  mkdirSync(join(root, "src"))
  return root
}

const marker = "synthetic_private_content"
const file = "src/payment-route.ts"
const handler = (body: string) => `
  export async function paymentRoute(request: Request, env: Env) {
    if (request.method !== "POST") return new Response(null, { status: 405 })
    ${body}
    return save()
  }`
const missing = handler(`// authenticateRequest(request, env); logEvent("${marker}")`)
const good = handler('const auth = await authenticateRequest(request, env); if (!auth.ok) return auth.response; logEvent("action.started")')

function commit(root: string, text: string, name = file) {
  writeFileSync(join(root, name), text)
  git(root, "add", name)
  git(root, "commit", "-qm", marker)
  return git(root, "rev-parse", "HEAD")
}

test("review distinguishes new gaps from comments, inherited debt and guarded Worker actions", () => {
  expect(reviewFile(file, "", good)).toEqual([])
  expect(reviewFile(file, good, missing)).toEqual([
    { rule: "access", line: 3 }, { rule: "telemetry", line: 3 },
  ])
  expect(reviewFile(file, missing, "\n" + missing)).toEqual([])
  expect(reviewFile(file, "", 'env.SETTINGS.getByName("global")')).toEqual([{ rule: "tenancy", line: 1 }])
  const dispatch = (route: string) => "function apiRoute(request: Request) {" + route + "return withApiAccess(request, () => handleApi())}"
  expect(reviewFile("src/index.ts", dispatch(""), dispatch("if (newPath) return handleExport(request);"))).toEqual([
    { rule: "dispatch", line: 1 },
  ])
  expect(reviewFile("src/request-middleware.ts", "authenticateRequest(req, env)", "")).toEqual([
    { rule: "middleware", line: 1, parent: true },
  ])
  expect(reviewFile("src/conversation/checkpoints.ts", '\nwithSpan("conversation.checkpoint", fn)', "")).toEqual([
    { rule: "signal", line: 2, parent: true },
  ])
})

test("the queue uses committed blobs, filters irrelevant edits, omits raw text and deduplicates repeats", () => {
  const root = repository()
  const dir = queueDir(root)
  commit(root, marker, "README.md")
  expect(check(root).files).toBe(0)
  expect(existsSync(dir)).toBe(false)
  const sha = commit(root, missing)
  writeFileSync(join(root, file), good)
  const report = check(root)
  expect(report.findings.length).toBe(2)
  expect(check(root, sha)).toEqual(report)
  expect(pending(dir)).toEqual([sha])
  expect(readFileSync(join(dir, sha + ".json"), "utf8")).not.toContain(marker)
  expect(() => check(root, "--help")).toThrow()
  expect(() => check(root, "0".repeat(40))).toThrow()
})

test("an opted-in hook handles linked worktrees, ignores checkout code and preserves commits on failures", async () => {
  const root = repository()
  await install(root)
  const dir = queueDir(root)
  const sha = commit(root, missing)
  expect(pending(dir)).toEqual([sha])
  const linked = join(root, "other")
  git(root, "worktree", "add", "--detach", linked)
  writeFileSync(join(linked, "bunfig.toml"), 'preload = ["./untrusted.ts"]')
  writeFileSync(join(linked, "untrusted.ts"), 'throw new Error("must not load")')
  const next = commit(linked, 'env.SETTINGS.getByName("global")')
  expect(pending(queueDir(linked)).sort()).toEqual([sha, next].sort())
  const large = commit(linked, "x".repeat(300_000))
  expect(() => check(linked, large)).toThrow()
  expect(git(linked, "rev-parse", "HEAD")).toBe(large)
  expect(pending(dir)).toHaveLength(2)
}, 20_000)

test("installation preserves existing hooks and custom paths", async () => {
  const root = repository()
  const hooks = join(root, ".git", "hooks")
  mkdirSync(hooks, { recursive: true })
  const hook = join(hooks, "post-commit")
  writeFileSync(hook, marker)
  await expect(install(root)).rejects.toThrow("Existing hook")
  expect(readFileSync(hook, "utf8")).toBe(marker)
  git(root, "config", "core.hooksPath", ".custom")
  await expect(install(root)).rejects.toThrow("Custom hooks path")
})

const config = {
  CF_OPENCODE_URL: "https://review.example.invalid",
  ABOITEAU_API_KEY: "ska_v1_" + "a".repeat(24) + "_" + "A".repeat(43), OPERATOR_TOKEN: "synthetic-operator-key",
  ABBY_CONVERSATION: "tenant:team:agent:review:work-" + crypto.randomUUID(),
  ABBY_MODEL: "openai/gpt-6-luna", ABBY_MAX_DAILY_USD: "1",
}
const budget = { tenantID: "team", agentID: "review", dailyBudgetUSD: 1 }

test("a lost acknowledgement reuses the same bounded Work order and exact target", async () => {
  const root = repository()
  const sha = commit(root, missing.repeat(6))
  const dir = queueDir(root)
  check(root)
  const requests: string[] = []
  const send = async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error")
    if (url.endsWith("/api/tenants/team/agents/review/budget")) return Response.json(budget)
    expect(url).toBe(config.CF_OPENCODE_URL + "/api/conversations/" + encodeURIComponent(config.ABBY_CONVERSATION) + "/messages")
    requests.push(String(init.body))
    if (requests.length === 1) throw new Error(marker)
    return Response.json({ turn: { id: "turn_1" }, ignored: marker })
  }
  await expect(deliver(dir, sha, config, send)).rejects.toThrow()
  await expect(deliver(dir, sha, { ...config, ABBY_MODEL: "opencode/deepseek-v4.1-flash" }, send)).rejects.toThrow()
  const link = await deliver(dir, sha, config, send)
  expect(link).toContain("turn=turn_1")
  expect(await deliver(dir, sha, config, send)).toBe(link)
  expect(requests).toHaveLength(2)
  expect(requests[0]).toBe(requests[1])
  const request = requests[0] ?? ""
  const order = JSON.parse(request)
  expect(order.delivery).toBe("queue")
  expect(order.model).toBe(config.ABBY_MODEL)
  expect(order.idempotencyKey).toMatch(/^abby-[a-f0-9]{64}$/)
  expect(order.text.match(/"id":/g)).toHaveLength(6)
  expect(order.text).toContain("Abby")
  for (const text of [marker, file, config.ABOITEAU_API_KEY, config.OPERATOR_TOKEN, sha, config.ABBY_CONVERSATION]) {
    expect(request).not.toContain(text)
    expect(readFileSync(join(dir, sha + ".intent"), "utf8")).not.toContain(text)
    expect(readFileSync(join(dir, sha + ".turn"), "utf8")).not.toContain(text)
  }
  expect(pending(dir)).toEqual([])
  expect(readReport(dir, sha).findings).toHaveLength(12)
})

test("no implicit submissions, permission changes, cross-agent or unbudgeted delivery", async () => {
  const root = repository()
  const sha = commit(root, missing)
  const dir = queueDir(root)
  check(root)
  let calls = 0
  const denied = async () => { calls++; return Response.json(budget) }
  for (const overrides of [{ ABOITEAU_API_KEY: "" }, { OPERATOR_TOKEN: "" }, { CI: "1" }, { ABBY_CONVERSATION: "demo" }, { ABBY_MODEL: "unknown" },
    { CF_OPENCODE_URL: "http://review.example.invalid" }, { ABBY_MAX_DAILY_USD: "0" }]) {
    await expect(deliver(dir, sha, { ...config, ...overrides }, denied)).rejects.toThrow()
  }
  expect(calls).toBe(0)
  for (const overrides of [{ dailyBudgetUSD: 0 }, { dailyBudgetUSD: 2 }, { agentID: "other" }, { tenantID: "other" }]) {
    const send = async (_url: string, init: RequestInit) => {
      if (init.method !== "GET") calls++
      return Response.json({ ...budget, ...overrides })
    }
    await expect(deliver(dir, sha, config, send)).rejects.toThrow()
  }
  expect(calls).toBe(0)
  expect(pending(dir)).toEqual([sha])
})

test("a damaged queue entry cannot inject instructions and a failed acknowledgement never records a turn", async () => {
  const root = repository()
  const sha = commit(root, missing)
  const dir = queueDir(root)
  const report = check(root)
  const path = join(dir, sha + ".json")
  writeFileSync(path, JSON.stringify({ ...report, findings: [{ file, rule: marker, line: 1 }] }))
  let calls = 0
  const send = async (_url: string, init: RequestInit) => {
    calls++
    if (init.method === "GET") return Response.json(budget)
    expect(String(init.body)).not.toContain(marker)
    return Response.json({ error: marker }, { status: 403 })
  }
  await expect(deliver(dir, sha, config, send)).rejects.toThrow()
  expect(calls).toBe(0)
  writeFileSync(path, JSON.stringify(report))
  await expect(deliver(dir, sha, config, send)).rejects.toThrow("Work unavailable")
  expect(calls).toBe(2)
  expect(pending(dir)).toEqual([sha])
  expect(existsSync(join(dir, sha + ".turn"))).toBe(false)
})
