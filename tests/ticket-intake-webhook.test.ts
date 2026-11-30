import { describe, expect, test } from "bun:test"
import { TICKET_INTAKE_WEBHOOK_PATH } from "../src/ticket-intake"
import { deriveTicketWebhookSecret, handleTicketWebhook } from "../src/ticket-intake-webhook"

const REPOSITORY = "https://github.com/chester-hill-solutions/callcaster"
const MASTER = "synthetic-ticket-intake-master-secret-at-least-32-bytes"
const ORIGIN = "https://aboiteau.test"

function payload(overrides: Record<string, unknown> = {}) {
  return {
    action: "opened",
    repository: { id: 99, full_name: "chester-hill-solutions/callcaster" },
    issue: {
      number: 12,
      title: "Checkout ignores the saved card",
      body: "Reproduce with a saved card.",
      html_url: "https://github.com/chester-hill-solutions/callcaster/issues/12",
      user: { login: "reporter" },
      labels: [{ name: "bug" }],
    },
    ...overrides,
  }
}

async function signed(body: string, master = MASTER, repository = REPOSITORY) {
  const secret = await deriveTicketWebhookSecret(master, repository)
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))
  return "sha256=" + [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("")
}

async function delivery(value: unknown, options: { event?: string; signature?: string } = {}) {
  const body = JSON.stringify(value)
  return new Request(`${ORIGIN}${TICKET_INTAKE_WEBHOOK_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": options.event ?? "issues",
      "x-hub-signature-256": options.signature ?? await signed(body),
    },
    body,
  })
}

function ports(forward: (intake: unknown) => Promise<Response>, overrides: Record<string, unknown> = {}) {
  return { master: MASTER, repository: REPOSITORY, forward, ...overrides }
}

describe("ticket intake webhook", () => {
  test("accepts a signed issues.opened delivery and forwards the normalized issue", async () => {
    let forwarded: unknown
    const response = await handleTicketWebhook(await delivery(payload()), ports(async intake => {
      forwarded = intake
      return new Response(null, { status: 202 })
    }))
    expect(response.status).toBe(202)
    expect(forwarded).toMatchObject({ repositoryID: 99, issue: { number: 12, author: "reporter" } })
  })

  test("rejects a wrong or missing signature before parsing", async () => {
    const body = JSON.stringify(payload())
    const wrong = await signed(body, "another-synthetic-master-secret-at-least-32-bytes")
    expect((await handleTicketWebhook(await delivery(payload(), { signature: wrong }), ports(async () => new Response()))).status).toBe(401)
    const unsigned = new Request(`${ORIGIN}${TICKET_INTAKE_WEBHOOK_PATH}`, {
      method: "POST", headers: { "content-type": "application/json", "x-github-event": "issues" }, body,
    })
    expect((await handleTicketWebhook(unsigned, ports(async () => new Response()))).status).toBe(401)
  })

  test("accepts pings and ignores other actions and repositories without forwarding", async () => {
    let calls = 0
    const forward = async () => { calls++; return new Response(null, { status: 202 }) }
    expect((await handleTicketWebhook(await delivery(payload(), { event: "ping" }), ports(forward))).status).toBe(204)
    expect((await handleTicketWebhook(await delivery(payload({ action: "labeled" })), ports(forward))).status).toBe(204)
    expect((await handleTicketWebhook(await delivery(payload({ repository: { id: 1, full_name: "acme/other" } })), ports(forward))).status).toBe(204)
    expect(calls).toBe(0)
  })

  test("surfaces an unconfigured secret or repository as 503", async () => {
    expect((await handleTicketWebhook(await delivery(payload()), ports(async () => new Response(), { master: undefined }))).status).toBe(503)
    expect((await handleTicketWebhook(await delivery(payload()), ports(async () => new Response(), { repository: undefined }))).status).toBe(503)
  })

  test("returns 503 when admission refuses and 400 for a non-JSON body", async () => {
    expect((await handleTicketWebhook(await delivery(payload()), ports(async () => new Response(null, { status: 409 })))).status).toBe(503)
    const plain = new Request(`${ORIGIN}${TICKET_INTAKE_WEBHOOK_PATH}`, {
      method: "POST", headers: { "content-type": "text/plain", "x-github-event": "issues", "x-hub-signature-256": "sha256=" + "0".repeat(64) }, body: "x",
    })
    expect((await handleTicketWebhook(plain, ports(async () => new Response()))).status).toBe(400)
  })
})
