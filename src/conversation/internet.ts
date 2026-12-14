import { sha256Hex } from "../control-auth"
import { installGitEgress } from "../git-egress-startup"
import { isBrokerTurn } from "../provider-channel/broker-key"
import { PROVIDER_PROXY_HOST } from "../provider-egress"
import { isProviderAccount } from "../agent-provider-store"
import { BROWSER_CONTAINER_ENV } from "../browser-mcp"
import { internetPolicy, type InternetPolicy } from "../internet-policy"
import type { HarnessSettings } from "../settings"
import { parseConversationKey } from "../tenancy"
import { policyHash, type WorkspaceEgressScope } from "../workspace-egress"

type Container = NonNullable<DurableObjectState["container"]>
type Binding = Pick<Container, "running" | "inspect">
type Platform = { container(): Binding | undefined; transportEnabled(): boolean }
type Workspace = { key?: string; settings(): Promise<HarnessSettings>; platform: Platform }
type Handlers = Pick<Container, "interceptAllOutboundHttp" | "interceptOutboundHttps">
type Loopback = (options: { props: WorkspaceEgressScope }) => Fetcher
const label = "internet-policy"
const ca = "/etc/cloudflare/certs/cloudflare-containers-ca.crt"
const filteredEntrypoint = [
  "/bin/sh", "-ec",
  `cp ${ca} /usr/local/share/ca-certificates/cloudflare-containers-ca.crt && update-ca-certificates && exec /app/entrypoint.sh`,
]

function workspaceAgent(key: string | undefined) {
  return isProviderAccount(key) ? undefined : parseConversationKey(key)
}

function checkSupport(container: Binding | undefined, hosted: boolean) {
  if (!container || hosted || typeof container.inspect !== "function") {
    throw new Error("Restricted Internet requires native Cloudflare Container enforcement")
  }
}

async function installFilter(ctx: Pick<DurableObjectState, "exports">, container: Handlers, props: WorkspaceEgressScope) {
  const handler: Loopback | undefined = Reflect.get(ctx.exports, "WorkspaceEgress")
  if (typeof handler !== "function" || !container.interceptAllOutboundHttp || !container.interceptOutboundHttps) {
    throw new Error("Internet filtering unsupported on this runtime")
  }
  const interceptor = handler({ props })
  await container.interceptAllOutboundHttp(interceptor)
  await container.interceptOutboundHttps("*", interceptor)
}

const brokerLabel = "provider-broker"

async function installBroker(ctx: Pick<DurableObjectState, "exports">, container: Container,
  options: ContainerStartupOptions, scope: { key: string; policies: InternetPolicy[]; hosted: boolean }): Promise<ContainerStartupOptions> {
  const { key, policies, hosted } = scope
  checkSupport(container, hosted)
  const token = options.env?.CONTROL_TOKEN
  const handler: ((input: { props: { key: string } }) => Fetcher) | undefined = Reflect.get(ctx.exports, "BrokerEgress")
  if (!token || policies.length || typeof handler !== "function" || !container.interceptOutboundHttp) {
    throw new Error("Native provider isolation unavailable")
  }
  await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, handler({ props: { key } }))
  return { ...options, env: { ...(options.env ?? {}), CONTROL_TOKEN: token }, enableInternet: false,
    labels: { ...options.labels, [brokerLabel]: await sha256Hex(key) } }
}

async function verifyBroker(key: string, settings: HarnessSettings, platform: Platform) {
  const container = platform.container()
  checkSupport(container, platform.transportEnabled())
  if (internetPolicy(settings).length) throw new Error("Workspace Internet policy changed")
  if (container?.running && (await container.inspect())?.labels?.[brokerLabel] !== await sha256Hex(key)) {
    throw new Error("Running provider isolation unavailable")
  }
  return false
}

/** Chromium runs outside the workspace interceptor, so the same host rules cannot be guaranteed. */
function withoutExternalBrowser(options: ContainerStartupOptions): ContainerStartupOptions {
  if (!options.env) return options
  if (options.env.CRAB_BROWSER_REQUIRED === "1") {
    throw new Error("A required Crab browser is incompatible with restricted workspace Internet")
  }
  const env = { ...options.env }
  for (const name of BROWSER_CONTAINER_ENV) delete env[name]
  return { ...options, env }
}

/** Called for every native start, including boot from a filesystem snapshot. */
export async function workspaceStartupOptions(ctx: Pick<DurableObjectState, "exports">, container: Container,
  workspace: Workspace, options: ContainerStartupOptions): Promise<ContainerStartupOptions> {
  const agent = workspaceAgent(workspace.key)
  if (!agent) return options
  // The container gets a short-lived scoped git grant, never the agent token.
  const gitProxyToken = workspace.key
    ? await installGitEgress(ctx, container, workspace.key, "fetch").catch(() => undefined)
    : undefined
  const withGit = gitProxyToken ? { ...options, env: { ...(options.env ?? {}), GIT_PROXY_TOKEN: gitProxyToken } } : options
  return policyStartupOptions({ ctx, container, workspace, agent, options: withGit })
}

async function policyStartupOptions({ ctx, container, workspace, agent, options }: {
  ctx: Pick<DurableObjectState, "exports">; container: Container; workspace: Workspace
  agent: NonNullable<ReturnType<typeof workspaceAgent>>; options: ContainerStartupOptions
}): Promise<ContainerStartupOptions> {
  const policies = internetPolicy(await workspace.settings())
  if (workspace.key && isBrokerTurn(workspace.key)) {
    return installBroker(ctx, container, withoutExternalBrowser(options), { key: workspace.key, policies, hosted: workspace.platform.transportEnabled() })
  }
  if (!policies.length) return options
  checkSupport(container, workspace.platform.transportEnabled())
  const hash = await policyHash(policies)
  const restricted = { ...withoutExternalBrowser(options), enableInternet: false, labels: { ...options.labels, [label]: hash } }
  if (policies.some(policy => policy.mode === "off")) return restricted
  await installFilter(ctx, container, { agent, policyHash: hash })
  return { ...restricted, entrypoint: filteredEntrypoint }
}

async function runningPolicyChanged(container: Binding | undefined, policies: InternetPolicy[], hosted: boolean) {
  if (policies.length) checkSupport(container, hosted)
  if (!container?.running || !container.inspect) return false
  const current = await container.inspect()
  if (!current && policies.length) throw new Error("Cannot verify running workspace Internet policy")
  const expected = policies.length ? await policyHash(policies) : undefined
  return current?.labels?.[label] !== expected
}

/** Cloudflare applies enableInternet at boot. Never infer the running policy from settings alone. */
export function internetChanged(key: string, settings: HarnessSettings, platform: Platform) {
  if (isBrokerTurn(key)) return verifyBroker(key, settings, platform)
  if (!workspaceAgent(key)) return false
  return runningPolicyChanged(platform.container(), internetPolicy(settings), platform.transportEnabled())
}

export async function assertWarmInternet({ key, settings, platform }: Workspace) {
  if (!key || !workspaceAgent(key)) return
  if (await internetChanged(key, await settings(), platform)) throw new Error("Workspace Internet changed. Restart required.")
}
