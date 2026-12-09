/**
 * Transactional email seam.
 *
 * AUTH-2b implements the real Cloudflare Email Service sender behind the
 * `EMAIL` binding. Until then the production sender fails closed instead of
 * pretending a message was delivered, and tests inject a fake EmailSender
 * through createAuth().
 */

/** One transactional message; the sender adds the From identity. */
export interface EmailMessage {
  to: string
  subject: string
  text?: string
  html?: string
}

/** What the auth provider needs from an email transport. */
export interface EmailSender {
  send(message: EmailMessage): Promise<void>
}

/** The environment fields email needs. */
export interface EmailEnv {
  EMAIL?: SendEmail
  EMAIL_FROM?: string
  EMAIL_FROM_NAME?: string
}

/** Configured From identity. */
export function emailFrom(env: EmailEnv): { address: string; name: string } {
  return { address: env.EMAIL_FROM ?? "no-reply@invalid", name: env.EMAIL_FROM_NAME ?? "Aboiteau" }
}

/**
 * Production sender placeholder. The binding is declared as a type only in
 * env.ts; AUTH-2b wires SendEmail.send() here.
 */
export function emailSender(env: EmailEnv): EmailSender {
  return {
    async send(): Promise<void> {
      if (!env.EMAIL) throw new Error("email is not configured")
      throw new Error("email delivery is not implemented")
    },
  }
}
