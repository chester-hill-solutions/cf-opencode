import { openHostScope } from "./standalone-host-storage"
import {
  type StandaloneConversationStorage, type StandaloneConversationTransaction,
} from "./standalone-conversation-storage"

// A disposable scope is terminal even after a clean exit. A lost reply or
// unreadable receipt must never look like permission to prepare a new runtime.
export const DISPOSABLE_STOP_KEY = "standalone:disposable-stop:v1"

export async function requireUnretiredScope(tx: StandaloneConversationTransaction) {
  if (await tx.get(DISPOSABLE_STOP_KEY) !== undefined) throw new Error("Disposable scope is retired")
}

// Conversation storage takes the exclusive OS lease before SQLite opens.
// Within that process, all handles share its frozen fence. The host owns
// this claim from before its first read until retirement drains the handle.
const admissions = new WeakMap<StandaloneConversationStorage["fence"], Set<string>>()

export function admissionActive({ fence, scopeID }: StandaloneConversationStorage) {
  return admissions.get(fence)?.has(scopeID) === true
}

export async function openAdmissionStorage(directory: string, scope: string, owner?: object): Promise<StandaloneConversationStorage> {
  const handle = await openHostScope(directory, scope, owner)
  const scopes = admissions.get(handle.fence) ?? new Set<string>()
  if (scopes.has(scope)) {
    await handle.close()
    throw new Error("Admission already active")
  }
  admissions.set(handle.fence, scopes)
  scopes.add(scope)
  // Serialize with the supervisor's durable claim. Whichever arrives second
  // cannot pass: the supervisor sees this host or the host sees its receipt.
  let closing: Promise<void> | undefined
  const close = () => closing ??= handle.close().finally(() => scopes.delete(scope))
  try {
    await handle.transaction(requireUnretiredScope)
    return { ...handle, close }
  } catch (error) {
    await close()
    throw error
  }
}
