import { usageLogResponse } from "./usage-log"
import { accountingPolicyConfig, accountingPolicyStart } from "./accounting-policy"

export interface Message {
  id: string
  type: "user" | "assistant" | "model-switched"
  content?: Array<{ type: string; text: string }>
  time?: { created?: number; completed?: number }
  finish?: string
  cost?: number
  tokens?: { input?: number; output?: number }
  error?: { message: string }
}

export const user = (id: string, text: string): Message => ({ id, type: "user", content: [{ type: "text", text }] })
export const assistant = (id: string, text: string, finish = "stop"): Message => ({
  id, type: "assistant", content: [{ type: "text", text }], time: { created: 1, completed: 2 }, finish,
})
export const failed = (id: string, error: string): Message => ({
  id, type: "assistant", content: [], error: { message: error },
  time: { created: Date.now() + 1, completed: Date.now() + 2 }, finish: "error",
  cost: 0.01, tokens: { input: 1, output: 0 },
})

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function controlResponse(url: URL): Response | undefined {
  if (url.pathname === "/status") return json({ initialized: true })
  if (url.pathname === "/configure") return json({ ok: true })
  if (url.pathname === "/start") return json(accountingPolicyStart)
  if (url.pathname === "/checkpoint") return new Response(null, { status: 204 })
  return undefined
}

function contextResponse(
  url: URL,
  prompted: boolean,
  options: { beforePrompt: Message[]; afterPrompt: () => Message[] },
  input: Request | string | URL,
): Response | undefined {
  if (url.pathname === "/api/session/ses_retry/context") {
    return json({ data: prompted ? options.afterPrompt() : options.beforePrompt })
  }
  if (url.pathname === "/api/experimental/session/ses_retry/log") {
    return usageLogResponse(input, "ses_retry", prompted ? options.afterPrompt() : options.beforePrompt)
  }
  return undefined
}

function runtimeResponse(
  url: URL,
  prompted: boolean,
  options: { beforePrompt: Message[]; afterPrompt: () => Message[]; counters: { prompts: number }; prompt: () => void },
  input: Request | string | URL,
): Response | undefined {
  if (url.pathname === "/api/config") return json(accountingPolicyConfig)
  if (url.pathname === "/api/session" || url.pathname === "/api/session/ses_retry") return json({ data: { id: "ses_retry" } })
  if (url.pathname === "/api/session/ses_retry/model") return new Response(null, { status: 204 })
  if (url.pathname === "/api/session/ses_retry/prompt") {
    options.counters.prompts++
    options.prompt()
    return json({ data: {} })
  }
  if (url.pathname === "/api/session/ses_retry/permission") return json({ data: [] })
  if (url.pathname === "/api/event") return new Response("", { status: 200 })
  return contextResponse(url, prompted, options, input)
}

export function fakeContainer(options: {
  beforePrompt: Message[]
  afterPrompt: () => Message[]
  counters: { prompts: number; sent?: unknown[] }
  onPrompt?: () => void
}) {
  let prompted = false
  const runtime = { ...options, prompt: () => { prompted = true; options.onPrompt?.() } }
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
      if (input instanceof Request && url.pathname.endsWith("/prompt")) options.counters.sent?.push(await input.json())
      const response = port === 4001 ? controlResponse(url) : runtimeResponse(url, prompted, runtime, input)
      return response ?? json({ error: "not found" }, 404)
    },
  })
}
