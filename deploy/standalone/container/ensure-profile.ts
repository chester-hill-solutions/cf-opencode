import { randomBytes } from "node:crypto"
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"

// Runs as the unprivileged container uid (never root). Creates or validates the
// owner-only ephemeral synthetic fixture profile inside the already verified
// state directory. Never prints profile contents or token values.
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/
const profileName = "fixture-binding.json"

type Identity = { uid: number; gid: number }

function fail(message: string): never {
  process.stderr.write(JSON.stringify({ ok: false, error: message }) + "\n")
  process.exit(1)
}

function identity(): Identity {
  const uid = process.getuid?.()
  const gid = process.getgid?.()
  if (uid === undefined || gid === undefined) fail("unprivileged fixture identity required")
  return { uid, gid }
}

function validProfile(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort().join(",")
  const { developerToken, readerToken } = record
  const tokens = [developerToken, readerToken]
  const shape = tokens.every(token => typeof token === "string" && tokenPattern.test(token))
  return keys === "developerToken,readerToken" && shape && developerToken !== readerToken
}

function checkStateDirectory(root: string, who: Identity) {
  let entry
  try { entry = lstatSync(root) } catch { fail("missing fixture state directory") }
  const safe = [entry.isDirectory(), !entry.isSymbolicLink(), entry.uid === who.uid,
    entry.gid === who.gid, (entry.mode & 0o7777) === 0o700].every(Boolean)
  if (!safe) fail("unsafe fixture state directory")
}

function existingProfile(path: string, who: Identity): boolean {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT"
    if (missing) return false
    fail("unsafe fixture profile")
  }
  try {
    const entry = fstatSync(fd)
    const safe = [entry.isFile(), entry.nlink === 1, entry.uid === who.uid, entry.gid === who.gid,
      (entry.mode & 0o7777) === 0o600, entry.size > 0, entry.size <= 512].every(Boolean)
    if (!safe) fail("unsafe fixture profile")
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(fd, "utf8")) } catch { fail("invalid fixture profile") }
    if (!validProfile(parsed)) fail("invalid fixture profile")
    return true
  } finally {
    closeSync(fd)
  }
}

function createProfile(path: string) {
  const developer = randomBytes(32).toString("base64url")
  const reader = randomBytes(32).toString("base64url")
  if (developer === reader) fail("failed to generate ephemeral synthetic tokens")
  const payload = JSON.stringify({ developerToken: developer, readerToken: reader })
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
  let fd: number
  try { fd = openSync(path, flags, 0o600) }
  catch { fail("fixture profile already exists or cannot be created") }
  try {
    fchmodSync(fd, 0o600)
    writeFileSync(fd, payload)
    fsyncSync(fd)
  } catch {
    fail("cannot write fixture profile")
  } finally {
    closeSync(fd)
  }
}

const state = process.argv[2]
if (!state || state !== resolve(state)) fail("absolute fixture state directory required")
const who = identity()
checkStateDirectory(state, who)
const profile = join(state, profileName)
if (!existingProfile(profile, who)) createProfile(profile)
