import { backend } from "../blood/backend"

export interface ScopedTool {
  name: string
  description: string
  options: { codemode: true }
  input: Record<string, unknown>
  execute(input: unknown, context: unknown): Promise<{ content: string }>
}
export interface ScopedToolPlugin {
  id: string
  setup(context: { tool: { transform(register: (tools: { add(tool: ScopedTool): void }) => void): Promise<void> } }): Promise<void>
}

export function openCodeToolIdentity(context: unknown) {
  const identity = backend.nativeCheckToolsIdentity(context)
  if (!identity.ok) throw new Error(identity.error)
  return { sessionID: identity.sessionID, messageID: identity.messageID, callID: identity.callID }
}

function inputID(input: unknown, key: string) {
  const gate = backend.nativeCheckToolsInput(input, key)
  if (!gate.ok) throw new Error(gate.error)
  return gate.id
}

type ToolCall = ReturnType<typeof openCodeToolIdentity>
interface JobPort {
  start(revisionID: string, call: ToolCall): Promise<unknown>
  wait(requestID: string, sessionID: string, call: ToolCall): Promise<unknown>
}

/** Expose only the server-granted command and an operation-scoped receipt handle to CodeMode. */
export function nativeCheckTools(port: () => JobPort, onError?: (error: unknown) => Promise<void>): ScopedToolPlugin {
  return nativeJobTools(port, onError, false)
}

export function nativeWriterTools(port: () => JobPort, onError?: (error: unknown) => Promise<void>): ScopedToolPlugin {
  return nativeJobTools(port, onError, true)
}

function nativeJobTools(port: () => JobPort, onError: ((error: unknown) => Promise<void>) | undefined, writer: boolean): ScopedToolPlugin {
  const pluginID = backend.nativeCheckToolsPlan(writer).id
  return { id: pluginID, async setup(context) {
    await context.tool.transform(tools => {
      for (const descriptor of backend.nativeCheckToolsPlan(writer).tools) {
        const run = descriptor.kind === "start"
          ? (id: string, call: ToolCall) => port().start(id, call)
          : (id: string, call: ToolCall) => port().wait(id, call.sessionID, call)
        tools.add({
          name: descriptor.name,
          description: descriptor.description,
          options: descriptor.options,
          input: descriptor.input,
          async execute(input, context) {
            try {
              const id = inputID(input, descriptor.key)
              return { content: JSON.stringify(await run(id, openCodeToolIdentity(context))) }
            } catch (error) { await onError?.(error); throw error }
          },
        })
      }
    })
  } }
}
