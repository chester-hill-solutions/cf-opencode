import { routeFetch, type RequestTrace } from "../src/fetch-router"
import { logEvent } from "../src/log"
import type { ProviderProxyConfig } from "../src/provider-proxy-config"

// A synthetic agent consuming only the host's generated runtime configuration.
// Never emit the environment, scoped token, exception text or request body.
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}") as ProviderProxyConfig
const settings = config.providers["aboiteau-proxy"]?.settings
if (!settings || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(settings.baseURL)) throw new Error("Expected loopback broker")
if (JSON.stringify(process.env).includes("qualification-private-")) throw new Error("Credential marker in child environment")
const request = new Request(settings.baseURL + "/chat/completions", {
  method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
  headers: { authorization: "Bearer " + settings.apiKey, "content-type": "application/json" },
  body: JSON.stringify({ model: "portable", messages: [], stream: false }),
})
const traces: RequestTrace[] = []
const response = await routeFetch(request, () => fetch(request), { trace: entry => traces.push(entry) })
logEvent("qualification.response", { status: response.status })
console.log(JSON.stringify({ status: response.status, output: await response.text(), traces }))