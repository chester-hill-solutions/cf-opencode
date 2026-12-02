/** File payload limits shared by the OpenCode tools and the standalone workspace service. */
export const WORKSPACE_TOOL_LIMITS = Object.freeze({
  maxReadBytes: 16 * 1024,
  maxEditFileBytes: 8 * 1024,
  maxEditBytes: 16 * 1024,
  maxEdits: 2,
  maxResponseBytes: 80 * 1024,
})

// JSON can encode one byte of text as a six-byte Unicode escape.
export const MAX_WORKSPACE_REQUEST_BYTES = 6 * WORKSPACE_TOOL_LIMITS.maxEditBytes + 8 * 1024

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export function checkedEditText(text: unknown): { text: string; size: number } {
  if (typeof text !== "string" || text.length > WORKSPACE_TOOL_LIMITS.maxEditFileBytes) {
    throw new TypeError("workspace tool: edits must contain bounded UTF-8 text")
  }
  const bytes = encoder.encode(text)
  if (decoder.decode(bytes) !== text) throw new TypeError("workspace tool: edit contains invalid Unicode")
  if (bytes.byteLength > WORKSPACE_TOOL_LIMITS.maxEditFileBytes) throw new TypeError("workspace tool: file edit exceeds the input limit")
  return { text, size: bytes.byteLength }
}
