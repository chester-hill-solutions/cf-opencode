import { describe, expect, test } from "bun:test"
import { decideSecretRead, READABLE_SECRET_KEYS, SLACK_CLIENT_SECRET_KEY } from "../src/secret-read-policy"
import { GITHUB_TOKEN_KEY } from "../src/vault"

describe("READABLE_SECRET_KEYS", () => {
  test("is exactly the GitHub token and the Slack client secret", () => {
    expect([...READABLE_SECRET_KEYS]).toEqual([GITHUB_TOKEN_KEY, SLACK_CLIENT_SECRET_KEY])
  })
})

describe("decideSecretRead", () => {
  test("allows the keys the harness actually reads", () => {
    expect(decideSecretRead(GITHUB_TOKEN_KEY)).toEqual({ allowed: true, key: GITHUB_TOKEN_KEY })
    expect(decideSecretRead(SLACK_CLIENT_SECRET_KEY)).toEqual({ allowed: true, key: SLACK_CLIENT_SECRET_KEY })
  })

  test("refuses any other credential by name", () => {
    for (const key of [
      "provider:openai:apiKey",
      "provider:opencode:apiKey",
      "github.login",
      "VAULT_MASTER_KEY",
      // Slack's client id is public and is not stored as a readable secret.
      "slack.client_id",
      "openai.api_key",
      "arbitrary.credential",
    ]) {
      expect(decideSecretRead(key)).toEqual({ allowed: false, reason: "not-readable" })
    }
  })

  test("refuses a key that is not a usable name", () => {
    for (const key of [undefined, null, 42, "", "x".repeat(257)]) {
      expect(decideSecretRead(key)).toEqual({ allowed: false, reason: "invalid-key" })
    }
  })
})
