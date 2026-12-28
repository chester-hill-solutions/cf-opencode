import { providerProxyBaseURL } from "./provider-proxy-base"
import { channelModel } from "./provider-channel/types"
import { config as proxy, providerEgressBackend } from "./blood/api-provider-egress"

export interface ProviderProxyConfig {
  model: string
  providers: Record<string, {
    name: string
    package: string
    settings: { baseURL: string; apiKey: string }
    models: Record<string, {
      name: string
      limit: { context: number; output: number }
    }>
  }>
}

/** Build the single-provider OpenCode config for the scoped egress credential. */
export function providerProxyConfig(model: string, token: string): ProviderProxyConfig {
  providerEgressBackend.validateConfig(model, token)

  return {
    model: `${proxy.id}/${model}`,
    providers: {
      [proxy.id]: {
        name: proxy.providerName,
        package: proxy.providerPackage,
        settings: {
          baseURL: `${providerProxyBaseURL()}/v1`,
          apiKey: token,
        },
        models: {
          [model]: {
            name: proxy.modelName,
            // Leave room for OpenCode's installed system and tool definitions.
            limit: { context: proxy.context, output: proxy.output },
          },
        },
      },
    },
  }
}

/** The root control process constructs the route. Clients cannot inject
 * provider packages, arbitrary origins or unscoped account credentials. */
export function brokerConfig(model?: string, token?: string) {
  if (token === undefined) return
  const config = providerProxyConfig(channelModel, token)
  if (config.model !== model) throw new TypeError(proxy.aliasError)
  return config
}
