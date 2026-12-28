import type { TicketIntake } from "../ticket-intake.js"
import { callOut, callText, wasm } from "./runtime.js"

// The deepest wire object is value.issue.labels[i]. Ignore descendants of
// opaque fields so unrelated nested metadata can't exhaust the JSON decoder.
function ticketWire(value: unknown, configured?: string): string {
  const depth = new WeakMap<object, number>()
  return JSON.stringify({ value, configured }, function (this: object, _key: string, item: unknown) {
    if (typeof item === "bigint" || typeof item === "function" || typeof item === "symbol") return {}
    if (typeof item === "number" && !Number.isFinite(item)) return {}
    if (typeof item !== "object" || !item) return item
    const level = (depth.get(this) ?? -1) + 1
    if (level > 4) return {}
    depth.set(item, level)
    return item
  })
}

// JSON.stringify escapes lone UTF-16 surrogates, which Blood's scalar decoder
// replaces with U+FFFD. Give each distinct escape an unused single BMP unit
// for this call, then restore it in the JSON response before decoding.
function parseWire(wire: string): string {
  if (!/\\ud[89a-f]/.test(wire)) return callText(wasm.ticket_intake_parse, wire)
  // Only the bounded output needs collision protection. It contains at most
  // 20,416 non-ASCII units, even when unrelated metadata fills the BMP.
  const decoded = callText(wasm.ticket_intake_parse, wire)
  if (!decoded.includes("�")) return decoded
  const used = new Set(decoded)
  const tokens = new Map<string, string>()
  const escapes = new Map<string, string>()
  let next = 0x3400
  const encoded = wire.replace(/\\\\|\\ud[89a-f][0-9a-f]{2}/g, escape => {
    if (escape.length === 2) return escape
    const prior = tokens.get(escape)
    if (prior) return prior
    while (used.has(String.fromCharCode(next))) next++
    const token = String.fromCharCode(next++)
    tokens.set(escape, token)
    escapes.set(token, escape)
    return token
  })
  return callText(wasm.ticket_intake_parse, encoded).replace(/[\u3400-\ud7ff]/g, c => escapes.get(c) ?? c)
}

export const ticketIntakeBackend = {
  ticketWebhookPolicy(): {
    method: string; event: string; limit: number; minMaster: number; masterError: string; domain: string
    unavailable: number; ignored: number; invalid: number; unauthorized: number; badMethod: number
  } {
    return JSON.parse(callOut(wasm.ticket_webhook_policy))
  },
  ticketIntakeReceiptKey(number: number): string {
    return callText(wasm.ticket_intake_receipt_key, String(number))
  },
  normalizeRepository(value: string): string | undefined {
    return callText(wasm.ticket_intake_repository, value) || undefined
  },
  ticketIntakeParse(value: unknown, configured?: string): TicketIntake | undefined {
    const wire = ticketWire(value, configured)
    return (JSON.parse(parseWire(wire)) as TicketIntake | null) ?? undefined
  },
  ticketIntakeRender({ issue, repository }: TicketIntake, prompt: boolean): string {
    return callText(wasm.ticket_intake_render, JSON.stringify({ issue, repository, prompt }))
  },
}
