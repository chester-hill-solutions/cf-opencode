import { callText, wasm } from "./runtime.js"
import { UNDEFINED_MARKER } from "./stored-json.js"

export type NativeCheckToolsPluginId = "aboiteau.native-check" | "aboiteau.native-writer"
export type NativeCheckToolKind = "start" | "result"

export interface NativeCheckToolIdentityJson {
  ok: boolean
  error: string
  sessionID: string
  messageID: string
  callID: string
}

export interface NativeCheckToolInputJson {
  ok: boolean
  error: string
  id: string
}

export interface NativeCheckToolOptionsJson {
  codemode: true
}

export interface NativeCheckToolDescriptorJson {
  kind: NativeCheckToolKind
  name: string
  key: string
  description: string
  options: NativeCheckToolOptionsJson
  input: Record<string, unknown>
}

export interface NativeCheckToolsPlanJson {
  id: NativeCheckToolsPluginId
  tools: NativeCheckToolDescriptorJson[]
}

function encodeNativeCheckValue(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) return { __aboiteauNonFiniteNumber__: true }
    if (item === undefined) return { [UNDEFINED_MARKER]: true }
    if (typeof item === "bigint" || typeof item === "function" || typeof item === "symbol") {
      return { __aboiteauNonJsonValue__: true }
    }
    return item
  }) ?? "null"
}

function inputArgument(input: unknown): unknown {
  if (!Array.isArray(input)) return input
  const record: Record<string, unknown> = {}
  for (const key of Object.keys(input)) {
    const property = Object.getOwnPropertyDescriptor(input, key)
    if (!property) continue
    record[key] = property.get ? property.get.call(input) : property.value
  }
  return record
}

function callEncodedJson<T>(
  encoded: string,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return JSON.parse(callText(invoke, encoded)) as T
}

export const nativeCheckToolsBackend = {
  nativeCheckToolsIdentity(context: unknown): NativeCheckToolIdentityJson {
    const present = Boolean(context)
    const object = context !== null && typeof context === "object"
    let contextValue: unknown = null
    if (present && object) {
      const record = context as Record<string, unknown>
      contextValue = { sessionID: record.sessionID, messageID: record.messageID, id: record.id }
    }
    const encoded = encodeNativeCheckValue({ present, object, context: contextValue })
    return callEncodedJson(encoded, (p, l, o, ol) => wasm.native_check_tools_identity(p, l, o, ol))
  },
  nativeCheckToolsInput(input: unknown, key: string): NativeCheckToolInputJson {
    const encoded = encodeNativeCheckValue({ input: inputArgument(input), key })
    return callEncodedJson(encoded, (p, l, o, ol) => wasm.native_check_tools_input(p, l, o, ol))
  },
  nativeCheckToolsPlan(writer: boolean): NativeCheckToolsPlanJson {
    const encoded = encodeNativeCheckValue({ writer })
    return callEncodedJson(encoded, (p, l, o, ol) => wasm.native_check_tools_plan(p, l, o, ol))
  },
}
