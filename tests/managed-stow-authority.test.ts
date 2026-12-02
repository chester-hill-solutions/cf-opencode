import { afterEach, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"
import { verifyManagedStowAuthority } from "../scripts/managed-stow-authority"

const roots: string[] = []
const MARKER = "service/authority-v1"
const HEAD = "workspace/head"

function privateRoot() {
  const root = mkdtempSync(join(tmpdir(), "managed-stow-authority-"))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

function peerToken() { return randomBytes(32).toString("base64url") }

function memoryAPI(initial: Record<string, Uint8Array> = {}) {
  const objects = new Map(Object.entries(initial)), gets: string[] = []
  let puts = 0, loseNextPutAck = false, failGetStatus: number | undefined
  const api: WorkspaceObjectAPI = {
    async get(key) {
      gets.push(key)
      if (failGetStatus !== undefined) throw Object.assign(new Error("read failed"), { status: failGetStatus })
      const data = objects.get(key)
      if (!data) throw Object.assign(new Error("missing"), { status: 404 })
      return { data, etag: `etag-${key}` }
    },
    async put(key, data, options) {
      if (options.ifNoneMatch === "*" && objects.has(key)) {
        throw Object.assign(new Error("already exists"), { code: "precondition_failed" })
      }
      puts++
      objects.set(key, Uint8Array.from(data))
      if (loseNextPutAck) {
        loseNextPutAck = false
        throw new Error("fixture lost acknowledgement")
      }
    },
  }
  return {
    api,
    objects,
    gets,
    putCount: () => puts,
    loseAck() { loseNextPutAck = true },
    failReads(status: number) { failGetStatus = status },
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("managed Stow authority pairing", () => {
  test("pairs an empty store once and confirms the same identity on restart", async () => {
    const root = privateRoot(), token = peerToken(), store = memoryAPI()
    await verifyManagedStowAuthority(root, token, store.api)
    const remote = store.objects.get(MARKER)
    expect(remote).toBeDefined()
    expect(new TextDecoder().decode(remote)).not.toContain(token)
    expect(store.gets).toContain(HEAD)
    const local = join(root, "managed-stow-authority.json")
    expect(statSync(local).mode & 0o777).toBe(0o600)
    const localBytes = readFileSync(local)
    await verifyManagedStowAuthority(root, token, store.api)
    expect(store.putCount()).toBe(1)
    expect(readFileSync(local)).toEqual(localBytes)
  })

  test("recovers marker write before local confirmation and a lost successful PUT acknowledgement", async () => {
    const root = privateRoot(), token = peerToken(), store = memoryAPI()
    const local = join(root, "managed-stow-authority.json")
    // Force the durable local step to fail after the remote marker was committed.
    chmodSync(root, 0o500)
    await expect(verifyManagedStowAuthority(root, token, store.api)).rejects.toThrow()
    expect(store.putCount()).toBe(1)
    chmodSync(root, 0o700)
    await verifyManagedStowAuthority(root, token, store.api)
    expect(store.putCount()).toBe(1)
    expect(readFileSync(local).length).toBeGreaterThan(0)

    const secondRoot = privateRoot(), secondStore = memoryAPI()
    secondStore.loseAck()
    await verifyManagedStowAuthority(secondRoot, peerToken(), secondStore.api)
    expect(secondStore.putCount()).toBe(1)
    expect(readFileSync(join(secondRoot, "managed-stow-authority.json")).length).toBeGreaterThan(0)
  })

  test("never recreates a missing remote marker after local confirmation", async () => {
    const root = privateRoot(), token = peerToken(), store = memoryAPI()
    await verifyManagedStowAuthority(root, token, store.api)
    store.objects.delete(MARKER)
    await expect(verifyManagedStowAuthority(root, token, store.api)).rejects.toThrow(/missing after local confirmation/)
    expect(store.putCount()).toBe(1)
    expect(store.objects.has(MARKER)).toBe(false)
  })

  test("rejects foreign markers, existing workspace heads, and unknown reads", async () => {
    const root = privateRoot(), token = peerToken()
    const foreign = memoryAPI({ [MARKER]: new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, identity: "a".repeat(64) })) })
    await expect(verifyManagedStowAuthority(root, token, foreign.api)).rejects.toThrow(/different scope/)
    expect(foreign.putCount()).toBe(0)

    const occupied = memoryAPI({ [HEAD]: new TextEncoder().encode("existing") })
    await expect(verifyManagedStowAuthority(root, token, occupied.api)).rejects.toThrow(/workspace head/)
    expect(occupied.putCount()).toBe(0)

    const unknown = memoryAPI()
    unknown.failReads(503)
    await expect(verifyManagedStowAuthority(root, token, unknown.api)).rejects.toThrow(/verify managed Stow authority marker/)
    expect(unknown.putCount()).toBe(0)
  })

  test("rejects local identity changes and does not treat authorization failures as missing", async () => {
    const root = privateRoot(), firstToken = peerToken(), store = memoryAPI()
    await verifyManagedStowAuthority(root, firstToken, store.api)
    await expect(verifyManagedStowAuthority(root, peerToken(), store.api)).rejects.toThrow(/local authority confirmation belongs/)
    const unauthorized = memoryAPI()
    unauthorized.failReads(403)
    await expect(verifyManagedStowAuthority(privateRoot(), peerToken(), unauthorized.api)).rejects.toThrow(/verify managed Stow authority marker/)
    expect(unauthorized.putCount()).toBe(0)
  })
})
