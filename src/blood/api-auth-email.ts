import type { EmailFromJson, EmailLinkJson, EmailMessageJson } from "./types.js"
import { bool, callJson, callOut, scalarText, wasm } from "./runtime.js"
import { Claim, Probe, Redirect, type EmailRoute } from "./wasm-auth-email.js"

export { Claim, Probe, Redirect }

type Step = "limit" | "configure" | "sanitize" | "forward" | "verify"
interface Reply { status: number; body: { error: string }; headers?: Record<string, string> }
interface Layout {
  signup: string
  verify: string
  limited: string[]
  ratePrefix: "auth:"
  redirects: string[]
  blocked: string[]
  claimPrefix: string
  ttl: number
  routes: [[], Step[], Step[], Step[], Step[], Step[]]
  session: ["provision" | "bind", "provision" | "bind"]
  bindingFailure: string
  configuration: Omit<Reply, "status">
  unavailable: Reply
  spent: Reply
  pending: { body: { pendingVerification: true }; status: number }
}

let cached: Layout | undefined
export function emailLayout(): Layout {
  return cached ??= JSON.parse(callOut(wasm.email_layout))
}

export const emailPolicy = {
  route(method: string, path: string) {
    const layout = emailLayout()
    const route = wasm.email_route(+(method === "POST"), +(path === layout.signup),
      +(path === layout.verify), +layout.limited.includes(path))
    return { route, steps: layout.routes[route] }
  },
  pending: (route: EmailRoute, status: number) => bool(wasm.email_pending(route, status)),
  sanitize: (method: string, json: boolean) =>
    bool(wasm.email_sanitize(+(method === "GET"), +(method === "HEAD"), +json)),
  redirect: (unsafe: boolean, same: boolean) => wasm.email_redirect(+unsafe, +same),
  claim: (db: boolean, token: boolean) => bool(wasm.email_claim(+db, +token)),
  insert: (failed: boolean, changed: boolean) => wasm.email_insert(+failed, +changed),
  probe: (threw: boolean, status: number, location: boolean, json: boolean) =>
    wasm.email_probe(+threw, status, +location, +json),
  release: (probe: Probe, signal?: boolean) =>
    bool(wasm.email_release(probe, +(signal !== undefined), +!!signal)),
  configuration: (known: boolean) => wasm.email_config_error(+known),
  userCreated: (db: boolean) => bool(wasm.email_user_created(+db)),
}

// Both templates end the link with the encoded token. Use the final marker
// because a display name or origin can contain the same literal text.
function emailWithToken(
  render: typeof wasm.verification_email,
  { from, to, token, name }: { from: unknown; to: string; token: string; name?: string },
): EmailMessageJson {
  const message = callJson<EmailMessageJson>({ from, to, token: typeof token === "string" ? "" : token, name }, render)
  if (!message.ok || !token) return message
  const encoded = encodeURIComponent(scalarText(token))
  const insert = (text: string, value: string) => {
    const marker = "?token="
    const at = text.lastIndexOf(marker)
    if (at < 0) throw new Error("Missing email token slot")
    const offset = at + marker.length
    return text.slice(0, offset) + value + text.slice(offset)
  }
  message.text = insert(message.text, encoded)
  // Apostrophe is the only HTML-sensitive character left by encodeURIComponent.
  message.html = insert(message.html, encoded.replaceAll("'", "&#39;"))
  return message
}

export const transactionalEmail = {
  emailFrom(input: unknown): EmailFromJson {
    return callJson(input, wasm.email_from)
  },
  emailLink(from: unknown, path: string, token: string): EmailLinkJson {
    const link = callJson<EmailLinkJson>({ from, path, token: typeof token === "string" ? "" : token }, wasm.email_link)
    if (link.ok) link.url += encodeURIComponent(scalarText(token))
    return link
  },
  verificationEmail(from: unknown, to: string, token: string, name: string | undefined): EmailMessageJson {
    return emailWithToken(wasm.verification_email, { from, to, token, name })
  },
  passwordResetEmail(from: unknown, to: string, token: string, name: string | undefined): EmailMessageJson {
    return emailWithToken(wasm.password_reset_email, { from, to, token, name })
  },
}
