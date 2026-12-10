import { describe, expect, it, vi } from "vitest"
import {
  emailFrom,
  emailSender,
  passwordResetEmail,
  verificationEmail,
  type EmailEnv,
} from "../src/email"

const ORIGIN = "https://app.example.test"
const TOKEN = "token-abc123"

/** The single recorded message, or a failure instead of a non-null assertion. */
function firstSent(sent: EmailMessageBuilder[]): EmailMessageBuilder {
  const message = sent[0]
  if (!message) throw new Error("no message was sent")
  return message
}

function emailEnv(overrides: Partial<EmailEnv> = {}): EmailEnv {
  return {
    APP_ORIGIN: ORIGIN,
    EMAIL_FROM: "no-reply@example.test",
    EMAIL_FROM_NAME: "Aboiteau Test",
    ...overrides,
  }
}

/** Fake EMAIL binding: records exactly what the sender hands to Email Service. */
function recordingEmail(): { binding: SendEmail; sent: EmailMessageBuilder[] } {
  const sent: EmailMessageBuilder[] = []
  const binding = {
    async send(message: EmailMessageBuilder): Promise<EmailSendResult> {
      sent.push(message)
      return { messageId: `recorded-${sent.length}` }
    },
  } as SendEmail
  return { binding, sent }
}

function failingEmail(error: Error): SendEmail {
  return {
    async send(): Promise<EmailSendResult> {
      throw error
    },
  } as unknown as SendEmail
}

describe("emailSender", () => {
  it("sends verification mail from the configured identity with both bodies carrying the APP_ORIGIN link", async () => {
    const { binding, sent } = recordingEmail()
    const env = emailEnv({ EMAIL: binding })

    await emailSender(env).send(verificationEmail(env, { to: "person@example.test", token: TOKEN, name: "Person" }))

    expect(sent).toHaveLength(1)
    const message = firstSent(sent)
    expect(message.from).toEqual({ email: "no-reply@example.test", name: "Aboiteau Test" })
    expect(message.to).toBe("person@example.test")
    expect(message.subject).toBe("Verify your email address")
    expect(message.subject).not.toContain(TOKEN)

    const url = `${ORIGIN}/verify-email?token=${TOKEN}`
    expect(message.text).toContain(url)
    expect(message.html).toContain(url)
    expect(message.text?.replace(url, "")).not.toContain(TOKEN)
    expect(message.html?.replace(url, "")).not.toContain(TOKEN)
  })

  it("sends password-reset mail with the reset link and no token in the subject", async () => {
    const { binding, sent } = recordingEmail()
    const env = emailEnv({ EMAIL: binding })

    await emailSender(env).send(passwordResetEmail(env, { to: "person@example.test", token: TOKEN }))

    const message = firstSent(sent)
    expect(message.subject).toBe("Reset your password")
    expect(message.subject).not.toContain(TOKEN)
    const url = `${ORIGIN}/reset-password?token=${TOKEN}`
    expect(message.text).toContain(url)
    expect(message.html).toContain(url)
  })

  it("normalizes a trailing slash on APP_ORIGIN", () => {
    const message = verificationEmail(emailEnv({ APP_ORIGIN: `${ORIGIN}/` }), {
      to: "person@example.test",
      token: TOKEN,
    })
    expect(message.text).toContain(`${ORIGIN}/verify-email?token=${TOKEN}`)
    expect(message.text).not.toContain(`${ORIGIN}//`)
  })

  it("refuses to build a link without APP_ORIGIN", () => {
    expect(() =>
      verificationEmail(emailEnv({ APP_ORIGIN: undefined }), { to: "person@example.test", token: TOKEN }),
    ).toThrow("APP_ORIGIN")
  })

  it("propagates a send rejection unchanged", async () => {
    const failure = new Error("email service unavailable")
    const env = emailEnv({ EMAIL: failingEmail(failure) })

    await expect(
      emailSender(env).send(verificationEmail(env, { to: "person@example.test", token: TOKEN })),
    ).rejects.toBe(failure)
  })

  it("refuses to send without EMAIL_FROM and sends nothing", async () => {
    const { binding, sent } = recordingEmail()
    const env = emailEnv({ EMAIL: binding, EMAIL_FROM: undefined })

    expect(() => emailFrom(env)).toThrow("EMAIL_FROM is required")
    await expect(
      emailSender(env).send(verificationEmail(env, { to: "person@example.test", token: TOKEN })),
    ).rejects.toThrow("EMAIL_FROM is required")
    expect(sent).toHaveLength(0)
  })

  it("fails closed when the EMAIL binding is absent", async () => {
    const env = emailEnv()

    await expect(
      emailSender(env).send(verificationEmail(env, { to: "person@example.test", token: TOKEN })),
    ).rejects.toThrow("email is not configured")
  })

  it("never writes the token to the console, on success or failure", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    )
    try {
      const { binding } = recordingEmail()
      const env = emailEnv({ EMAIL: binding })
      const sender = emailSender(env)
      await sender.send(verificationEmail(env, { to: "person@example.test", token: TOKEN }))
      await sender.send(passwordResetEmail(env, { to: "person@example.test", token: TOKEN }))
      const failing = emailEnv({ EMAIL: failingEmail(new Error("delivery failed")) })
      await emailSender(failing)
        .send(verificationEmail(failing, { to: "person@example.test", token: TOKEN }))
        .catch(() => undefined)

      for (const spy of spies) {
        for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(TOKEN)
      }
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
