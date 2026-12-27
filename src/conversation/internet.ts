import { sha256Hex } from "../control-auth"
import { installGitEgress } from "../git-egress-startup"
import { PROVIDER_PROXY_HOST } from "../provider-egress"
import { BROWSER_CONTAINER_ENV } from "../browser-mcp"
import { internetPolicy, type InternetPolicy } from "../internet-policy"
import type { HarnessSettings } from "../settings"
import { policyHash, type WorkspaceEgressScope } from "../workspace-egress"
import { conversationInternetBackend as backend } from "../blood/api-conversation-internet"

type Container = NonNullable<DurableObjectState["container"]>
type Binding = Pick<Container, "running" | "inspect">
type Platform = { container(): Binding | undefined; transportEnabled(): boolean }
type Workspace = { key?: string; settings(): Promise<HarnessSettings>; platform: Platform }
type Handlers = Pick<Container, "interceptAllOutboundHttp" | "interceptOutboundHttps">
type Loopback = (options: { props: WorkspaceEgressScope }) => Fetcher

let cachedConstants: ReturnType<typeof backend.conversationInternetConstants> | undefined
function internetConstants() {
  return cachedConstants ??= backend.conversationInternetConstants()
}

function checkSupport(container: Binding | undefined, hosted: boolean) {
  const containerPresent = Boolean(container)
  const inspectIsFunction = containerPresent && !hosted
    ? typeof (container as Binding).inspect === "function"
    : false
  const gate = backend.conversationInternetSupportGate({ containerPresent, hosted, inspectIsFunction })
  if (gate.error) throw new Error(gate.error)
}

function labelMismatch(observed: unknown, expected: string | undefined) {
  return backend.conversationInternetLabelMismatch({
    observedPresent: observed !== undefined,
    observed: observed === undefined ? null : observed,
    expectedPresent: expected !== undefined,
    expected: expected ?? "",
  }).mismatch
}

async function brokerLabelMismatch(observed: unknown, key: string) {
  return labelMismatch(observed, await sha256Hex(key))
}

async function installFilter(ctx: Pick<DurableObjectState, "exports">, container: Handlers, props: WorkspaceEgressScope) {
  const handler: Loopback | undefined = Reflect.get(ctx.exports, internetConstants().filterHandler)
  const handlerIsFunction = typeof handler === "function"
  const interceptAll = handlerIsFunction ? Boolean(container.interceptAllOutboundHttp) : false
  const interceptHttps = handlerIsFunction && interceptAll ? Boolean(container.interceptOutboundHttps) : false
  const plan = backend.conversationInternetFilterPlan({ handlerIsFunction, interceptAll, interceptHttps })
  if (plan.error) throw new Error(plan.error)
  let interceptor: Fetcher | undefined
  if (plan.effects[0] === "interceptor") interceptor = (handler as Loopback)({ props })
  if (plan.effects[1] === "intercept_all") await container.interceptAllOutboundHttp(interceptor as Fetcher)
  if (plan.effects[2] === "intercept_https") await container.interceptOutboundHttps(plan.httpsHost, interceptor as Fetcher)
}

async function installBroker(ctx: Pick<DurableObjectState, "exports">, container: Container,
  options: ContainerStartupOptions, scope: { key: string; policies: InternetPolicy[]; hosted: boolean }): Promise<ContainerStartupOptions> {
  const { key, policies, hosted } = scope
  checkSupport(container, hosted)
  const token = options.env?.CONTROL_TOKEN
  const handler: ((input: { props: { key: string } }) => Fetcher) | undefined =
    Reflect.get(ctx.exports, internetConstants().brokerHandler)
  const handlerIsFunction = typeof handler === "function"
  const interceptOutboundHttp = Boolean(token) && policies.length === 0 && handlerIsFunction
    ? Boolean(container.interceptOutboundHttp)
    : false
  const gate = backend.conversationInternetBrokerGate({
    token: token === undefined ? null : token,
    policyCount: policies.length,
    handlerIsFunction,
    interceptOutboundHttp,
  })
  if (gate.error) throw new Error(gate.error)
  await container.interceptOutboundHttp(PROVIDER_PROXY_HOST,
    (handler as (input: { props: { key: string } }) => Fetcher)({ props: { key } }))
  return {
    ...options,
    env: { ...(options.env ?? {}), [gate.envKey]: token as string },
    enableInternet: gate.enableInternet,
    labels: { ...options.labels, [gate.brokerLabel]: await sha256Hex(key) },
  }
}

async function verifyBroker(key: string, settings: HarnessSettings, platform: Platform) {
  const container = platform.container()
  checkSupport(container, platform.transportEnabled())
  const policies = internetPolicy(settings)
  const policyGate = backend.conversationInternetBrokerVerifyGate({ policyCount: policies.length })
  if (policyGate.error) throw new Error(policyGate.error)
  if (container?.running) {
    const current = await container.inspect()
    const observed = current?.labels?.[internetConstants().brokerLabel]
    if (await brokerLabelMismatch(observed, key)) throw new Error(internetConstants().brokerRunningError)
  }
  return false
}

/** Chromium runs outside the workspace interceptor, so the same host rules cannot be guaranteed. */
function withoutExternalBrowser(options: ContainerStartupOptions): ContainerStartupOptions {
  const envPresent = Boolean(options.env)
  if (!envPresent) {
    backend.conversationInternetBrowserPlan({
      envPresent: false, envKeys: [], required: null, names: [],
    })
    return options
  }
  const required = (options.env as Record<string, unknown>).CRAB_BROWSER_REQUIRED
  const gate = backend.conversationInternetBrowserPlan({
    envPresent: true, envKeys: [], required, names: [],
  })
  if (gate.action === "error") throw new Error(gate.error)
  const copy = { ...(options.env as Record<string, unknown>) }
  const plan = backend.conversationInternetBrowserPlan({
    envPresent: true,
    envKeys: Object.keys(copy),
    required: null,
    names: [...BROWSER_CONTAINER_ENV],
  })
  const next: Record<string, unknown> = {}
  for (const name of plan.keys) next[name] = copy[name]
  return { ...options, env: next as ContainerStartupOptions["env"] }
}

/** Called for every native start, including boot from a filesystem snapshot. */
export async function workspaceStartupOptions(ctx: Pick<DurableObjectState, "exports">, container: Container,
  workspace: Workspace, options: ContainerStartupOptions): Promise<ContainerStartupOptions> {
  const keyPlan = backend.conversationInternetKeyPlan({ key: workspace.key })
  if (!keyPlan.workspace) return options
  // The container gets a short-lived scoped git grant, never the agent token.
  const gitProxyToken = workspace.key
    ? await installGitEgress(ctx, container, workspace.key, "fetch").catch(() => undefined)
    : undefined
  if (gitProxyToken) options = { ...options, env: { ...(options.env ?? {}), GIT_PROXY_TOKEN: gitProxyToken } }
  const policies = internetPolicy(await workspace.settings())
  const keyTruthy = Boolean(workspace.key)
  let broker = false
  if (keyTruthy) {
    broker = backend.conversationInternetKeyPlan({ key: workspace.key }).broker
  }
  const startup = backend.conversationInternetStartupPlan({ broker, policies })
  if (startup.action === "broker") {
    return installBroker(ctx, container, withoutExternalBrowser(options), {
      key: workspace.key as string, policies, hosted: workspace.platform.transportEnabled(),
    })
  }
  if (startup.action === "unchanged") return options
  checkSupport(container, workspace.platform.transportEnabled())
  const hash = await policyHash(policies)
  const restricted = {
    ...withoutExternalBrowser(options),
    enableInternet: startup.enableInternet,
    labels: { ...options.labels, [startup.policyLabel]: hash },
  }
  if (startup.hasOff) return restricted
  await installFilter(ctx, container, { agent: keyPlan.agent as WorkspaceEgressScope["agent"], policyHash: hash })
  return { ...restricted, entrypoint: startup.entrypoint }
}

async function runningPolicyChanged(container: Binding | undefined, policies: InternetPolicy[], hosted: boolean) {
  if (policies.length) checkSupport(container, hosted)
  const containerPresent = Boolean(container)
  const running = containerPresent && Boolean((container as Binding).running)
  const inspectPresent = running && Boolean((container as Binding).inspect)
  const gate = backend.conversationInternetRunningGate({ containerPresent, running, inspectPresent })
  if (gate.action === "return_false") return false
  const current = await (container as Binding).inspect()
  const verify = backend.conversationInternetRunningVerify({
    currentTruthy: Boolean(current),
    policyCount: policies.length,
  })
  if (verify.error) throw new Error(verify.error)
  const expected = verify.hashRequired ? await policyHash(policies) : undefined
  return labelMismatch(current?.labels?.[internetConstants().policyLabel], expected)
}

/** Cloudflare applies enableInternet at boot. Never infer the running policy from settings alone. */
export function internetChanged(key: string, settings: HarnessSettings, platform: Platform) {
  const keyPlan = backend.conversationInternetKeyPlan({ key })
  if (keyPlan.broker) return verifyBroker(key, settings, platform)
  if (!keyPlan.workspace) return false
  return runningPolicyChanged(platform.container(), internetPolicy(settings), platform.transportEnabled())
}

export async function assertWarmInternet({ key, settings, platform }: Workspace) {
  const keyPlan = backend.conversationInternetKeyPlan({ key })
  if (!key || !keyPlan.workspace) return
  if (await internetChanged(key, await settings(), platform)) {
    throw new Error(internetConstants().restartRequiredError)
  }
}
