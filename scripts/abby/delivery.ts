import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { readBoundedJsonResponse } from "../../src/http-json"
import { parseConversationKey } from "../../src/tenancy"
import { workTurnURL } from "../../src/work-turn-link"
import type { SubmitBody } from "../../tools/cli/client"
import { publish, readReport, version, type Report } from "./queue"
import { rules } from "./review"

const target = z.object({
  CF_OPENCODE_URL: z.string().url().refine(value => value.startsWith("https://") && new URL(value).origin === value),
  ABOITEAU_API_KEY: z.string().regex(/^ska_v1_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/),
  OPERATOR_TOKEN: z.string().regex(/^[!-~]{1,4096}$/),
  ABBY_CONVERSATION: z.string().regex(/^tenant:[\w-]+:agent:[\w-]+:work-[0-9a-f-]{36}$/)
    .refine(key => z.uuidv4().safeParse(key.split(":work-").at(-1)).success),
  ABBY_MODEL: z.enum(["openai/gpt-6-luna", "opencode/deepseek-v4.1-flash"]),
  ABBY_MAX_DAILY_USD: z.coerce.number().positive().max(100_000),
})
type Target = z.infer<typeof target>
type Transport = (url: string, init: RequestInit) => Promise<Response>
const budget = z.object({ tenantID: z.string(), agentID: z.string(), dailyBudgetUSD: z.number().positive() })
const turn = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) })
const hash = (text: string) => createHash("sha256").update(text).digest("hex")

export function order(report: Report, model: string): SubmitBody {
  const cases = report.findings.slice(0, 6).map(({ rule }, index) =>
    ({ id: index + 1, rule, reason: rules[rule].reason, confidence: rules[rule].confidence }))
  return {
    delivery: "queue", model,
    idempotencyKey: "abby-" + hash(["chester-hill-solutions/cf-opencode", version, report.commit].join("/")),
    text: "Abby — Code Review. Triage these static review candidates for the engineering manager. " +
      "Use only the supplied facts. No tools, file or network access, changes, approvals or external actions. " +
      "Rank by ID. Give one conditional fix and one regression test each. Identify uncertainties. " +
      "No more than 300 words. " + JSON.stringify(cases),
  }
}

async function request(config: Target, send: Transport, path: string, options: { body?: SubmitBody; token?: string } = {}) {
  const { body, token = config.ABOITEAU_API_KEY } = options
  const response = await send(config.CF_OPENCODE_URL + path, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(12_000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error("Work unavailable")
  }
  return readBoundedJsonResponse(response, 64 * 1024, 5000)
}

async function checkBudget(config: Target, send: Transport) {
  const agent = parseConversationKey(config.ABBY_CONVERSATION)
  if (!agent) throw new Error("Missing Work scope")
  const endpoint = "/api/tenants/" + agent.tenantID + "/agents/" + agent.agentID + "/budget"
  const result = budget.parse(await request(config, send, endpoint, { token: config.OPERATOR_TOKEN }))
  if (agent.tenantID !== result.tenantID || agent.agentID !== result.agentID ||
      result.dailyBudgetUSD > config.ABBY_MAX_DAILY_USD) throw new Error("Review budget mismatch")
}

// Queue only on explicit invocation. Never approve a question, consume the reply,
// change a policy or infer a target. Uncertain attempts stay bound to one order.
export async function deliver(dir: string, commit: string, env: Record<string, string | undefined>, send: Transport = fetch) {
  if (env.CI || env.GITHUB_ACTIONS) throw new Error("Work submission disabled in CI")
  const config = target.parse(env)
  const report = readReport(dir, commit)
  if (!report.findings.length) throw new Error("No findings")
  const body = order(report, config.ABBY_MODEL)
  const conversation = config.ABBY_CONVERSATION
  const endpoint = "/api/conversations/" + encodeURIComponent(conversation) + "/messages"
  const digest = hash(JSON.stringify([config.CF_OPENCODE_URL, conversation, body]))
  const intent = join(dir, commit + ".intent")
  const receipt = join(dir, commit + ".turn")
  const url = (id: string) => workTurnURL(new URL(config.CF_OPENCODE_URL), conversation, id)
  const first = !existsSync(intent)
  if (first) {
    await checkBudget(config, send)
    publish(intent, { digest, at: Date.now() })
  }
  const saved = z.object({ digest: z.literal(digest), at: z.number() }).parse(JSON.parse(readFileSync(intent, "utf8")))
  if (existsSync(receipt)) return url(turn.parse(JSON.parse(readFileSync(receipt, "utf8"))).id)
  if (Date.now() - saved.at > 3_600_000) throw new Error("Reconcile in Work")
  if (!first) await checkBudget(config, send)
  const result = z.object({ turn }).parse(await request(config, send, endpoint, { body }))
  publish(receipt, { id: result.turn.id })
  return url(result.turn.id)
}
