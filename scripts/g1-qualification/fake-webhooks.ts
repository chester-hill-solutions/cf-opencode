import { createHmac } from "node:crypto"
import {
  SYNTHETIC_GITHUB_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET,
} from "./seams"

const json = (body: unknown, status = 200) => Response.json(body, { status })
const hmac = (key: string, value: string) => createHmac("sha256", key).update(value).digest("hex")

/** Synthetic signed webhook ingress routes for offline G1 egress/SSRF checks. */
export class FakeWebhooks {
  webhookDeliveries = 0
  webhookReplayIDs = new Set<string>()

  route(request: Request, url: URL): Response | Promise<Response> {
    if (request.method !== "POST") return json({ error: "POST required" }, 405)
    const contentType = request.headers.get("content-type") ?? ""
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return json({ error: "expected application/json" }, 400)
    if (url.pathname.startsWith("/api/automations/webhooks/")) return this.automationWebhook(request, url)
    return this.githubWebhook(request, url)
  }

  private async githubWebhook(request: Request, url: URL): Promise<Response> {
    const signature = request.headers.get("x-hub-signature-256")
    const raw = await request.text()
    if (raw.length > 65_536) return json({ error: "payload too large", code: "payload_too_large" }, 413)
    if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return json({ error: "invalid signature", code: "invalid_signature" }, 401)
    const expected = "sha256=" + hmac(SYNTHETIC_GITHUB_WEBHOOK_SECRET, raw)
    if (signature !== expected) return json({ error: "invalid signature", code: "invalid_signature" }, 401)
    const delivery = request.headers.get("x-github-delivery") ?? ""
    if (delivery && this.webhookReplayIDs.has(url.pathname + ":" + delivery)) {
      this.webhookDeliveries += 1
      return json({ accepted: true, duplicate: true }, 202)
    }
    if (delivery) this.webhookReplayIDs.add(url.pathname + ":" + delivery)
    this.webhookDeliveries += 1
    try { JSON.parse(raw) } catch { return json({ error: "invalid json" }, 400) }
    return json({ accepted: true, duplicate: false }, 202)
  }

  private async automationWebhook(request: Request, url: URL): Promise<Response> {
    const stamp = request.headers.get("x-aboiteau-timestamp") ?? ""
    const delivery = request.headers.get("x-aboiteau-delivery") ?? ""
    const signature = request.headers.get("x-aboiteau-signature")
    if (!/^\d{10}$/.test(stamp) || Math.abs(Date.now() - Number(stamp) * 1000) > 300_000) {
      return json({ error: "invalid signature", code: "invalid_signature" }, 401)
    }
    if (!signature || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(delivery)) {
      return json({ error: "invalid signature", code: "invalid_signature" }, 401)
    }
    const raw = await request.text()
    if (raw.length > 65_536) return json({ error: "payload too large", code: "payload_too_large" }, 413)
    const expected = "sha256=" + hmac(SYNTHETIC_WEBHOOK_SECRET, stamp + "." + delivery + "." + raw)
    if (signature !== expected) return json({ error: "invalid signature", code: "invalid_signature" }, 401)
    if (this.webhookReplayIDs.has(url.pathname + ":" + delivery)) return json({ accepted: true, duplicate: true }, 202)
    this.webhookReplayIDs.add(url.pathname + ":" + delivery)
    this.webhookDeliveries += 1
    return json({ accepted: true, duplicate: false }, 202)
  }
}
