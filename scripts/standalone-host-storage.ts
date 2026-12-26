import type { SettingsDefaults } from "../src/settings"
import type { SettingsHandle } from "../src/vault"
import {
  conversationStorageOwner, openStandaloneConversationStorage, openStandaloneConversationStorageOwner,
  type StandaloneConversationStorage,
  type StandaloneConversationStorageOwner,
} from "./standalone-conversation-storage"
import { isDigest } from "./standalone-ledger-schema"
import { openStandaloneWorkspaceLedger, type StandaloneLegacyImportResult } from "./standalone-workspace-ledger"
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
  return composeHost(stateDirectory, await openStandaloneConversationStorageOwner(stateDirectory))
}

/** Explicit disposable recovery only. Preserve raw keys; never schedule imported work. */
export async function recoverStandaloneHostStorage(
  stateDirectory: string,
  { sourcePath, fixtureVersion, expectedDigest }: {
    readonly sourcePath: string
    readonly fixtureVersion: 1
    readonly expectedDigest: string
  },
): Promise<{ host: StandaloneHostStorage; receipt: StandaloneLegacyImportResult }> {
  if (!isDigest(expectedDigest)) throw new TypeError("Standalone recovery requires a pinned fixture digest")
  const ledger = await openStandaloneWorkspaceLedger(stateDirectory, { recovery: true })
  try {
    const receipt = await ledger.importLegacyFixture({ sourcePath, fixtureVersion, expectedDigest, expectedFence: ledger.fence })
    return { host: composeHost(stateDirectory, conversationStorageOwner(ledger)), receipt }
  } catch (error) {
    await ledger.close()
    throw error
  }
}

function composeHost(stateDirectory: string, owner: StandaloneConversationStorageOwner): StandaloneHostStorage {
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
