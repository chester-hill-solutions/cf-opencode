import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
import { describe, expect, test } from "bun:test"
import {
  deriveGitHubReviewWebhookSecret,
  githubReviewWebhookPath,
  handleGitHubReviewWebhook,
} from "../src/github-review-webhook"

const master = "0123456789abcdef0123456789abcdef"
const key = "slack:team_channel:thread-1"
const ruleID = "550e8400-e29b-41d4-a716-446655440000"
const deliveryID = "7b3e2b55-d4c8-4b27-83ce-6fc7e29c7e31"
const sha = "0123456789abcdef0123456789abcdef01234567"

function payload(action = "review_requested") {
  return {
    action,
    repository: { id: 123, full_name: "acme/widget", private: true },
    number: 42,
    pull_request: {
      base: { ref: "main", repo: { id: 123 } },
      head: { sha }, draft: false, labels: [{ name: "ready" }], state: "open",
      title: "must not be forwarded", body: "must not be forwarded",
    },
    requested_reviewer: { id: 77, login: "reviewer" },
  }
}

async function signature(raw: Uint8Array, routeKey = key, routeRule = ruleID, routeMaster = master) {
  const secret = await deriveGitHubReviewWebhookSecret(routeMaster, routeKey, routeRule)
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new Uint8Array(raw)))
  return `sha256=${[...digest].map(value => value.toString(16).padStart(2, "0")).join("")}`
}

async function request(raw: Uint8Array, options: { signed?: boolean; signRaw?: Uint8Array; event?: string; action?: string; route?: string } = {}) {
  const route = options.route ?? githubReviewWebhookPath(key, ruleID)
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "x-github-delivery": deliveryID,
    "x-github-event": options.event ?? "pull_request",
  })
  if (options.signed !== false) headers.set("x-hub-signature-256", await signature(options.signRaw ?? raw))
  return new Request(`https://example.test${route}`, { method: "POST", headers, body: raw })
}

describe("GitHub review webhook boundary", () => {
  test("derives domain separated per-rule secrets and validates inputs", async () => {
    const first = await deriveGitHubReviewWebhookSecret(master, key, ruleID)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(await deriveGitHubReviewWebhookSecret(master, key, "550e8400-e29b-41d4-a716-446655440001")).not.toBe(first)
    expect(await deriveGitHubReviewWebhookSecret(master, "other-key", ruleID)).not.toBe(first)
    await expect(deriveGitHubReviewWebhookSecret("short", key, ruleID)).rejects.toThrow()
    expect(() => githubReviewWebhookPath("bad/key", ruleID)).toThrow()
    expect(githubReviewWebhookPath(key, ruleID)).toBe(`/api/webhooks/github/${encodeURIComponent(key)}/${ruleID}`)
  })

  test("checks signature over exact signer bytes and forwards only normalized event", async () => {
    const raw = new TextEncoder().encode(JSON.stringify(payload()))
    const delivered: unknown[] = []
    const response = await handleGitHubReviewWebhook(await request(raw), {
      master,
      forward: async (receivedKey, delivery) => {
        delivered.push({ receivedKey, delivery })
        return new Response(null, { status: 202 })
      },
    })
    expect(response.status).toBe(202)
    expect(delivered).toEqual([{
      receivedKey: key,
      delivery: {
        ruleID,
        deliveryID,
        event: {
          repository: "acme/widget", repositoryID: 123, pullNumber: 42, baseBranch: "main",
          baseRepositoryID: 123, headSHA: sha, draft: false, labels: ["ready"], state: "open",
          reviewer: { kind: "user", id: 77 },
        },
      },
    }])
    expect(JSON.stringify(delivered)).not.toContain("must not be forwarded")

    const spacedRaw = new TextEncoder().encode(JSON.stringify(payload()).replace('{"action"', '{ "action"'))
    const tamperResult = await handleGitHubReviewWebhook(await request(spacedRaw, { signRaw: raw }), {
      master,
      forward: async () => new Response(null, { status: 200 }),
    })
    expect(tamperResult.status).toBe(401)
  })

  test("rejects unauthenticated and tampered requests without forwarding", async () => {
    const raw = new TextEncoder().encode(JSON.stringify(payload()))
    let forwarded = false
    const forward = async () => { forwarded = true; return new Response(null, { status: 200 }) }
    expect((await handleGitHubReviewWebhook(await request(raw, { signed: false }), { master, forward })).status).toBe(401)
    const changed = raw.slice(); changed[0] = (changed[0] ?? 0) ^ 1
    expect((await handleGitHubReviewWebhook(await request(changed, { signRaw: raw }), { master, forward })).status).toBe(401)
    expect((await handleGitHubReviewWebhook(await request(raw), { master: "too short", forward })).status).toBe(503)
    expect(forwarded).toBe(false)
  })

  test("ignores authentic ping and irrelevant actions; rejects malformed scope identifiers", async () => {
    let forwards = 0
    const forward = async () => { forwards++; return new Response(null, { status: 200 }) }
    const pingRaw = new TextEncoder().encode(JSON.stringify({ zen: "hello" }))
    expect((await handleGitHubReviewWebhook(await request(pingRaw, { event: "ping" }), { master, forward })).status).toBe(204)
    const ignoredRaw = new TextEncoder().encode(JSON.stringify(payload("closed")))
    expect((await handleGitHubReviewWebhook(await request(ignoredRaw), { master, forward })).status).toBe(204)
    const raw = new TextEncoder().encode(JSON.stringify(payload()))
    const badRoute = `/api/webhooks/github/${encodeURIComponent(key)}/not-a-uuid`
    expect((await handleGitHubReviewWebhook(await request(raw, { route: badRoute }), { master, forward })).status).toBe(404)
    expect(forwards).toBe(0)
  })

  test("bounds bodies and hides downstream response details", async () => {
    const huge = new Uint8Array(1024 * 1024 + 1)
    const response = await handleGitHubReviewWebhook(await request(huge), {
      master,
      forward: async () => new Response("internal", { status: 500 }),
    })
    expect(response.status).toBe(400)
    const raw = new TextEncoder().encode(JSON.stringify(payload()))
    const failed = await handleGitHubReviewWebhook(await request(raw), {
      master,
      forward: async () => new Response("internal detail", { status: 500 }),
    })
    expect(failed.status).toBe(503)
    expect(await failed.text()).toBe("")
  })
})

test("webhook planning keeps the master and signature outside shared Wasm memory", () => {
  const secret = crypto.randomUUID()
  const signature = "sha256=" + crypto.randomUUID().replaceAll("-", "").repeat(2)
  const pathname = githubReviewWebhookPath(key, ruleID)
  expect(backend.githubReviewWebhookSecretPlan(secret, key, ruleID).ok).toBe(true)
  expect(backend.githubReviewWebhookSignatureValid(signature)).toBe(true)
  expect(backend.githubReviewWebhookRequestPlan({
    master: secret, pathname, method: "POST", signature, contentType: "application/json",
  })).toEqual({ kind: "ok", key, ruleID, signature })
  const provider = crypto.randomUUID()
  const derived = crypto.randomUUID()
  expect(backend.githubReviewAutomationAvailableCredentials(secret, key, provider)).toBe(true)
  expect(backend.githubReviewAutomationConnectionSecretGate(derived)).toBe(true)
  expect(backend.githubReviewAutomationConnectionReply(pathname, derived)).toEqual({
    path: pathname, secret: derived, event: "pull_request",
  })
  const memory = Buffer.from(wasm.memory.buffer)
  expect(memory.includes(secret)).toBe(false)
  expect(memory.includes(signature)).toBe(false)
  expect(memory.includes(provider)).toBe(false)
  expect(memory.includes(derived)).toBe(false)
  expect(backend.githubReviewWebhookSecretPlan("😀".repeat(8), key, ruleID).ok).toBe(true)
  expect(backend.githubReviewWebhookSecretPlan("😀".repeat(7) + "abc", key, ruleID).ok).toBe(false)
})
