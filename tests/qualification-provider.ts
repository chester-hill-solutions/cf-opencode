import { ai } from "../runtime/opencode/node_modules/@opencode/ai/dist/index.js"
import * as chat from "../runtime/opencode/node_modules/@opencode/ai/dist/providers/openai-compatible.js"
import { routeFetch, type RequestTrace } from "../src/fetch-router"
import { logEvent } from "../src/log"
import type { ProviderProxyConfig } from "../src/provider-proxy-config"

// Use the installed OpenCode provider client and only the host-generated config.
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}") as ProviderProxyConfig
const settings = config.providers["aboiteau-proxy"]?.settings
if (!settings || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(settings.baseURL)) throw new Error("Expected loopback broker")
if (JSON.stringify(process.env).includes("qualification-private-")) throw new Error("Credential marker in child environment")
const traces: RequestTrace[] = []
let output = ""
async function transport(url: Request | URL | string, init?: RequestInit) {
  const options = { ...init, redirect: "manual" as const, signal: AbortSignal.timeout(5000) }
  const request = url instanceof Request ? new Request(url, options) : new Request(String(url), options)
  if (request.url !== settings?.baseURL + "/chat/completions") throw new Error("Unexpected provider route")
  const response = await routeFetch(request, () => fetch(request), { trace: entry => traces.push(entry) })
  logEvent("qualification.response", { status: response.status })
  output = await response.clone().text()
  return response
}
const result = await ai.generate({
  model: chat.model("portable", settings), prompt: "Test", http: { fetch: Object.assign(transport, { preconnect() {} }) },
}).catch(() => undefined)
const text = result?.message.content.map(part => part.type === "text" ? part.text : "").join("")
console.log(JSON.stringify({ output, traces, text }))