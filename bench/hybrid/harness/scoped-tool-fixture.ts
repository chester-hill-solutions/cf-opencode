import type { ScopedTool, ScopedToolPlugin } from "../../../src/conversation/native-check-tools"

export function durableLedger() {
  const values = new Map<string, unknown>()
  return {
    async transaction<T>(callback: (transaction: {
      get<V = unknown>(key: string): Promise<V | undefined>
      put(key: string, value: unknown): Promise<void>
    }) => Promise<T>): Promise<T> {
      return callback({
        get: async <V>(key: string) => structuredClone(values.get(key)) as V | undefined,
        put: async (key, value) => { values.set(key, structuredClone(value)) },
      })
    },
  }
}

export async function registeredTools(...plugins: ScopedToolPlugin[]) {
  const tools = new Map<string, ScopedTool>()
  for (const plugin of plugins) {
    await plugin.setup({
      tool: { transform: async callback => callback({ add: tool => tools.set(tool.name, tool) }) },
    })
  }
  return tools
}
