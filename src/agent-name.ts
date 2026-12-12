export const MAX_AGENT_NAME_LENGTH = 64

/** Display labels only. Never construct a key, grant, or credential path from a name. */
export function normalizeAgentName(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return
  const name = value.normalize("NFC").trim().replace(/\s+/gu, " ")
  if (!name || Array.from(name).length > MAX_AGENT_NAME_LENGTH || !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name)) return
  return name
}
