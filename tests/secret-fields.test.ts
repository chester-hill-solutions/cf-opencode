import { describe, expect, test } from "bun:test"
import { SecretFieldError, sealSecretAnswers, secretVaultKey } from "../src/secret-fields"
import type { Form } from "../src/slack-forms"

function form(fields: Form["fields"]): Form {
  return { id: "form-secret", sessionID: "ses_1", title: "Connect Resend", fields }
}

describe("secret fields", () => {
  test("accepts namespaced vault keys and rejects account-level names", () => {
    expect(secretVaultKey("secret:provider:resend:apiKey")).toBe("provider:resend:apiKey")
    expect(secretVaultKey("secret:connection:ws_1:password")).toBe("connection:ws_1:password")
    expect(secretVaultKey("secret:credential:aws:secretAccessKey")).toBe("credential:aws:secretAccessKey")
    expect(secretVaultKey("secret:github.token")).toBeUndefined()
    expect(secretVaultKey("secret:provider:resend")).toBeUndefined()
    expect(secretVaultKey("secret:")).toBeUndefined()
    expect(secretVaultKey("username")).toBeUndefined()
  })

  test("writes only secret fields and returns a receipt for each", async () => {
    const writes: Array<[string, string]> = []
    const sealed = await sealSecretAnswers(
      form([
        { key: "username", type: "string", title: "Username" },
        { key: "secret:provider:resend:apiKey", type: "string", title: "API key", required: true },
      ]),
      { username: "team@example.test", "secret:provider:resend:apiKey": "re_secret_value" },
      async (key, value) => { writes.push([key, value]) },
    )
    expect(writes).toEqual([["provider:resend:apiKey", "re_secret_value"]])
    expect(sealed.stored).toEqual(["provider:resend:apiKey"])
    expect(sealed.answer).toEqual({
      username: "team@example.test",
      "secret:provider:resend:apiKey": "vault:provider:resend:apiKey",
    })
    expect(JSON.stringify(sealed.answer)).not.toContain("re_secret_value")
  })

  test("removes an empty optional secret without writing", async () => {
    const writes: string[] = []
    const sealed = await sealSecretAnswers(
      form([{ key: "secret:credential:resend:apiKey", type: "string" }]),
      { "secret:credential:resend:apiKey": "" },
      async (key) => { writes.push(key) },
    )
    expect(writes).toEqual([])
    expect(sealed.answer).toEqual({})
  })

  test("refuses a missing required secret before any write", async () => {
    const writes: string[] = []
    await expect(sealSecretAnswers(
      form([{ key: "secret:provider:resend:apiKey", type: "string", required: true }]),
      {},
      async (key) => { writes.push(key) },
    )).rejects.toBeInstanceOf(SecretFieldError)
    expect(writes).toEqual([])
  })

  test("refuses an invalid key, duplicate key or oversized value before writing", async () => {
    const writes: string[] = []
    const write = async (key: string) => { writes.push(key) }
    await expect(sealSecretAnswers(
      form([{ key: "secret:github.token", type: "string" }]),
      { "secret:github.token": "value" },
      write,
    )).rejects.toBeInstanceOf(SecretFieldError)
    await expect(sealSecretAnswers(
      form([
        { key: "secret:provider:resend:apiKey", type: "string" },
        { key: "secret:provider:resend:apiKey", type: "string" },
      ]),
      {
        "secret:provider:resend:apiKey": "value",
      },
      write,
    )).rejects.toBeInstanceOf(SecretFieldError)
    await expect(sealSecretAnswers(
      form([{ key: "secret:provider:resend:apiKey", type: "string" }]),
      { "secret:provider:resend:apiKey": "x".repeat(16 * 1024 + 1) },
      write,
    )).rejects.toBeInstanceOf(SecretFieldError)
    expect(writes).toEqual([])
  })

  test("refuses a hidden secret field", async () => {
    const writes: string[] = []
    await expect(sealSecretAnswers(
      form([{ key: "secret:provider:resend:apiKey", type: "string", hidden: true }]),
      { "secret:provider:resend:apiKey": "re_secret_value" },
      async (key) => { writes.push(key) },
    )).rejects.toBeInstanceOf(SecretFieldError)
    expect(writes).toEqual([])
  })

  test("propagates a vault failure and leaves the answer unsealed", async () => {
    const answer = { "secret:provider:resend:apiKey": "re_secret_value" }
    await expect(sealSecretAnswers(
      form([{ key: "secret:provider:resend:apiKey", type: "string" }]),
      answer,
      async () => { throw new Error("vault unavailable") },
    )).rejects.toThrow("vault unavailable")
    expect(answer).toEqual({ "secret:provider:resend:apiKey": "re_secret_value" })
  })

  test("preserves identity without secret fields and never serializes defaults", async () => {
    const answer = { username: "user" }
    const plain = form([{ key: "username", type: "string" }])
    const result = await sealSecretAnswers(plain, answer, async () => {})
    expect(result.answer).toBe(answer)
    const key = "secret:provider:a:X"
    const request = form([{ key, type: "string", get default(): string { throw new Error("read default") } }])
    const omitted = await sealSecretAnswers(request, answer, async () => {})
    expect(omitted.answer).not.toBe(answer)
    expect(omitted.answer).toEqual(answer)
  })

  test("validates UTF-8 bytes before writes and preserves literal titles", async () => {
    const key = "secret:provider:a:X"
    const second = "secret:provider:a:Y"
    const request = form([{ key, type: "string" }, { key: second, type: "string", required: true, title: "$&" }])
    const writes: string[] = []
    const write = async (name: string) => { writes.push(name) }
    const limit = "😀".repeat(4096)
    await expect(sealSecretAnswers(request, { [key]: limit }, write)).rejects.toThrow("Enter a value for $&.")
    await expect(sealSecretAnswers(request, { [key]: limit, [second]: limit + "a" }, write))
      .rejects.toThrow("That credential is too large.")
    await expect(sealSecretAnswers(request, { [key]: limit, [second]: false }, write))
      .rejects.toThrow("Credentials must be entered as text.")
    expect(writes).toEqual([])
    await sealSecretAnswers(request, { [key]: limit, [second]: " " }, write)
    expect(writes).toEqual(["provider:a:X", "provider:a:Y"])
  })

  test("starts writes together and returns receipts in field order despite reverse completion", async () => {
    const keys = ["connection:ws:z", "connection:ws:a"]
    const request = form(keys.map(key => ({ key: `secret:${key}`, type: "string" })))
    const answer = { "secret:connection:ws:z": "one", "secret:connection:ws:a": "two" }
    const starts: string[] = []
    const pending: (() => void)[] = []
    const result = sealSecretAnswers(request, answer, (key, value) => {
      starts.push(`${key}=${value}`)
      for (const field of request.fields) field.key = "changed"
      return new Promise<void>(resolve => pending.push(resolve))
    })
    expect(starts).toEqual(["connection:ws:z=one", "connection:ws:a=two"])
    expect(pending).toHaveLength(2)
    for (const resolve of pending.reverse()) resolve()
    const sealed = await result
    expect(sealed.stored).toEqual(keys)
    expect(sealed.answer).toEqual({ "secret:connection:ws:z": "vault:connection:ws:z", "secret:connection:ws:a": "vault:connection:ws:a" })
    expect(answer["secret:connection:ws:z"]).toBe("one")
  })
})
