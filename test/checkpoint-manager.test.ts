import { Buffer } from "node:buffer"
import { describe, expect, inject, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import type { ConversationTurnList } from "../src/conversation/turn-list"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { ConversationCheckpoints } from "../src/conversation/checkpoints"
import { ConversationSourceCheckpoint } from "../src/conversation/source-checkpoint"
import { ConversationStore, type ConversationState } from "../src/state"
import type { ContainerPort } from "../src/opencode"
import { sourceCheckpointSHA256, WORKSPACE_SOURCE_CHECKPOINT } from "../src/workspace-source-checkpoint"
import { workspacePatchHeader } from "../src/workspace-patch"
import { workspaceID } from "../src/vault"
import { DEFAULT_CHUNK_SIZE } from "../src/archive-crypto"
import { runtimeCache } from "./helpers/runtime-cache"
import { newTurn } from "../src/turns"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function checkpointResponse(value: string): Response {
  const body = new TextEncoder().encode(value)
  return new Response(body, {
    headers: {
      "content-length": String(body.byteLength),
      "x-workspace-fingerprint": value,
    },
  })
}

function managerOptions(
  runtime: DurableObjectState,
  conversationID: string,
  options: {
    archiveEnv?: { VAULT_MASTER_KEY?: string; ALLOW_PLAINTEXT_ARCHIVES?: string }
    getControl: () => Promise<ContainerPort>
    schedule?: (at: number, reason: string) => Promise<void>
  },
) {
  return {
    conversationID,
    workspaceID: "default",
    store: new ConversationStore(runtime.storage),
    storage: runtime.storage,
    bucket: env.CHECKPOINTS,
    archiveEnv: options.archiveEnv ?? { ALLOW_PLAINTEXT_ARCHIVES: "1" },
    getControl: options.getControl,
    retry: {
      schedule: options.schedule ?? (async () => {}),
      cancel: async () => {},
    },
    count: async () => {},
    deliverError: async () => {},
  }
}

declare module "vitest" {
  interface ProvidedContext { coldPatchFixture?: string }
}

// The Bun Git fixture owns the checkout and asserts the downloaded tree and Work markup.
const fixture = inject("coldPatchFixture")
if (fixture) it("cold interrupted publication", async () => {
  const { binding, first, second }: { binding: WorkspaceRepositoryReceipt; first: string; second: string } = JSON.parse(fixture)
  const initial = new Uint8Array(Buffer.from(first, "base64"))
  const laterPatch = new Uint8Array(Buffer.from(second, "base64"))
  const patches = [initial, laterPatch]
  const original = await sourceCheckpointSHA256(initial)
  const replacement = await sourceCheckpointSHA256(laterPatch)
  expect(original).not.toBe(replacement)
  const key = defaultConversationKey("C1:cold-applied")
  const stub = env.CONVERSATION.getByName(key)
  const headers = await defaultTenantAuth(env)
  await runInDurableObject(stub, async (_, runtime) => {
    const control = { fetch: async () => new Response(patches.shift()) }
    const options = managerOptions(runtime, runtime.id.toString(), { archiveEnv: env, getControl: async () => control })
    const { store } = options
    const { repository, baseBranch, workingBranch } = binding
    await store.selectWorkspaceRepository({ repository, baseBranch, workingBranch }, binding.bindingID)
    expect(await store.acknowledgeWorkspaceRepository(binding)).toBe(true)
    const { source } = new ConversationCheckpoints({ ...options, workspaceID: workspaceID(env) })
    expect(await source.capture()).toBe(true)
    const old = (await store.get()).sourceCheckpoint
    if (!old) throw new Error("Missing first checkpoint")
    expect(old).toMatchObject({ encrypted: true, sha256: original })
    const later = newTurn({ delivery: "queue", digest: "later-edit", state: "completed" })
    await store.beginTurn({ ...later, finishedAt: old.capturedAt + 1 })
    const patch = store.patch.bind(store)
    let interrupted: string | undefined
    store.patch = async (delta, guard) => {
      if (delta.sourceCheckpoint) {
        interrupted = delta.sourceCheckpoint.sha256
        throw new Error("Interrupt after verification, before pointer publication")
      }
      return patch(delta, guard)
    }
    expect(await source.capture()).toBe(false)
    expect(interrupted).toBe(replacement)
    expect((await store.get()).sourceCheckpoint).toEqual(old)
  })
  await expect(runInDurableObject(stub, (_, state) => state.abort())).rejects.toThrow(/abort/i)
  const url = `https://harness.test/api/conversations/${encodeURIComponent(key)}`
  const turns = await SELF.fetch(url + "/turns", { headers })
  expect(turns.status).toBe(200)
  const { sourceRecovery: status } = await turns.json<ConversationTurnList>()
  expect(status).toMatchObject({
    source: { sha256: original, base: binding.baseCommit }, activityAfterCapture: true, sourceFailure: { phase: "source" },
  })
  const path = url + WORKSPACE_SOURCE_CHECKPOINT + "/patch?sha256="
  expect((await SELF.fetch(path + replacement, { headers })).status).toBe(409)
  const download = await SELF.fetch(path + status?.source?.sha256, { headers })
  expect(download.status).toBe(200)
  const bytes = Buffer.from(await download.arrayBuffer()).toString("base64")
  console.log("COLD_PATCH_RESULT=" + JSON.stringify({ status, bytes }))
}, 20000)

describe("ConversationCheckpoints publication fence", () => {
  it.each([
    { name: "missing", cursors: [undefined] },
    { name: "cyclic", cursors: ["first", "second", "first"] },
  ])("rejects a $name continuation instead of returning partial archive inventory", async ({ name, cursors }) => {
    const stub = env.CONVERSATION.getByName(`C1:checkpoint-list-${name}`)
    await runInDurableObject(stub, async (_instance, runtime) => {
      const options = managerOptions(runtime, runtime.id.toString(), {
        getControl: async () => { throw new Error("unexpected control request") },
      })
      let calls = 0
      const deleted: string[] = []
      const checkpoints = new ConversationCheckpoints({ ...options, bucket: {
        ...options.bucket,
        async list() {
          const index = calls++
          const objects = [{ key: `page-${index}`, size: 1 }]
          return { objects, truncated: index < cursors.length, cursor: cursors[index] }
        },
        async delete(key) { deleted.push(key) },
      } })
      await expect(checkpoints.objects()).rejects.toThrow(/pagination.*cursor/i)
      expect(calls).toBe(cursors.length)
      calls = 0
      await expect(checkpoints.deleteAll()).rejects.toThrow(/pagination.*cursor/i)
      expect(deleted).toEqual([])
    })
  })

  it.each([
    { frames: 16, changed: false },
    { frames: 1, changed: true },
  ])("streams encrypted split restore on stable versions only ($frames frames, changed=$changed)", async ({ frames, changed }) => {
    const stub = env.CONVERSATION.getByName(`C1:checkpoint-stream-reopen-${frames}`)
    await runInDurableObject(stub, async (_instance, runtime) => {
      const size = frames * DEFAULT_CHUNK_SIZE
      const options = managerOptions(runtime, runtime.id.toString(), {
        archiveEnv: { VAULT_MASTER_KEY: "aa".repeat(32) },
        getControl: async () => ({ fetch: async () => {
          let sent = 0
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent === size) return controller.close()
              controller.enqueue(new Uint8Array(DEFAULT_CHUNK_SIZE).fill(sent / DEFAULT_CHUNK_SIZE + 1))
              sent += DEFAULT_CHUNK_SIZE
            },
          }), { headers: { "content-length": String(size), "x-aboiteau-checkpoint": "split" } })
        } }),
      })
      expect(await new ConversationCheckpoints(options).captureOwned()).toBe(true)
      const reads = new Map<string, { bytes: number }[]>()
      const checkpoints = new ConversationCheckpoints({ ...options, bucket: {
        ...options.bucket,
        async get(key) {
          const object = await options.bucket.get(key)
          if (!object) return null
          const counts = reads.get(key) ?? []
          reads.set(key, counts)
          const read = { bytes: 0 }
          counts.push(read)
          const body = object.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              read.bytes += chunk.byteLength
              controller.enqueue(chunk)
            },
          }))
          const version = changed && counts.length === 2 ? "changed" : object.version
          return { key, version, size: object.size, customMetadata: object.customMetadata, body }
        },
      } })
      if (changed) {
        await expect(checkpoints.latest()).rejects.toThrow("checkpoint archive changed after verification")
        return
      }
      const restored = await checkpoints.latest()
      if (!restored?.state) throw new Error("missing split restore")
      for (const part of [restored.workspace, restored.state]) {
        const counts = reads.get(part.key) ?? []
        expect(counts).toHaveLength(2)
        const [verified, reopened] = counts
        if (!verified || !reopened) throw new Error("missing verification or reopen")
        expect(verified.bytes).toBe(part.size)
        expect(reopened.bytes).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE)
        const clear = await checkpoints.decryptBody(part.body, true, part.customMetadata)
        let received = 0
        await clear.pipeTo(new WritableStream<Uint8Array>({
          write(chunk) {
            expect(chunk.byteLength).toBe(DEFAULT_CHUNK_SIZE)
            expect(chunk[0]).toBe(received / DEFAULT_CHUNK_SIZE + 1)
            received += chunk.byteLength
            expect(reopened.bytes - received).toBeLessThan(2 * DEFAULT_CHUNK_SIZE)
          },
        }))
        expect(received).toBe(size)
        expect(reopened.bytes).toBe(part.size)
      }
    })
  }, 30_000)

  it("publishes encrypted source before the full archive settles and recovers it with a cold runtime", async () => {
    const key = defaultConversationKey("C1:checkpoint-source-recovery")
    const stub = env.CONVERSATION.getByName(key)
    const path = `https://harness.test/api/conversations/${encodeURIComponent(key)}${WORKSPACE_SOURCE_CHECKPOINT}`
    const headers = await defaultTenantAuth(env)
    const revision = { base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40) }
    const repository = "https://github.com/example/checkpoint-fixture"
    const bytes = new Uint8Array(new TextEncoder().encode(workspacePatchHeader(repository, revision)))
    const sha256 = await sourceCheckpointSHA256(bytes)
    await runInDurableObject(stub, async (instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const fullArchiveEntered = deferred()
      const releaseArchive = deferred()
      const selection = { repository, baseBranch: "main", workingBranch: "task/recovery" }
      const binding = { ...selection, schemaVersion: 1 as const, bindingID: crypto.randomUUID(), status: "bound" as const, baseCommit: revision.base }
      await store.selectWorkspaceRepository(selection, binding.bindingID)
      expect(await store.acknowledgeWorkspaceRepository(binding)).toBe(true)
      let captureStatus = 200
      const control = { async fetch(input: Request | URL | string, init?: RequestInit) {
        const request = input instanceof Request ? input : new Request(input, init)
        if (new URL(request.url).pathname === WORKSPACE_SOURCE_CHECKPOINT) {
          expect(await request.json()).toEqual({ workspaceRepository: binding })
          return new Response(captureStatus === 200 ? bytes : null, { status: captureStatus })
        }
        fullArchiveEntered.resolve()
        await releaseArchive.promise
        throw new DOMException("Synthetic timeout", "TimeoutError")
      } }
      const checkpoints = new ConversationCheckpoints({ ...managerOptions(runtime, runtime.id.toString(), {
        archiveEnv: env, getControl: async () => control,
      }), workspaceID: workspaceID(env) })
      const pending = checkpoints.captureOwned()
      await fullArchiveEntered.promise
      try {
        const status = await instance.fetch(new Request(`https://conversation${WORKSPACE_SOURCE_CHECKPOINT}`))
        expect(await status.json()).toMatchObject({ source: { ...revision, sha256 }, workspaceCheckpointAt: null })
        const stored = (await store.get()).sourceCheckpoint
        if (!stored) throw new Error("Missing source checkpoint")
        const sealed = await env.CHECKPOINTS.get(stored.key)
        expect(sealed?.customMetadata?.encrypted).toBe("1")
        expect(await sealed?.text()).not.toContain(repository)

        instance.transport = () => control
        await (instance as unknown as { controlPlane: { token(): Promise<string> } }).controlPlane.token()
        runtimeCache(instance).markVerified(control, "source-test-generation", true)
        const manual = await instance.fetch(new Request(`https://conversation${WORKSPACE_SOURCE_CHECKPOINT}`, { method: "POST" }))
        expect(manual.status).toBe(200)
        const latest = (await store.get()).sourceCheckpoint
        if (!latest) throw new Error("Missing manual capture")
        const restorable = await checkpoints.source.restorable()
        expect(restorable?.source.sha256).toBe(sha256)
        expect(restorable?.bytes).toEqual(bytes)
        const later = newTurn({ delivery: "queue", digest: "later-edit", state: "completed" })
        await store.beginTurn({ ...later, finishedAt: latest.capturedAt + 1 })
        captureStatus = 413
        const refused = await instance.fetch(new Request(`https://conversation${WORKSPACE_SOURCE_CHECKPOINT}`, { method: "POST" }))
        expect(refused.status).toBe(409)
        expect(await refused.json()).toMatchObject({ source: { ...revision, sha256 }, sourceFailure: { reason: "size_limit" } })
        runtimeCache(instance).invalidate()
        instance.transport = () => { throw new Error("Cold inspection must not call the runtime") }
      } finally { releaseArchive.resolve() }
      expect(await pending).toBe(false)
    })

    const status = await SELF.fetch(path, { headers })
    const metadata = await status.text()
    expect(JSON.parse(metadata)).toMatchObject({ source: { ...revision, sha256 }, checkpointPending: true, activityAfterCapture: true,
      workspaceFailure: { phase: "workspace", reason: "timeout" }, sourceFailure: { phase: "source", reason: "size_limit" } })
    expect(metadata).not.toMatch(/workspaces\/|encrypted|keyId/)
    expect((await SELF.fetch(`${path}/patch`)).status).toBe(401)
    expect((await SELF.fetch(`${path}/patch?sha256=${"0".repeat(64)}`, { headers })).status).toBe(409)
    const recovered = await SELF.fetch(`${path}/patch?sha256=${sha256}`, { headers })
    expect(recovered.headers.get("x-aboiteau-source-sha256")).toBe(sha256)
    expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(bytes)
    expect((await SELF.fetch(path, { method: "POST", headers })).status).toBe(409)
  })

  it("returns a typed storage quota refusal before any source checkpoint put", async () => {
    const revision = { base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40) }
    const repository = "https://github.com/example/checkpoint-fixture"
    const bytes = new Uint8Array(new TextEncoder().encode(workspacePatchHeader(repository, revision)))
    const binding = {
      repository, baseBranch: "main", workingBranch: "task/quota-refusal",
      schemaVersion: 1 as const, bindingID: crypto.randomUUID(), status: "bound" as const, baseCommit: revision.base,
    }
    let state: ConversationState = { seen: [], pending: {}, workspaceRepository: binding }
    const refusal = {
      ok: false as const, code: "quota_exceeded" as const, error: "quota exceeded: storage",
      quota: { limit: "storage" as const, scope: "tenant" as const, used: 11, max: 10, metric: "bytes" as const },
    }
    let puts = 0
    const source = new ConversationSourceCheckpoint({
      store: {
        get: async () => state,
        patch: async (patch) => { state = { ...state, ...patch }; return state },
      },
      bucket: {
        put: async () => { puts += 1 },
        get: async () => null,
        delete: async () => {},
      },
      prefix: () => "workspaces/source-quota/",
      control: async () => ({ fetch: async () => new Response(bytes) }),
      quota: {
        reserve: async () => ({ kind: "refused" as const, refusal }),
        revert: async () => {}, release: async () => {},
      },
      archiveKey: async () => undefined,
      keyId: async () => undefined,
      decrypt: async (body) => body,
      allowsPlaintext: () => true,
    })
    const response = await source.request(
      new Request(`https://conversation${WORKSPACE_SOURCE_CHECKPOINT}`, { method: "POST" }),
      () => source.captureResult(),
    )
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual(refusal)
    expect(puts).toBe(0)
    expect(state.sourceCheckpoint).toBeUndefined()
    expect(state.sourceCheckpointFailure).toMatchObject({ phase: "source", reason: "quota" })
  })

  it.each(["binding", "source"])("preserves the verified winner when the %s changes during publication", async change => {
    const stub = env.CONVERSATION.getByName("checkpoint-publication-" + change)
    await runInDurableObject(stub, async (_instance, runtime) => {
      const base = "a".repeat(40)
      const repository = "https://github.com/example/checkpoint-fixture"
      const binding = {
        repository, baseBranch: "main", workingBranch: "task/source-recovery",
        schemaVersion: 1 as const, bindingID: crypto.randomUUID(), status: "bound" as const, baseCommit: base,
      }
      const oldBytes = new Uint8Array(new TextEncoder().encode(workspacePatchHeader(repository, {
        base, commit: "b".repeat(40), tree: "c".repeat(40),
      })))
      const oldSource = {
        base, commit: "b".repeat(40), tree: "c".repeat(40), bindingID: binding.bindingID,
        capturedAt: 1, sha256: await sourceCheckpointSHA256(oldBytes), bytes: oldBytes.byteLength,
        key: "workspaces/source-race/source-old.patch", encrypted: false,
      }
      const newBytes = new Uint8Array(new TextEncoder().encode(workspacePatchHeader(repository, {
        base, commit: "d".repeat(40), tree: "e".repeat(40),
      })))
      const store = new ConversationStore(runtime.storage)
      const initial = { seen: [], pending: {}, workspaceRepository: binding, sourceCheckpoint: oldSource }
      await runtime.storage.put("state", initial)
      const winner = change === "binding" ? oldSource : { ...oldSource, key: "workspaces/source-race/winner.patch" }
      const objects = new Map([[oldSource.key, oldBytes]])
      objects.set(winner.key, oldBytes)
      const deleted: string[] = []
      let newKey: string | undefined
      const source = new ConversationSourceCheckpoint({
        store,
        bucket: {
          put: async (key, bytes) => {
            newKey = key
            objects.set(key, new Uint8Array(bytes))
          },
          get: async key => {
            const bytes = objects.get(key)
            if (change === "binding") await runtime.storage.put("state", { ...initial, workspaceRepository: { ...binding, workingBranch: "task/moved" } })
            else await store.patch({ sourceCheckpoint: winner })
            return bytes ? { body: new Blob([bytes]).stream(), customMetadata: { encrypted: "0" } } : null
          },
          delete: async key => { deleted.push(key); objects.delete(key) },
        },
        prefix: () => "workspaces/source-race/",
        control: async () => ({ fetch: async () => new Response(newBytes) }),
        archiveKey: async () => undefined,
        keyId: async () => undefined,
        decrypt: async body => body,
        allowsPlaintext: () => true,
      })

      await expect(source.captureResult()).resolves.toMatchObject({ saved: false })
      const state = await store.get()
      expect(state.sourceCheckpoint).toEqual(winner)
      expect(state.sourceCheckpointFailure).toMatchObject({ phase: "source", reason: "unavailable" })
      expect(newKey).toBeDefined()
      expect(deleted).toEqual([newKey])
      expect(new Set(objects.keys())).toEqual(new Set([oldSource.key, winner.key]))
    })
  })

  it("authenticates both split archives and rejects corrupted bytes or plaintext idle close", async () => {
    const stub = env.CONVERSATION.getByName("C1:checkpoint-split-verification")
    await runInDurableObject(stub, async (_instance, runtime) => {
      const id = runtime.id.toString()
      const create = (archiveEnv: { VAULT_MASTER_KEY?: string; ALLOW_PLAINTEXT_ARCHIVES?: string }) => new ConversationCheckpoints(managerOptions(runtime, id, {
        archiveEnv,
        getControl: async () => ({ fetch: async () => {
          const response = checkpointResponse("archive-body")
          response.headers.set("x-aboiteau-checkpoint", "split")
          return response
        } }),
      }))
      const encrypted = create({ VAULT_MASTER_KEY: "aa".repeat(32) })
      expect(await encrypted.captureOwned()).toBe(true)
      const manifest = (await new ConversationStore(runtime.storage).get()).checkpointManifest!
      await expect(encrypted.verifySplitArchive(manifest, true)).resolves.toBeUndefined()
      const part = manifest.state!
      const stored = await env.CHECKPOINTS.get(part.key)
      const bytes = new Uint8Array(await stored!.arrayBuffer())
      bytes[bytes.length - 1] ^= 1
      await env.CHECKPOINTS.put(part.key, bytes, { customMetadata: { encrypted: "1" } })
      await expect(encrypted.verifySplitArchive(manifest, true)).rejects.toThrow()

      await runtime.storage.delete("state")
      const plaintext = create({ ALLOW_PLAINTEXT_ARCHIVES: "1" })
      expect(await plaintext.captureOwned()).toBe(true)
      const plainManifest = (await new ConversationStore(runtime.storage).get()).checkpointManifest!
      await expect(plaintext.verifySplitArchive(plainManifest)).resolves.toBeUndefined()
      await expect(plaintext.verifySplitArchive(plainManifest, true)).rejects.toThrow("plaintext checkpoint archives are disabled")
    })
  })

  it("serializes concurrent archives through publication and pruning", async () => {
    const stub = env.CONVERSATION.getByName("C1:checkpoint-manager-concurrent")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const id = runtime.id.toString()
      const enteredFirst = deferred()
      const releaseFirst = deferred()
      const entries: Array<{ call: number; publishedAtEntry?: string }> = []
      let calls = 0
      const options = managerOptions(runtime, id, {
        getControl: async () => ({
          fetch: async () => {
            const call = ++calls
            const state = await runtime.storage.get<{ checkpointKey?: string }>("state")
            entries.push({ call, publishedAtEntry: state?.checkpointKey })
            if (call === 1) {
              enteredFirst.resolve()
              await releaseFirst.promise
            }
            return checkpointResponse(`archive-${call}`)
          },
        }),
      })
      const checkpoints = new ConversationCheckpoints(options)
      const first = checkpoints.capture()
      await enteredFirst.promise
      const second = checkpoints.capture()

      // Let the second call contend while the first is held inside its control
      // request. The module must not enter the control port or publish early.
      await new Promise((resolve) => setTimeout(resolve, 5))
      const callsWhileBlocked = calls
      const publishedWhileBlocked = await runtime.storage.get<{ checkpointKey?: string }>("state")
      releaseFirst.resolve()
      const firstSaved = await first
      const secondSaved = await second
      const state = await runtime.storage.get<{ checkpointKey?: string; checkpointFingerprint?: string }>("state")
      const objects = await env.CHECKPOINTS.list({ prefix: `workspaces/${id}/` })
      const latest = await checkpoints.latest()
      return {
        callsWhileBlocked,
        publishedWhileBlocked,
        firstSaved,
        secondSaved,
        state,
        entries,
        objects: objects.objects.map((object) => object.key),
        latestText: latest ? await new Response(latest.workspace.body).text() : undefined,
      }
    })

    expect(result.callsWhileBlocked).toBe(1)
    expect(result.publishedWhileBlocked?.checkpointKey).toBeUndefined()
    expect(result.firstSaved).toBe(true)
    expect(result.secondSaved).toBe(true)
    expect(result.entries).toHaveLength(2)
    expect(result.entries[1]?.publishedAtEntry).toBeTruthy()
    expect(result.state?.checkpointFingerprint).toBe("archive-2")
    expect(result.objects).toHaveLength(2)
    expect(result.latestText).toBe("archive-2")
  })

  it("releases the publication fence only after failure retry bookkeeping completes", async () => {
    const stub = env.CONVERSATION.getByName("C1:checkpoint-manager-failure")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const id = runtime.id.toString()
      const archiveEnv = { ALLOW_PLAINTEXT_ARCHIVES: "0" }
      const retryEntered = deferred()
      const releaseRetry = deferred()
      let controls = 0
      const checkpoints = new ConversationCheckpoints(managerOptions(runtime, id, {
        archiveEnv,
        getControl: async () => ({
          fetch: async () => {
            controls++
            return checkpointResponse("recovered-archive")
          },
        }),
        schedule: async () => {
          retryEntered.resolve()
          await releaseRetry.promise
        },
      }))

      const first = checkpoints.capture()
      await retryEntered.promise
      const second = checkpoints.capture()
      await new Promise((resolve) => setTimeout(resolve, 5))
      const controlsWhileRetryPending = controls
      const pendingWhileRetryPending = await runtime.storage.get<{ checkpointPending?: boolean }>("state")
      archiveEnv.ALLOW_PLAINTEXT_ARCHIVES = "1"
      releaseRetry.resolve()
      const firstSaved = await first
      const secondSaved = await second
      const state = await runtime.storage.get<{ checkpointPending?: boolean; checkpointKey?: string }>("state")
      return { controlsWhileRetryPending, pendingWhileRetryPending, firstSaved, secondSaved, state, controls }
    })

    expect(result.controlsWhileRetryPending).toBe(0)
    expect(result.pendingWhileRetryPending?.checkpointPending).toBe(true)
    expect(result.firstSaved).toBe(false)
    expect(result.secondSaved).toBe(true)
    expect(result.controls).toBe(1)
    expect(result.state?.checkpointPending).toBeUndefined()
    expect(result.state?.checkpointKey).toContain("/workspace-")
  })

  it("abandons after three durable checkpoint retries, retaining the prior archive", async () => {
    const stub = env.CONVERSATION.getByName("C1:checkpoint-retry-cap")
    await runInDurableObject(stub, async (_, runtime) => {
      const store = new ConversationStore(runtime.storage)
      await store.patch({ phase: "idle", checkpointPending: true, checkpointKey: "prior" })
      const deadlines: number[] = []
      let cancellations = 0
      const options = managerOptions(runtime, "retry-cap", {
        getControl: async () => { throw new Error("offline") },
        schedule: async at => { deadlines.push(at) },
      })
      options.retry.cancel = async () => { cancellations++ }
      for (let attempt = 1; attempt <= 3; attempt++) {
        const before = Date.now()
        await new ConversationCheckpoints(options).retry()
        expect((await store.get()).checkpointAttempts).toBe(attempt)
        expect(deadlines.at(-1)).toBeGreaterThanOrEqual(before + 30_000)
      }
      await new ConversationCheckpoints(options).retry()
      const after = await store.get()
      expect(after.checkpointKey).toBe("prior")
      expect(after.checkpointPending).toBeUndefined()
      expect(deadlines).toHaveLength(3)
      expect(cancellations).toBe(1)
    })
  }, 30_000)
})
