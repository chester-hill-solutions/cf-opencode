import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { settingsReservationTransaction } from "../src/settings-reservations"
import type { SettingsDefaults } from "../src/settings"
import type { SettingsHandle } from "../src/vault"
import type { StandaloneConversationStorage } from "./standalone-conversation-storage"
import {
  StandaloneLedgerStaleGenerationError,
  StandaloneLedgerTransactionRetiredError,
  type StandaloneLedgerFence,
} from "./standalone-ledger-owner"

export const STANDALONE_SETTINGS_FENCE_HEADER = "x-aboiteau-ledger-fence"
export const STANDALONE_SETTINGS_ACTIVATION_HEADER = "x-aboiteau-settings-activation"
const HEADER = STANDALONE_SETTINGS_FENCE_HEADER
const ACTIVATION_HEADER = STANDALONE_SETTINGS_ACTIVATION_HEADER
const MAX_NONCE_LENGTH = 128

const settingsActivations = new Map<string, { conversationID: string; current: () => boolean }>()

export interface StandaloneSettingsActivation {
  readonly token: string
  retire(): void
}

/** Register one live activation for its Settings accounting calls. */
export function createSettingsActivation(conversationID: string, current: () => boolean): StandaloneSettingsActivation {
  if (!conversationID || typeof current !== "function") throw new TypeError("Standalone settings activation predicate is invalid")
  const token = "act_" + crypto.randomUUID().replaceAll("-", "")
  const record = { conversationID, current }
  settingsActivations.set(token, record)
  let retired = false
  return {
    token,
    retire() {
      if (retired) return
      retired = true
      settingsActivations.delete(token)
    },
  }
}

export function settingsActivationCurrent(activation: StandaloneSettingsActivation, scope: string) {
  const token = activation.token
  const record = settingsActivations.get(token)
  if (!record || record.conversationID !== scope) throw new Error("Settings activation owner mismatch")
  return activationPredicate(token, record)
}

function activationPredicate(token: string, record: { current: () => boolean }) {
  return () => settingsActivations.get(token) === record && record.current()
}

function refusal(status: number, code: string, error: string): Response {
  return Response.json({ ok: false, code, error }, { status, headers: { "cache-control": "no-store" } })
}

function validNonce(value: string): boolean {
  if (value.length < 1 || value.length > MAX_NONCE_LENGTH) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f || code === 0x3a) return false
  }
  return true
}

function validFenceInput(fence: StandaloneLedgerFence): boolean {
  return Number.isSafeInteger(fence.generation) && fence.generation >= 1 &&
    typeof fence.ownerNonce === "string" && validNonce(fence.ownerNonce)
}

/** Serialize a durable ledger generation for the trusted standalone Settings hop. */
export function formatLedgerFence(fence: StandaloneLedgerFence): string {
  if (!validFenceInput(fence)) throw new TypeError("Standalone ledger fence is invalid")
  return fence.generation + ":" + fence.ownerNonce
}

/** Parse an incoming fence without guessing defaults. Malformed tokens fail closed. */
export function parseLedgerFence(value: string | null): StandaloneLedgerFence | undefined {
  if (!value) return undefined
  const separator = value.indexOf(":")
  if (separator < 1) return undefined
  const generationText = value.slice(0, separator)
  const ownerNonce = value.slice(separator + 1)
  if (!/^[1-9][0-9]{0,15}$/.test(generationText)) return undefined
  const generation = Number(generationText)
  if (!Number.isSafeInteger(generation) || generation < 1) return undefined
  const fence = { generation, ownerNonce }
  return validFenceInput(fence) ? fence : undefined
}

function fencedHeaders(input: Headers, fence: string, activation?: string): Headers {
  const headers = new Headers(input)
  headers.set(HEADER, fence)
  if (activation !== undefined) headers.set(ACTIVATION_HEADER, activation)
  return headers
}

/** Attach the caller activation's fence and liveness token to every portable Settings request. */
export function fenceSettingsRequest(
  input: Request | string | URL,
  init: RequestInit | undefined,
  fence: StandaloneLedgerFence,
  activation?: string,
): { input: Request | string | URL; init: RequestInit | undefined } {
  const token = formatLedgerFence(fence)
  if (input instanceof Request) {
    const headers = new Headers(input.headers)
    const overrides = new Headers(init?.headers)
    overrides.forEach((value, name) => headers.set(name, value))
    const stamped = fencedHeaders(headers, token, activation)
    return { input: new Request(input, { ...init, headers: stamped }), init: undefined }
  }
  return { input, init: { ...init, headers: fencedHeaders(new Headers(init?.headers), token, activation) } }
}

export function toRequest(input: Request | string | URL, init: RequestInit | undefined): Request {
  if (input instanceof Request) return init === undefined ? input : new Request(input, init)
  return new Request(input instanceof URL ? input.href : input, init)
}

// The ledger lease is shared by sibling conversations. Its fence cannot
// establish which one owns an individual accounting request.
async function matchesActivation(request: Request, conversationID: string) {
  if (request.method === "POST") {
    const body: unknown = await request.clone().json().catch(() => undefined)
    return !!body && typeof body === "object" && "conversationID" in body && body.conversationID === conversationID
  }
  const url = new URL(request.url)
  return url.pathname !== "/usage/cutover" || url.searchParams.get("conversationID") === conversationID
}

/**
 * Portable Settings accounting authority over one checked ledger handle.
 * Every accounting transaction carries the caller's durable generation and
 * live activation token; a retired owner or activation is refused or rolled
 * back before commit.
 */
export function standaloneSettingsHandle(
  storage: Pick<StandaloneConversationStorage, "transaction">,
  defaults: SettingsDefaults = {},
): SettingsHandle {
  return {
    async fetch(input, init) {
      const request = toRequest(input, init)
      const fence = parseLedgerFence(request.headers.get(HEADER))
      if (!fence) return refusal(403, "ledger_fence_required", "A current standalone ledger generation is required")
      const activationToken = request.headers.get(ACTIVATION_HEADER)
      if (!activationToken) {
        return refusal(403, "settings_activation_required", "A live standalone Settings activation is required")
      }
      const record = settingsActivations.get(activationToken)
      if (!record) return refusal(409, "activation_retired", "Standalone Settings activation has retired")
      if (!await matchesActivation(request, record.conversationID)) {
        return refusal(409, "activation_owner_mismatch", "Accounting conversation does not own this activation")
      }
      const current = activationPredicate(activationToken, record)
      if (!current()) return refusal(409, "activation_retired", "Standalone Settings activation has retired")
      try {
        const response = await handleSettingsAccountingRequest(request, {
          transaction: run => storage.transaction(
            transaction => {
              if (!current()) throw new StandaloneLedgerTransactionRetiredError()
              return run(settingsReservationTransaction(transaction))
            },
            current,
            fence,
          ),
        }, defaults)
        return response ?? refusal(404, "not_found", "Settings route not found")
      } catch (error) {
        if (error instanceof StandaloneLedgerStaleGenerationError) {
          return refusal(409, "stale_generation", "Standalone ledger generation is retired; inspect the original operation")
        }
        if (error instanceof StandaloneLedgerTransactionRetiredError) {
          return refusal(409, "activation_retired", "Standalone Settings activation retired before commit")
        }
        throw error
      }
    },
  }
}
