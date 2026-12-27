import { providerOnboardingBackend as backend } from "../blood/api-provider-onboarding"
import { errorMessage } from "./mutation"
import { makeClient, portFetch } from "../opencode"
import { ConversationStore } from "../state"
import type { ConversationRuntime } from "./runtime"
import type { ConversationRuntimeAccess } from "./runtime-access"

type OpenCodeClient = ReturnType<typeof makeClient>

interface ReplyPlan {
  status: number
  body: string
}

function replyPlan(plan: ReplyPlan): Response {
  return Response.json(JSON.parse(plan.body), { status: plan.status })
}

export interface ConversationProviderOnboardingOptions {
  identity: { key(): string | undefined }
  runtime: Pick<ConversationRuntime, "port" | "pauseServer">
  access: Pick<ConversationRuntimeAccess, "useReady" | "useWarm">
  withClient<T>(operation: (client: OpenCodeClient) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  store: ConversationStore
}

/** Owns provider diagnostics, credentials exposure, and onboarding proxy requests. */
export class ConversationProviderOnboarding {
  private operations = 0

  constructor(private readonly options: ConversationProviderOnboardingOptions) {}

  get activeOperations(): number { return this.operations }

  private providerGate(operation: "credentials" | "status", request: Request): Response | undefined {
    const identityKey = this.options.identity.key() ?? ""
    const gate = operation === "credentials"
      ? backend.providerOnboardingCredentialsGate({ identityKey, method: request.method })
      : backend.providerOnboardingStatusGate({ identityKey, method: request.method })
    return gate.action === "proceed" ? undefined : replyPlan(gate)
  }

  /** Internal-only source for a new legacy conversation's provider credentials. */
  async providerCredentials(request: Request): Promise<Response> {
    const denied = this.providerGate("credentials", request)
    if (denied) return denied
    try {
      const credentials = await this.options.withClient((client) => client.credential.list(), false)
      return Response.json(backend.providerOnboardingFilterCredentials({ credentials }))
    } catch {
      return replyPlan(backend.providerOnboardingFailureReply({ operation: "credentials" }))
    }
  }

  async providerStatus(request: Request) {
    const denied = this.providerGate("status", request)
    if (denied) return denied
    try {
      const providers = await this.options.withClient((client) => client.integration.list(), false)
      return Response.json(backend.providerOnboardingStatusResult({ integrations: providers.data }))
    } catch {
      return replyPlan(backend.providerOnboardingFailureReply({ operation: "status" }))
    }
  }

  /** Read-only, secret-free provider diagnostics from the already warm runtime. */
  async debugProviders(): Promise<Response> {
    const state = await this.options.store.get()
    const gate = backend.providerOnboardingDebugGate({ sessionID: state.sessionID ?? null })
    if (gate.action === "empty") return replyPlan(gate)
    const sessionID = state.sessionID as string
    try {
      return await this.options.access.useWarm(async (port) => {
        const client = makeClient(portFetch(port))
        const session = await client.session.get({ sessionID })
        const location = { directory: session.location.directory }
        const [integrations, providers, models] = await Promise.all([
          client.integration.list({ location }),
          client.provider.list({ location }),
          client.model.list({ location }),
        ])
        const result = backend.providerOnboardingDebugProjection({
          session,
          integrations: integrations.data,
          providers: providers.data,
          models: models.data,
        })
        return Response.json(result)
      })
    } catch {
      return replyPlan(backend.providerOnboardingFailureReply({ operation: "diagnostics" }))
    }
  }

  /** Onboarding traffic: catalogues use the SDK; approved control paths are proxied. */
  async onboarding(pathname: string, request: Request): Promise<Response> {
    const route = backend.providerOnboardingRoute({
      identityKey: this.options.identity.key() ?? "",
      pathname,
      method: request.method,
    })
    const blocksSettingsRestart = route.blocksSettingsRestart
    if (blocksSettingsRestart) this.operations++
    try {
      try {
        if (route.action === "integrations") {
          const integrations = await this.options.withClient((client) => client.integration.list(), false)
          return Response.json(integrations)
        }
        if (route.action === "models") {
          const models = await this.options.withClient(
            (client) => client.model.list({ location: { directory: route.modelDirectory } }),
            false,
          )
          return Response.json(models)
        }
        const plan = backend.providerOnboardingProxyPlan({ path: route.path, method: request.method })
        const body = plan.readBody ? await request.text() : undefined
        return await this.options.access.useReady(async () => {
          const control = await this.options.runtime.port(plan.controlPort)
          const res = await control.fetch(plan.url, {
            method: plan.method,
            ...(body === undefined ? {} : { body }),
            signal: AbortSignal.timeout(plan.timeoutMs),
          })
          // Consume the complete control response while this runtime generation is borrowed.
          const bytes = await res.arrayBuffer()
          const response = backend.providerOnboardingResponsePlan({
            path: route.path,
            status: res.status,
            byteLength: bytes.byteLength,
          })
          if (response.pauseServer) this.options.runtime.pauseServer()
          const headers = new Headers(res.headers)
          for (const header of response.deleteHeaders) headers.delete(header)
          return new Response(response.body === "bytes" ? bytes : null, { status: res.status, headers })
        })
      } catch (error) {
        return replyPlan(backend.providerOnboardingFailureReply({
          operation: "onboarding",
          error: errorMessage(error),
        }))
      }
    } finally {
      if (blocksSettingsRestart) this.operations--
    }
  }
}
