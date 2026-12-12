import type { EmailMessage, EmailSender } from "../../src/email"

export interface Mailbox extends EmailSender {
  messages: EmailMessage[]
}

export function mailbox(): Mailbox {
  const messages: EmailMessage[] = []
  return { messages, async send(message) { messages.push(message) } }
}

/** The newest link token for one app path, from the captured messages. */
export function tokenFromMailbox(box: Mailbox, path: "/verify-email" | "/reset-password"): string {
  for (const message of [...box.messages].reverse()) {
    const link = message.text?.match(/https?:\/\/\S+/)?.[0]
    if (!link) continue
    const url = new URL(link)
    if (url.pathname !== path) continue
    const token = url.searchParams.get("token")
    if (token) return token
  }
  throw new Error(`no ${path} token in mailbox`)
}
