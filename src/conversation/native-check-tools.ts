import { CHECK_UUID } from "../workspace-check-dispatch"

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

function identifier(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(value)) throw new Error("Missing OpenCode tool identity")
  return value
}

export interface NativeToolCall { sessionID: string; messageID: string; callID: string }

export function openCodeToolIdentity(context: unknown): NativeToolCall {
  if (!context || typeof context !== "object") throw new Error("Missing OpenCode tool context")
  const { sessionID, messageID, id } = context as Record<string, unknown>
  return { sessionID: identifier(sessionID), messageID: identifier(messageID), callID: identifier(id) }
}

export function toolSignal(context: unknown) {
  if (!context || typeof context !== "object" || !("signal" in context)) return
  const signal = context.signal
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new Error("Invalid OpenCode abort signal")
  signal?.throwIfAborted()
  return signal
}

function inputID(input: unknown, key: string) {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 1 || !Object.hasOwn(input, key)) throw new Error("Invalid native check arguments")
  const id = (input as Record<string, unknown>)[key]
  if (typeof id !== "string" || !CHECK_UUID.test(id)) throw new Error("Invalid native check identity")
  return id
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
  function tool(name: string, key: string, description: string, run: (id: string, call: ToolCall, signal?: AbortSignal) => Promise<unknown>): ScopedTool {
    return { name, description, options: { codemode: true },
      input: { type: "object", properties: { [key]: { type: "string" } }, required: [key], additionalProperties: false },
      async execute(input, context) {
        try {
          const signal = toolSignal(context)
          return { content: JSON.stringify(await run(inputID(input, key), openCodeToolIdentity(context), signal)) }
        }
        catch (error) { await onError?.(error); throw error }
      },
    }
  }
  const prefix = writer ? "native_writer" : "native_check"
  return { id: writer ? "aboiteau.native-writer" : "aboiteau.native-check", async setup(context) {
    await context.tool.transform(tools => {
      tools.add(tool(prefix + "_start", "revisionID", writer
        ? "Request the authorized native job for this immutable revision. Only the operator-granted paths may change."
        : "Request the granted check for this immutable workspace revision.",
        (id, call, signal) => port().start(id, call, signal)))
      tools.add(tool(prefix + "_result", "requestID", writer
        ? "Reconcile this turn's writer request. If unknown, use native_writer_inspect for a read-only summary when available."
        : "Read this turn's native result. If queued, running or unknown, inspect the same request again.",
        (id, call, signal) => port().wait(id, call.sessionID, call, signal)))
      if (writer) tools.add(tool("native_writer_inspect", "requestID",
        "Read a bounded, explicitly unverified summary of this original request's unresolved candidate. Does not publish, settle, retry or discard.",
        (id, call, signal) => {
          const selected = port()
          if (!selected.inspect) throw new Error("Native writer inspection is unavailable")
          return selected.inspect(id, call.sessionID, call, signal)
        }))
    })
  } }
}
