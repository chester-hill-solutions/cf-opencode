function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}

export async function sha256Hex(value: string | Uint8Array<ArrayBuffer>, encode = hex): Promise<string> {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value
  return encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
}
