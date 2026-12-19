import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { settingsReservationTransaction } from "../src/settings-reservations"
import type { SettingsDefaults } from "../src/settings"
import type { SettingsHandle } from "../src/vault"
import type { StandaloneConversationStorage } from "./standalone-conversation-storage"
import { StandaloneLedgerStaleGenerationError, type StandaloneLedgerFence } from "./standalone-ledger-owner"

export const STANDALONE_SETTINGS_FENCE_HEADER = "x-aboiteau-ledger-fence"
const HEADER = STANDALONE_SETTINGS_FENCE_HEADER
const MAX_NONCE_LENGTH = 128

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

/** Attach the caller activation's fence to every portable Settings request. */
export function fenceSettingsRequest(
  input: Request | string | URL,
  init: RequestInit | undefined,
  fence: StandaloneLedgerFence,
): { input: Request | string | URL; init: RequestInit | undefined } {
  const token = formatLedgerFence(fence)
  if (input instanceof Request) {
    const headers = new Headers(input.headers)
    headers.set(HEADER, token)
    return { input: new Request(input, { ...init, headers }), init: undefined }
  }
  const headers = new Headers(init?.headers)
  headers.set(HEADER, token)
  return { input, init: { ...init, headers } }
}

function toRequest(input: Request | string | URL, init: RequestInit | undefined): Request {
  if (input instanceof Request) return init === undefined ? input : new Request(input, init)
  return new Request(input instanceof URL ? input.href : input, init)
}

/**
 * Portable Settings accounting authority over one checked ledger handle.
 * Every accounting transaction carries the caller's durable generation and is
 * refused before its callback runs when that generation is retired.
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
      try {
        const response = await handleSettingsAccountingRequest(request, {
          transaction: run => storage.transaction(
            transaction => run(settingsReservationTransaction(transaction)),
            undefined,
            fence,
          ),
        }, defaults)
        return response ?? refusal(404, "not_found", "Settings route not found")
      } catch (error) {
        if (error instanceof StandaloneLedgerStaleGenerationError) {
          return refusal(409, "stale_generation", "Standalone ledger generation is retired; inspect the original operation")
        }
        throw error
      }
    },
  }
}
