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

/** Configured From identity; a missing address is a config error, not a placeholder domain. */
export function emailFrom(env: EmailEnv): { address: string; name: string } {
  const address = env.EMAIL_FROM?.trim()
  if (!address) throw new Error("EMAIL_FROM is required to send email")
  return { address, name: env.EMAIL_FROM_NAME ?? "Aboiteau" }
}

/** Origin without a trailing slash, or a config error when it is missing. */
function appOrigin(env: EmailEnv): string {
  const origin = env.APP_ORIGIN?.trim().replace(/\/+$/, "")
  if (!origin) throw new Error("APP_ORIGIN is required to build email links")
  return origin
}

/** Absolute link for `path` carrying `token` in the query string. */
export function emailLink(env: EmailEnv, path: string, token: string): string {
  return `${appOrigin(env)}${path}?token=${encodeURIComponent(token)}`
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char)
}

/** The copy both body formats share, so text and HTML can never drift apart. */
interface EmailCopy {
  heading: string
  intro: string
  action: string
  url: string
  outro: string
}

function renderText(copy: EmailCopy): string {
  return [copy.heading, "", copy.intro, "", `${copy.action}: ${copy.url}`, "", copy.outro].join("\n")
}

function renderHtml(copy: EmailCopy): string {
  return [
    "<!doctype html>",
    "<html>",
    "<body>",
    `<h1>${escapeHtml(copy.heading)}</h1>`,
    `<p>${escapeHtml(copy.intro)}</p>`,
    `<p><a href="${escapeHtml(copy.url)}">${escapeHtml(copy.action)}</a></p>`,
    `<p>${escapeHtml(copy.outro)}</p>`,
    "</body>",
    "</html>",
  ].join("\n")
}

export interface VerificationEmailOptions {
  to: string
  token: string
  name?: string
}

/** Verification message; the token appears only in the link. */
export function verificationEmail(env: EmailEnv, options: VerificationEmailOptions): EmailMessage {
  const copy: EmailCopy = {
    heading: "Verify your email address",
    intro: options.name
      ? `Hi ${options.name}, confirm this address to finish setting up your account.`
      : "Confirm this address to finish setting up your account.",
    action: "Verify email",
    url: emailLink(env, VERIFY_EMAIL_PATH, options.token),
    outro: "If you did not request this, you can ignore this message.",
  }
  return { to: options.to, subject: copy.heading, text: renderText(copy), html: renderHtml(copy) }
}

export interface PasswordResetEmailOptions {
  to: string
  token: string
  name?: string
}

/** Password-reset message; the token appears only in the link. */
export function passwordResetEmail(env: EmailEnv, options: PasswordResetEmailOptions): EmailMessage {
  const copy: EmailCopy = {
    heading: "Reset your password",
    intro: options.name
      ? `Hi ${options.name}, use the link below to choose a new password.`
      : "Use the link below to choose a new password.",
    action: "Reset password",
    url: emailLink(env, RESET_PASSWORD_PATH, options.token),
    outro: "If you did not request this, you can ignore this message; your password stays the same.",
  }
  return { to: options.to, subject: copy.heading, text: renderText(copy), html: renderHtml(copy) }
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
