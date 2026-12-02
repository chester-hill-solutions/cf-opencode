import { describe, expect, test } from "bun:test"
import { buildCredentialForm } from "./credential-request.ts"

describe("credential request form", () => {
  test("namespaces a provider API key and returns its vault key", () => {
    const spec = buildCredentialForm({
      target: "resend",
      displayName: "Resend",
      namespace: "provider",
      fields: [{ key: "apiKey", label: "Resend API key", secret: true, placeholder: "re_…" }],
    })
    expect(spec.title).toBe("Connect Resend")
    expect(spec.fields).toEqual([{
      key: "secret:provider:resend:apiKey",
      title: "Resend API key",
      type: "string",
      required: true,
      placeholder: "re_…",
    }])
    expect(spec.vaultKeys).toEqual(["provider:resend:apiKey"])
    expect(spec.message).toContain("vault:provider:resend:apiKey")
  })

  test("supports a username and password together", () => {
    const spec = buildCredentialForm({
      target: "ws_1",
      namespace: "connection",
      fields: [
        { key: "username", label: "Username", secret: false },
        { key: "password", label: "Password", secret: true },
      ],
    })
    expect(spec.fields.map((field) => field.key)).toEqual(["username", "secret:connection:ws_1:password"])
    expect(spec.vaultKeys).toEqual(["connection:ws_1:password"])
  })

  test("trims and caps optional text", () => {
    const spec = buildCredentialForm({
      target: "aws",
      displayName: "  AWS  ",
      instructions: "  Use an IAM user with only the required permissions.  ",
      fields: [{ key: "accessKeyId", label: "Access key ID", secret: true }],
    })
    expect(spec.title).toBe("Connect AWS")
    expect(spec.description).toContain("Use an IAM user")
    expect(spec.description).toContain("encrypted vault")
  })

  test("rejects malformed or non-secret requests", () => {
    expect(() => buildCredentialForm({ target: "Bad Target", fields: [{ key: "apiKey", label: "Key", secret: true }] }))
      .toThrow("target")
    expect(() => buildCredentialForm({ target: "resend", fields: [{ key: "api key", label: "Key", secret: true }] }))
      .toThrow("field keys")
    expect(() => buildCredentialForm({ target: "resend", fields: [{ key: "apiKey", label: " ", secret: true }] }))
      .toThrow("label")
    expect(() => buildCredentialForm({ target: "resend", fields: [{ key: "accountId", label: "Account" }] }))
      .toThrow("secret field")
    expect(() => buildCredentialForm({
      target: "resend",
      fields: [
        { key: "apiKey", label: "Key", secret: true },
        { key: "apiKey", label: "Again", secret: true },
      ],
    })).toThrow("unique")
    expect(() => buildCredentialForm({ target: "resend", fields: [] })).toThrow("1–20")
  })
})
