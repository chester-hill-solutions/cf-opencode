import { compactDecrypt, type CryptoKey } from "jose"
import { checkedTrace, protectedTrace } from "./trace-bundle"
import { confirm, current, demand, scopeDigest, traceContent, type TraceAuthority } from "./trace-policy"

/** Customer-side offline operation. Never call it from the service. */
export function restoreTrace(bundle: string, authority: TraceAuthority, customerKey: CryptoKey) {
  return protectedTrace(async () => {
    const { ciphertext, receipt } = await checkedTrace(bundle, authority)
    const result = await compactDecrypt(ciphertext, customerKey, {
      keyManagementAlgorithms: ["RSA-OAEP-256"], contentEncryptionAlgorithms: ["A256GCM"],
    })
    demand(result.plaintext.byteLength <= 65_536)
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.plaintext)
    const content = traceContent.parse(JSON.parse(raw))
    demand(JSON.stringify(content) === raw)
    demand(receipt.scopeSHA256 === await scopeDigest(content.scope))
    demand(content.events.length === receipt.eventCount)
    demand((content.text !== undefined) === (receipt.payload === "redacted-text"))
    await confirm(await current(authority), receipt)
    return { receipt, ...content }
  })
}
