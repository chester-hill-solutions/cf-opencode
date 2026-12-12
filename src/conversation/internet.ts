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
  const policies = internetPolicy(await workspace.settings())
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
  if (!workspaceAgent(key)) return false
  return runningPolicyChanged(platform.container(), internetPolicy(settings), platform.transportEnabled())
}

export async function assertWarmInternet({ key, settings, platform }: Workspace) {
  if (!key || !workspaceAgent(key)) return
  if (await internetChanged(key, await settings(), platform)) throw new Error("Workspace Internet changed. Restart required.")
}
