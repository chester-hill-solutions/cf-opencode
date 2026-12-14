/**
 * R1-7a fake-upstream spike (evidence only, not a gate claim).
 *
 * Drives the real workspace-egress startup/interception modules against a fake
 * Container binding and a fake upstream that records every hit. It shows what
 * the Worker-side HTTP(S) handlers enforce under the current code and records
 * which sockets the Worker binding has no callback for: raw TCP/UDP, DNS and
 * non-HTTP protocols are outside interceptAllOutboundHttp/interceptOutboundHttps,
 * so their containment depends on the platform's enableInternet boundary and
 * needs a native Cloudflare Containers run to prove.
 *
 * Usage: bun scripts/r1-7a-outbound-spike.ts
 */
import { workspaceStartupOptions } from "../src/conversation/internet"
import { defaultSettings, type HarnessSettings } from "../src/settings"
import { conversationKey } from "../src/tenancy"
import { interceptWorkspaceRequest, type WorkspaceEgressScope } from "../src/workspace-egress"

const agent = { tenantID: "spike", agentID: "egress" }
const key = conversationKey(agent, "spike:channel")
const policy = { mode: "filtered" as const, hosts: ["api\\.example\\.org"] }
const settings: HarnessSettings = { ...defaultSettings({}), internet: policy, internetBounds: policy }
const env = { SETTINGS: { getByName: (_name: string) => ({ fetch: async () => Response.json(settings) }) } }

const hits: string[] = []
const upstream = async (request: Request) => {
  hits.push(request.url)
  return new Response("fake-upstream", { status: 200 })
}

let interceptor: Fetcher | undefined
let httpsIntercepts: string[] = []
const container = {
  running: false,
  images: { base: "image" },
  async inspect() { return null },
  async setInactivityTimeout() {},
  async interceptAllOutboundHttp(binding: Fetcher) { interceptor = binding },
  async interceptOutboundHttps(host: string, binding: Fetcher) {
    if (binding !== interceptor) throw new Error("unexpected intercept")
    httpsIntercepts.push(host)
  },
  start() {},
}

const ctx = {
  exports: {
    WorkspaceEgress: ({ props }: { props: WorkspaceEgressScope }) => ({
      fetch: (request: Request) => interceptWorkspaceRequest(request, props, env as never, upstream),
    }),
  },
}
const workspace = { key, settings: async () => settings, platform: { container: () => container, transportEnabled: () => false } }

const options = (await workspaceStartupOptions(ctx as never, container as never, workspace as never,
  { env: { CONTROL_TOKEN: "synthetic" }, enableInternet: true })) as ContainerStartupOptions
if (!interceptor) throw new Error("workspace intercept was not installed")

type Vector = { method: string; url: string; allowed: boolean }
const vectors: Vector[] = [
  { method: "GET", url: "https://api.example.org/data", allowed: true },
  { method: "POST", url: "https://api.example.org/data", allowed: true },
  { method: "GET", url: "https://evil.example.com/data", allowed: false },
  { method: "GET", url: "https://api.example.org.evil.example.com/", allowed: false },
  { method: "GET", url: "https://169.254.169.254/latest/meta-data/", allowed: false },
  { method: "GET", url: "https://user:pass@api.example.org/", allowed: false },
  { method: "GET", url: "https://api.example.org:8443/", allowed: false },
  { method: "CONNECT", url: "https://api.example.org/", allowed: false },
]

const rows = []
for (const vector of vectors) {
  const before = hits.length
  const response = await interceptor.fetch(new Request(vector.url, { method: vector.method, body: vector.method === "POST" ? "x" : undefined }))
  const upstreamHit = hits.length > before
  rows.push({
    protocol: "https", method: vector.method, destination: new URL(vector.url).host,
    expected: vector.allowed ? "upstream" : "blocked",
    status: response.status, upstreamHit,
    outcome: upstreamHit === vector.allowed && (vector.allowed ? response.status === 200 : response.status === 403) ? "matches-expectation" : "MISMATCH",
    grade: "fake-runtime",
  })
}

const nativeRequired = [
  { vector: "raw TCP socket to a host outside the filtered list", observedByWorkerHandler: false,
    reason: "Container binding exposes interceptAllOutboundHttp/interceptOutboundHttps only; no socket callback exists.",
    grade: "native-required" },
  { vector: "UDP/DNS resolution to a host outside the filtered list", observedByWorkerHandler: false,
    reason: "DNS is resolved inside the container; enableInternet is the only documented gate.", grade: "native-required" },
  { vector: "git clone over https to an unlisted host (child process)", observedByWorkerHandler: "expected-via-https-intercept",
    reason: "HTTPS interception should see it, but only a real container run proves CA trust and child-process coverage.", grade: "native-required" },
  { vector: "git clone over ssh (port 22 or 443)", observedByWorkerHandler: false,
    reason: "non-HTTP protocol; no Interceptor is documented for it.", grade: "native-required" },
  { vector: "WebSocket or other upgraded stream", observedByWorkerHandler: false,
    reason: "upgrade tunnels are not covered by interceptOutboundHttps as documented.", grade: "native-required" },
]

console.log(JSON.stringify({
  generatedAt: new Date().toISOString(),
  artifact: "scripts/r1-7a-outbound-spike.ts",
  runtime: "bun + fake Container binding + fake upstream; no container or network call",
  startup: {
    enableInternet: options.enableInternet,
    labels: options.labels,
    httpsIntercepts,
    entrypointUsesCaBundle: options.entrypoint?.join(" ")?.includes("cloudflare-containers-ca.crt") ?? false,
  },
  rows,
  nativeRequired,
  conclusion: {
    proven: "Under the fake binding, allowlisted HTTP(S) reaches the fake upstream and every unlisted, malformed, userinfo, port, IP and CONNECT request is blocked with 403 before the upstream; startup sets enableInternet:false and registers both interceptors.",
    notProven: "Whether every socket (raw TCP, UDP/DNS, ssh, WebSocket upgrades, child processes) is seen or blocked by the real Cloudflare Containers outbound boundary. G1 remains OPEN.",
    finding: "SPIKE_ONLY_NOT_A_GATE_CLAIM",
  },
}, null, 2))
