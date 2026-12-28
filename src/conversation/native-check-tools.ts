import { nativeCheckToolsBackend as backend } from "../blood/api-native-check-tools"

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

export interface NativeToolCall { sessionID: string; messageID: string; callID: string }

export function openCodeToolIdentity(context: unknown): NativeToolCall {
  const identity = backend.nativeCheckToolsIdentity(context)
  if (!identity.ok) throw new Error(identity.error)
  return { sessionID: identity.sessionID, messageID: identity.messageID, callID: identity.callID }
}

export function toolSignal(context: unknown) {
  if (!context || typeof context !== "object" || !("signal" in context)) return
  const signal = context.signal
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new Error("Invalid OpenCode abort signal")
  signal?.throwIfAborted()
  return signal
}

function inputID(input: unknown, key: string) {
  const gate = backend.nativeCheckToolsInput(input, key)
  if (!gate.ok) throw new Error(gate.error)
  return gate.id
}

type ToolCall = ReturnType<typeof openCodeToolIdentity>
interface JobPort {
  start(revisionID: string, call: ToolCall, signal?: AbortSignal): Promise<unknown>
  wait(requestID: string, sessionID: string, call: ToolCall, signal?: AbortSignal): Promise<unknown>
  inspect?(requestID: string, sessionID: string, call: ToolCall, signal?: AbortSignal): Promise<unknown>
}

/** Expose only the server-granted command and an operation-scoped receipt handle to CodeMode. */
export function nativeCheckTools(port: () => JobPort, onError?: (error: unknown) => Promise<void>): ScopedToolPlugin {
  return nativeJobTools(port, onError, false)
}

export function nativeWriterTools(port: () => JobPort, onError?: (error: unknown) => Promise<void>): ScopedToolPlugin {
  return nativeJobTools(port, onError, true)
}

function nativeJobTools(port: () => JobPort, onError: ((error: unknown) => Promise<void>) | undefined, writer: boolean): ScopedToolPlugin {
  const plan = backend.nativeCheckToolsPlan(writer)
  type Descriptor = typeof plan.tools[number]
  function tool(descriptor: Descriptor, run: (id: string, call: ToolCall, signal?: AbortSignal) => Promise<unknown>): ScopedTool {
    const { name, description, options, input } = descriptor
    return { name, description, options, input,
      async execute(input, context) {
        try {
          const signal = toolSignal(context)
          return { content: JSON.stringify(await run(inputID(input, descriptor.key), openCodeToolIdentity(context), signal)) }
        } catch (error) { await onError?.(error); throw error }
      },
    }
  }
  return { id: plan.id, async setup(context) {
    await context.tool.transform(tools => {
      for (const descriptor of plan.tools) {
        if (descriptor.kind === "start") {
          tools.add(tool(descriptor, (id, call, signal) => port().start(id, call, signal)))
          continue
        }
        const description = writer
          ? "Reconcile this turn's writer request. If unknown, use native_writer_inspect for a read-only summary when available."
          : descriptor.description
        tools.add(tool({ ...descriptor, description }, (id, call, signal) => port().wait(id, call.sessionID, call, signal)))
        if (writer) tools.add(tool({
          ...descriptor, name: "native_writer_inspect",
          description: "Read a bounded, explicitly unverified summary of this original request's unresolved candidate. Does not publish, settle, retry or discard.",
        }, (id, call, signal) => {
          const selected = port()
          if (!selected.inspect) throw new Error("Native writer inspection is unavailable")
          return selected.inspect(id, call.sessionID, call, signal)
        }))
      }
    })
  } }
}
