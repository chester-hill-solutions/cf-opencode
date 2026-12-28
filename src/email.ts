import { transactionalEmail as backend } from "./blood/api-auth-email"

/**
 * Transactional email.
 *
 * The sender wraps the Cloudflare Email Service `EMAIL` binding; the message
 * builders own the verification and password-reset bodies so every link is
 * built from APP_ORIGIN and the token stays in the link, never in a subject.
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
  EMAIL?: { send(message: EmailMessage & { from: { email: string; name: string } }): Promise<unknown> }
  EMAIL_FROM?: string
  EMAIL_FROM_NAME?: string
  /** Public app origin; links are built from it. */
  APP_ORIGIN?: string
}

/** Path the verification link points at; the token rides in the query. */
export const VERIFY_EMAIL_PATH = "/verify-email"
/** Path the password-reset link points at; the token rides in the query. */
export const RESET_PASSWORD_PATH = "/reset-password"

type EmailConfig = Pick<EmailEnv, "EMAIL_FROM" | "EMAIL_FROM_NAME" | "APP_ORIGIN">

function emailConfig(env: EmailEnv): EmailConfig {
  return { EMAIL_FROM: env.EMAIL_FROM, EMAIL_FROM_NAME: env.EMAIL_FROM_NAME, APP_ORIGIN: env.APP_ORIGIN }
}

/** Configured From identity; a missing address is a config error, not a placeholder domain. */
export function emailFrom(env: EmailEnv): { address: string; name: string } {
  const result = backend.emailFrom(emailConfig(env))
  if (!result.ok) throw new Error(result.error)
  return { address: result.address, name: result.name }
}

/** Absolute link for `path` carrying `token` in the query string. */
export function emailLink(env: EmailEnv, path: string, token: string): string {
  const result = backend.emailLink(emailConfig(env), path, token)
  if (!result.ok) throw new Error(result.error)
  return result.url
}

export interface VerificationEmailOptions {
  to: string
  token: string
  name?: string
}

function emailMessage(result: { ok: boolean; error: string; to: string; subject: string; text: string; html: string }): EmailMessage {
  if (!result.ok) throw new Error(result.error)
  return { to: result.to, subject: result.subject, text: result.text, html: result.html }
}

/** Verification message; the token appears only in the link. */
export function verificationEmail(env: EmailEnv, options: VerificationEmailOptions): EmailMessage {
  return emailMessage(backend.verificationEmail(emailConfig(env), options.to, options.token, options.name))
}

export interface PasswordResetEmailOptions {
  to: string
  token: string
  name?: string
}

/** Password-reset message; the token appears only in the link. */
export function passwordResetEmail(env: EmailEnv, options: PasswordResetEmailOptions): EmailMessage {
  return emailMessage(backend.passwordResetEmail(emailConfig(env), options.to, options.token, options.name))
}

/**
 * Sender backed by the Cloudflare Email Service binding. A missing binding is
 * a config error, and a rejected send propagates unchanged: a caller must
 * never believe a message was delivered when it was not.
 */
export function emailSender(env: EmailEnv): EmailSender {
  return {
    async send(message: EmailMessage): Promise<void> {
      if (!env.EMAIL) throw new Error("email is not configured")
      const from = emailFrom(env)
      await env.EMAIL.send({
        to: message.to,
        from: { email: from.address, name: from.name },
        subject: message.subject,
        html: message.html,
        text: message.text,
      })
    },
  }
}
