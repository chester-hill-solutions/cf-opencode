import { writeFileSync } from "node:fs"
import { providerProxyConfig, type ProviderProxyConfig } from "../src/provider-proxy-config"
import { localProviderProxy } from "./portable-provider-proxy"

export interface PortableProviderRuntime {
  config: ProviderProxyConfig
  model: string
  configPath?: string
  close(): Promise<void>
}

/** Start the loopback provider proxy and write the single-alias runtime config. */
export async function startPortableProvider(root: string, options: { alias?: string; configPath?: string } = {}): Promise<PortableProviderRuntime> {
  const alias = options.alias ?? "portable"
  const proxy = await localProviderProxy(root, alias)
  const config = providerProxyConfig(alias, proxy.token)
  if (options.configPath) writeFileSync(options.configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("ABOITEAU_PROVIDER_") && name !== "ABOITEAU_PROVIDER_MODEL") delete process.env[name]
  }
  return { config, model: config.model, ...(options.configPath ? { configPath: options.configPath } : {}), close: proxy.close }
}