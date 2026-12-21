import type { SettingsDefaults } from "../src/settings"
import type { SettingsHandle } from "../src/vault"
import {
  openStandaloneConversationStorage, openStandaloneConversationStorageOwner,
  type StandaloneConversationStorage,
  type StandaloneConversationStorageOwner,
} from "./standalone-conversation-storage"
import { standaloneSettingsHandle } from "./standalone-settings-authority"

// Keep SQLite types out of the portable admission and Fetch declarations.
const hosts = new WeakMap<object, StandaloneHostStorage>()

/** Disposable host storage composition: one checked SQLite owner, many isolated scopes. */
export interface StandaloneHostStorage {
  readonly fence: StandaloneConversationStorageOwner["fence"]
  readonly stateDirectory: string
  conversation(scopeID: string): StandaloneConversationStorage
  settings(scopeID: string, defaults?: SettingsDefaults): SettingsHandle
  close(): Promise<void>
}

/**
 * Compose the host's state and Settings adapters over one transaction owner.
 * This is process recovery wiring only; it does not qualify SQLite for machine
 * loss or authorize replacing the current authority.
 */
export async function openStandaloneHostStorage(stateDirectory: string): Promise<StandaloneHostStorage> {
  const owner = await openStandaloneConversationStorageOwner(stateDirectory)
  const host: StandaloneHostStorage = {
    stateDirectory, fence: owner.fence,
    conversation: scopeID => owner.scope(scopeID),
    settings: (scopeID, defaults = {}) => standaloneSettingsHandle(owner.scope(scopeID), defaults),
    close: () => owner.close(),
  }
  Object.freeze(host)
  hosts.set(host, host)
  return host
}

export async function openHostScope(directory: string, scope: string, binding?: object) {
  if (!binding) return openStandaloneConversationStorage(directory, scope)
  const owner = hosts.get(binding)
  if (!owner || owner.stateDirectory !== directory) throw new Error("Host storage directory mismatch")
  return owner.conversation(scope)
}
