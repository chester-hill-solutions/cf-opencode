import { workBackend } from "./blood/api-work"

export const MAX_AGENT_NAME_LENGTH = 64

/** Display labels only. Never construct a key, grant, or credential path from a name. */
export function normalizeAgentName(value: unknown): string | undefined {
  if (typeof value !== "string") return
  // Test raw UTF-16 before NFC or TextEncoder can obscure lone surrogates.
  const hasControl = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  if (!workBackend.agentNameAcceptsRaw(hasControl)) return
  const nfc = value.normalize("NFC")
  const hasContent = /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(nfc)
  return workBackend.agentName(nfc, hasContent, MAX_AGENT_NAME_LENGTH)
}
