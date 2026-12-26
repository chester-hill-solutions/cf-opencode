import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { writeFileSync } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { resolve } from "node:path"
import { conversationKey } from "../../src/tenancy"

/** Rehearsal-only synthetic conversation. No production identity, account or data outside the private state root. */
export const fixtureAgent = { tenantID: "rehearsal", agentID: "default" }
export const fixtureLocalName = "portable:session"
export const fixtureProfileName = "fixture-binding.json"
export const fixtureEnvironment = "ABOITEAU_FIXTURE_BINDING"

export type FixtureProfile = { developerToken: string; readerToken: string }

export function fixtureConversationKey() {
  return conversationKey(fixtureAgent, fixtureLocalName)
}

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/

function validProfile(value: unknown): value is FixtureProfile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (Object.keys(record).sort().join(",") !== "developerToken,readerToken") return false
  const { developerToken, readerToken } = record
  return typeof developerToken === "string" && typeof readerToken === "string" &&
    tokenPattern.test(developerToken) && tokenPattern.test(readerToken) && developerToken !== readerToken
}

/** Write fresh random credentials for one rehearsal state root. Never reuses or persists a production secret. */
export function writeFixtureProfile(state: string): FixtureProfile {
  const profile = {
    developerToken: randomBytes(32).toString("base64url"),
    readerToken: randomBytes(32).toString("base64url"),
  }
  writeFileSync(resolve(state, fixtureProfileName), JSON.stringify(profile), { mode: 0o600, flag: "wx" })
  return profile
}

async function checkedStateDirectory(state: string) {
  const directory = resolve(state)
  const entry = await lstat(directory).catch(() => undefined)
  if (!entry || entry.isSymbolicLink() || !entry.isDirectory() || entry.uid !== process.getuid?.() ||
    (entry.mode & 0o7777) !== 0o700) throw new Error("Unsafe fixture state directory")
  return directory
}

/** Load the rehearsal profile only on explicit opt-in from an owner-only file inside the private state directory. */
export async function readFixtureProfile(state: string): Promise<FixtureProfile> {
  if (process.env[fixtureEnvironment] !== "1") throw new Error("Fixture binding requires explicit rehearsal opt-in")
  const path = resolve(await checkedStateDirectory(state), fixtureProfileName)
  // Open once without following symlinks, then inspect the descriptor.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw new Error("Unsafe fixture profile") })
  try {
    const entry = await handle.stat()
    if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.() ||
      (entry.mode & 0o7777) !== 0o600 || entry.size > 512) throw new Error("Unsafe fixture profile")
    const parsed: unknown = JSON.parse(await handle.readFile("utf8"))
    if (!validProfile(parsed)) throw new Error("Invalid fixture profile")
    return parsed
  } finally { await handle.close() }
}
