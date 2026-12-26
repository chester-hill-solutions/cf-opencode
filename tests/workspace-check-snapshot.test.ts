import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  verifyWorkspaceCheckSnapshot, WorkspaceCheckGraph, workspaceCheckObjectOID, WorkspaceCheckSnapshotError, WORKSPACE_CHECK_SNAPSHOT_LIMITS as limits,
  type WorkspaceCheckSnapshot, type WorkspaceCheckGitObject,
} from "../src/workspace-check-snapshot"
import { StowWorkspaceCheckSource } from "../src/stow-workspace-check-source"
import {
  invokeWorkspaceCheckSnapshot, readWorkspaceCheckBaseHead, readWorkspaceCheckBaseSnapshot,
  readWorkspaceCheckHead, readWorkspaceCheckSnapshot, workspaceCheckSnapshotInput,
} from "../workspace-check-snapshot"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { streamWorkspaceCheckSnapshot, verifyWorkspaceCheckStream } from "../src/workspace-check-stream"

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
const bytes = (value: string) => new TextEncoder().encode(value)
const binding = (baseCommit: string): WorkspaceRepositoryReceipt => ({ schemaVersion: 1, bindingID: randomUUID(), repository: "https://github.com/example/snapshot", baseBranch: "main", workingBranch: "aboiteau/check", status: "bound", baseCommit })

async function graph(entries: Array<{ name: string | Uint8Array; content: string | Uint8Array; mode?: string }>, algorithm: "SHA-1" | "SHA-256" = "SHA-1"): Promise<WorkspaceCheckSnapshot> {
  const objects = new Map<string, WorkspaceCheckGitObject>()
  const store = async (type: WorkspaceCheckGitObject["type"], content: Uint8Array) => {
    const oid = await workspaceCheckObjectOID(type, content, algorithm)
    objects.set(oid, { oid, type, contentBase64: Buffer.from(content).toString("base64") })
    return oid
  }
  const parts: Buffer[] = []
  for (const entry of entries) {
    const id = await store("blob", typeof entry.content === "string" ? bytes(entry.content) : entry.content)
    parts.push(Buffer.from(`${entry.mode ?? "100644"} `), Buffer.from(entry.name), Buffer.from([0]), Buffer.from(id, "hex"))
  }
  const tree = await store("tree", Buffer.concat(parts))
  const commit = await store("commit", bytes(`tree ${tree}\nauthor Fixture <fixture@example.invalid> 0 +0000\ncommitter Fixture <fixture@example.invalid> 0 +0000\n\nfixture\n`))
  return { schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository: binding(commit), commit, tree, objects: [...objects.values()] }
}

function repository() {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-check-snapshot-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const run = (args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore", timeout: 10_000,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" } })
    if (result.exitCode !== 0) throw new Error("synthetic snapshot fixture failed")
    return result.stdout.toString().trim()
  }
  run(["init", "-b", "aboiteau/check"])
  run(["config", "user.name", "Fixture"]); run(["config", "user.email", "fixture@example.invalid"])
  run(["remote", "add", "origin", "https://github.com/example/snapshot"])
  mkdirSync(join(root, "nested"))
  writeFileSync(join(root, ".gitattributes"), "hidden.txt export-ignore\nsubst.txt export-subst\n*.filter filter=malicious\n")
  writeFileSync(join(root, "hidden.txt"), "must remain included\n")
  writeFileSync(join(root, "subst.txt"), "$Format:%H$\n")
  writeFileSync(join(root, "tracked.filter"), "committed bytes\n")
  writeFileSync(join(root, "nested", "binary.bin"), Buffer.from([0, 255, 10, 0, 42]))
  run(["add", "."]); run(["commit", "-m", "fixture"])
  const commit = run(["rev-parse", "HEAD"])
  return { root, run, commit, receipt: binding(commit) }
}

describe("cryptographic committed snapshot graph", () => {
  test("stream graph validates metadata before reading bytes and preserves entry order", async () => {
    const input = await graph([{ name: "z", content: "same" }, { name: "a", content: "same", mode: "100755" }], "SHA-256")
    const reader = new WorkspaceCheckGraph(input)
    const unread = { get contentBase64(): string { throw new Error("unexpected content read") } }
    for (const oid of ["a".repeat(40), "A".repeat(64), "a".repeat(65)]) {
      expect(() => reader.add({ oid, type: "blob", get contentBase64() { return unread.contentBase64 } })).toThrow(WorkspaceCheckSnapshotError)
    }
    expect(() => reader.add({ oid: input.commit, type: "tag", get contentBase64() { return unread.contentBase64 } })).toThrow(WorkspaceCheckSnapshotError)
    for (const object of input.objects) expect(reader.add(object)).toEqual(object)
    expect(() => reader.add(input.objects[0])).toThrow(WorkspaceCheckSnapshotError)
    expect(reader.finish().files.map(file => file.path)).toEqual(["z", "a"])
  })

  test("stream graph distinguishes malformed commit UTF-8 from invalid links", async () => {
    const input = await graph([])
    const data = Uint8Array.of(255, 10)
    const commit = await workspaceCheckObjectOID("commit", data, "SHA-1")
    const reader = new WorkspaceCheckGraph({ ...input, commit })
    reader.add({ oid: commit, type: "commit", contentBase64: Buffer.from(data).toString("base64") })
    expect(() => reader.finish()).toThrow(TypeError)
    for (const target of ["../file", "file/..", ".git", "missing/../file", Uint8Array.of(255)]) {
      const linked = await graph([{ name: "file", content: "" }, { name: "link", mode: "120000", content: target }])
      const links = new WorkspaceCheckGraph(linked)
      for (const object of linked.objects) links.add(object)
      expect(() => links.finish()).toThrow(WorkspaceCheckSnapshotError)
    }
  })

  test("streams a blob above the old limit and preserves the canonical digest across split frames", async () => {
    const input = await graph([{ name: "large.bin", content: new Uint8Array(3 * 1024 * 1024).fill(173) }])
    const snapshot = await verifyWorkspaceCheckSnapshot(input)
    const { body, bytes: length } = streamWorkspaceCheckSnapshot(snapshot)
    const split = new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, out) {
      for (let offset = 0; offset < chunk.length; offset += 8191) out.enqueue(chunk.subarray(offset, offset + 8191))
    } })
    const accept = spyOn({ identity: () => {} }, "identity")
    await body.pipeThrough(split).pipeThrough(verifyWorkspaceCheckStream(length, accept)).pipeTo(new WritableStream())
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ commit: snapshot.commit, tree: snapshot.tree, snapshotSHA256: snapshot.snapshotSHA256 }))
  })

  test("rejects truncated framing, altered bytes and a claimed length mismatch", async () => {
    const snapshot = await verifyWorkspaceCheckSnapshot(await graph([{ name: "a", content: "fixture" }]))
    const { body } = streamWorkspaceCheckSnapshot(snapshot)
    const wire = await new Response(body).text()
    const accept = spyOn({ identity: () => {} }, "identity")
    for (const invalid of [wire.slice(0, -3), wire.replace("Zml4dHVyZQ==", "Zml4dHVyZg==")]) {
      await expect(new Blob([invalid]).stream().pipeThrough(verifyWorkspaceCheckStream(Buffer.byteLength(invalid), accept))
        .pipeTo(new WritableStream())).rejects.toThrow()
    }
    await expect(new Blob([wire]).stream().pipeThrough(verifyWorkspaceCheckStream(Buffer.byteLength(wire) + 1, accept))
      .pipeTo(new WritableStream())).rejects.toThrow()
    expect(accept).not.toHaveBeenCalled()
  })
  test.each(["SHA-1", "SHA-256"] as const)("verifies %s identity, bytes, executable mode and deterministic canonical JSON", async algorithm => {
    const input = await graph([{ name: "test.sh", mode: "100755", content: "exit 0\n" }, { name: "data.bin", content: new Uint8Array([0, 255, 10]) }], algorithm)
    const result = await verifyWorkspaceCheckSnapshot(input)
    expect(result.files).toEqual([{ path: "data.bin", mode: "100644", contentBase64: "AP8K" }, { path: "test.sh", mode: "100755", contentBase64: Buffer.from("exit 0\n").toString("base64") }])
    expect(result.snapshotSHA256).toMatch(/^[a-f0-9]{64}$/)
    const reordered = await verifyWorkspaceCheckSnapshot({ ...input, objects: [...input.objects].reverse() })
    expect(reordered.canonicalJSON).toBe(result.canonicalJSON)
    expect(reordered.snapshotSHA256).toBe(result.snapshotSHA256)
  })

  test("rejects substituted object bytes, missing objects and unreachable history/data", async () => {
    const input = await graph([{ name: "test.ts", content: "source" }])
    const blob = input.objects.find(item => item.type === "blob")
    if (!blob) throw new Error("missing fixture blob")
    await expect(verifyWorkspaceCheckSnapshot({ ...input, objects: input.objects.map(item => item === blob ? { ...item, contentBase64: "dGFtcGVy" } : item) })).rejects.toThrow()
    await expect(verifyWorkspaceCheckSnapshot({ ...input, objects: input.objects.filter(item => item !== blob) })).rejects.toThrow()
    const extra = (await graph([{ name: "unreachable", content: "not in selected commit" }])).objects.find(item => item.type === "blob")
    if (!extra) throw new Error("missing unreachable fixture blob")
    await expect(verifyWorkspaceCheckSnapshot({ ...input, objects: [...input.objects, extra] })).rejects.toThrow()
  })

  test.each(["../escape", "/absolute", "bad\\path", ".git", ".stow", "bad\nname"])("rejects unsafe tree entry %s", async name => {
    await expect(verifyWorkspaceCheckSnapshot(await graph([{ name, content: "x" }]))).rejects.toThrow()
  })

  test.each(["160000", "100664"])("rejects unsupported tree mode %s", async mode => {
    await expect(verifyWorkspaceCheckSnapshot(await graph([{ name: "entry", mode, content: "target" }]))).rejects.toThrow()
  })

  test.each(["/target", "../target", "missing", ".git/config", "other-link", "other-link/../target"])("rejects unsupported link target %s", async target => {
    const input = await graph([
      { name: "target", content: "tracked" }, { name: "other-link", mode: "120000", content: "target" },
      { name: "entry", mode: "120000", content: target },
    ])
    await expect(verifyWorkspaceCheckSnapshot(input, { regularFilesOnly: false })).rejects.toThrow()
  })

  test("rejects a link snapshot by default and accepts it only with an explicit opt-in", async () => {
    const input = await graph([{ name: "target", content: "tracked" }, { name: "link", mode: "120000", content: "target" }])
    await expect(verifyWorkspaceCheckSnapshot(input)).rejects.toThrow(WorkspaceCheckSnapshotError)
    expect((await verifyWorkspaceCheckSnapshot(input, { regularFilesOnly: false })).symlinks).toEqual([{ path: "link", target: "target" }])
  })

  test("a Stow-facing source refuses a link snapshot", async () => {
    const snapshot = await verifyWorkspaceCheckSnapshot(
      await graph([{ name: "target", content: "tracked" }, { name: "link", mode: "120000", content: "target" }]),
      { regularFilesOnly: false },
    )
    const source = new StowWorkspaceCheckSource({
      head: async () => "rev-base",
      read: async () => ({ revisionID: "rev-base", parentRevision: null, files: [] }),
      base: async () => ({ revisionID: "rev-base", snapshot }),
    })
    await expect(source.snapshot("rev-base", snapshot.workspaceRepository)).rejects.toThrow(WorkspaceCheckSnapshotError)
  })

  test("rejects duplicate paths and expanded bytes beyond the cap even when blobs deduplicate", async () => {
    await expect(verifyWorkspaceCheckSnapshot(await graph([{ name: "same", content: "x" }, { name: "same", content: "x" }]))).rejects.toThrow()
    const shared = new Uint8Array(limits.objectBytes).fill(42)
    const input = await graph(Array.from({ length: limits.totalBytes / limits.objectBytes + 1 }, (_, index) => ({ name: `file-${index}`, content: shared })))
    expect(input.objects.filter(item => item.type === "blob").length).toBe(1)
    await expect(verifyWorkspaceCheckSnapshot(input)).rejects.toThrow()
  })

  test("rejects non-UTF8 names, overlong paths and object-count overflow", async () => {
    await expect(verifyWorkspaceCheckSnapshot(await graph([{ name: new Uint8Array([255]), content: "x" }]))).rejects.toThrow()
    await expect(verifyWorkspaceCheckSnapshot(await graph([{ name: "x".repeat(limits.pathBytes + 1), content: "x" }]))).rejects.toThrow()
    const input = await graph([{ name: "x", content: "x" }])
    await expect(verifyWorkspaceCheckSnapshot({ ...input, objects: Array.from({ length: limits.objects + 1 }, () => input.objects[0]) })).rejects.toThrow()
  })
})

describe("bounded agent Git reader", () => {
  test("exports a committed relative symlink and verifies the streamed snapshot identity", async () => {
    const f = repository()
    symlinkSync("../hidden.txt", join(f.root, "nested", "link"))
    f.run(["add", "nested/link"])
    f.run(["commit", "-m", "track a relative link"])
    const commit = f.run(["rev-parse", "HEAD"])
    const tree = f.run(["rev-parse", "HEAD^{tree}"])
    const source = await readWorkspaceCheckSnapshot(f.root, f.receipt, commit)
    const snapshot = await verifyWorkspaceCheckSnapshot(source, { regularFilesOnly: false })
    expect(snapshot).toMatchObject({ commit, tree, symlinks: [{ path: "nested/link", target: "../hidden.txt" }] })
    await expect(verifyWorkspaceCheckSnapshot(source, { regularFilesOnly: true })).rejects.toThrow()
    const { body, bytes } = streamWorkspaceCheckSnapshot(snapshot)
    const accepted = spyOn({ record: () => {} }, "record")
    await body.pipeThrough(verifyWorkspaceCheckStream(bytes, accepted)).pipeTo(new WritableStream())
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ commit, tree, snapshotSHA256: snapshot.snapshotSHA256 }))
  })

  test("includes export-ignore/subst bytes and never invokes injected worktree filters or scripts", async () => {
    const f = repository()
    const marker = join(f.root, "FILTER-RAN")
    writeFileSync(join(f.root, "tracked.filter"), "uncommitted changed bytes\n")
    f.run(["config", "filter.malicious.clean", `touch ${marker}`])
    let injected = false
    const probe = spyOn(Bun, "spawn")
    const writer = setInterval(() => {
      if (!injected && probe.mock.calls.some(([argv]) => argv.includes("cat-file"))) {
        injected = true
        appendFileSync(join(f.root, ".git", "config"), `\n[filter "later"]\n clean = touch ${marker}\n`)
      }
    }, 1)
    try {
      const result = await verifyWorkspaceCheckSnapshot(await readWorkspaceCheckSnapshot(f.root, f.receipt, f.commit))
      const contents = new Map(result.files.map(file => [file.path, Buffer.from(file.contentBase64, "base64").toString()]))
      expect(injected).toBe(true)
      expect(contents.get("hidden.txt")).toBe("must remain included\n")
      expect(contents.get("subst.txt")).toBe("$Format:%H$\n")
      expect(contents.get("tracked.filter")).toBe("committed bytes\n")
      expect(contents.has("FILTER-RAN")).toBe(false)
      expect(existsSync(marker)).toBe(false)
      expect(result.worktreeChanges).toBe("unverified")
    } finally { clearInterval(writer); probe.mockRestore() }
  })

  test("rejects HEAD moved during capture and serves read-only head without publishing metadata", async () => {
    const f = repository()
    const head = await readWorkspaceCheckHead(f.root, f.receipt)
    expect(head.commit).toBe(f.commit)
    expect(existsSync(join(f.root, "workspace-repository.json"))).toBe(false)
    const second = f.run(["commit-tree", "HEAD^{tree}", "-p", f.commit, "-m", "next"])
    const probe = spyOn(Bun, "spawn")
    let moved = false
    const writer = setInterval(() => {
      if (!moved && probe.mock.calls.some(([argv]) => argv.includes("cat-file"))) {
        moved = true
        writeFileSync(join(f.root, ".git", "refs", "heads", "aboiteau", "check"), `${second}\n`)
      }
    }, 1)
    try { await expect(readWorkspaceCheckSnapshot(f.root, f.receipt, f.commit)).rejects.toThrow() }
    finally { clearInterval(writer); probe.mockRestore() }
  })

  test("trusted parent verifies the real helper subprocess graph independently", async () => {
    const f = repository()
    const result = await invokeWorkspaceCheckSnapshot({ mode: "snapshot", workspace: f.root, workspaceRepository: f.receipt, commit: f.commit }, args => args)
    expect(result.commit).toBe(f.commit)
    expect("snapshotSHA256" in result).toBe(true)
    if (!("files" in result)) throw new Error("missing verified files")
    expect(result.files.some(file => file.path === ".git" || file.path.startsWith(".git/"))).toBe(false)
    expect(result.files.some(file => file.path === "nested/binary.bin" && file.contentBase64 === "AP8KACo=")).toBe(true)
  })

  test("head verifies an exact ancestor through the helper and refuses an unrelated commit or tag", async () => {
    const f = repository()
    f.run(["commit", "--allow-empty", "-m", "next"])
    const head = f.run(["rev-parse", "HEAD"])
    const unrelated = f.run(["commit-tree", "HEAD^{tree}", "-m", "unrelated"])
    f.run(["tag", "-a", "fixture", f.commit, "-m", "tag"])
    const tagged = f.run(["rev-parse", "refs/tags/fixture"])
    const input = { mode: "head" as const, workspace: f.root, workspaceRepository: f.receipt }
    const result = await invokeWorkspaceCheckSnapshot({ ...input, ancestor: f.commit }, args => args)
    expect(result.commit).toBe(head)
    await expect(invokeWorkspaceCheckSnapshot({ ...input, ancestor: unrelated }, args => args)).rejects.toThrow()
    await expect(readWorkspaceCheckHead(f.root, f.receipt, tagged)).rejects.toThrow()
    await expect(readWorkspaceCheckHead(f.root, f.receipt, "HEAD")).rejects.toThrow()
  })

  test("allows an ancestry precondition only on head requests", () => {
    const f = repository()
    const bound = { workspaceRepository: f.receipt }
    expect(workspaceCheckSnapshotInput("head", { ...bound, ancestor: f.commit }, f.root, f.receipt)).toMatchObject({ ancestor: f.commit })
    expect(() => workspaceCheckSnapshotInput("head", { ...bound, ancestor: null }, f.root, f.receipt)).toThrow()
    expect(() => workspaceCheckSnapshotInput("snapshot", { ...bound, commit: f.commit, ancestor: f.commit }, f.root, f.receipt)).toThrow()
  })

  test("exports only the bound base graph from a live diverged checkout without changing checkout state", async () => {
    const f = repository()
    const base = f.commit
    writeFileSync(join(f.root, "current-only.txt"), "committed after the selected base\n")
    f.run(["add", "current-only.txt"])
    f.run(["commit", "-m", "advance the working branch"])
    const currentHead = f.run(["rev-parse", "HEAD"])
    writeFileSync(join(f.root, "hidden.txt"), "dirty worktree bytes remain untouched\n")
    writeFileSync(join(f.root, "staged-only.txt"), "staged bytes remain untouched\n")
    f.run(["add", "staged-only.txt"])
    const indexTree = f.run(["write-tree"])
    const worktreeBytes = readFileSync(join(f.root, "hidden.txt"))

    const baseHead = await invokeWorkspaceCheckSnapshot({ mode: "base-head", workspace: f.root, workspaceRepository: f.receipt }, args => args)
    expect(baseHead).toMatchObject({ commit: base, mode: "committed_only", worktreeChanges: "unverified" })
    const nativeHead = await readWorkspaceCheckBaseHead(f.root, f.receipt)
    expect(nativeHead.commit).toBe(base)
    const raw = await invokeWorkspaceCheckSnapshot({ mode: "base-snapshot", workspace: f.root, workspaceRepository: f.receipt }, args => args)
    if (!("files" in raw)) throw new Error("missing verified base files")
    expect(raw.commit).toBe(base)
    expect(raw.files.map(file => file.path)).toContain("hidden.txt")
    expect(raw.files.map(file => file.path)).not.toContain("current-only.txt")
    expect(raw.files.map(file => file.path)).not.toContain("staged-only.txt")
    expect(raw.snapshotSHA256).toMatch(/^[a-f0-9]{64}$/)
    const nativeSnapshot = await readWorkspaceCheckBaseSnapshot(f.root, f.receipt)
    expect(await verifyWorkspaceCheckSnapshot(nativeSnapshot, { regularFilesOnly: false })).toMatchObject({ commit: base, tree: raw.tree })

    expect(f.run(["rev-parse", "HEAD"])).toBe(currentHead)
    expect(f.run(["write-tree"])).toBe(indexTree)
    expect(readFileSync(join(f.root, "hidden.txt"))).toEqual(worktreeBytes)
  })

  test("base modes accept no caller-selected commit or ancestry and refuse a missing bound base object", async () => {
    const f = repository()
    const body = { workspaceRepository: f.receipt }
    expect(workspaceCheckSnapshotInput("base-head", body, f.root, f.receipt)).toMatchObject({ mode: "base-head", workspaceRepository: f.receipt })
    expect(workspaceCheckSnapshotInput("base-snapshot", body, f.root, f.receipt)).toMatchObject({ mode: "base-snapshot", workspaceRepository: f.receipt })
    for (const mode of ["base-head", "base-snapshot"] as const) {
      expect(() => workspaceCheckSnapshotInput(mode, { ...body, commit: f.commit }, f.root, f.receipt)).toThrow()
      expect(() => workspaceCheckSnapshotInput(mode, { ...body, ancestor: f.commit }, f.root, f.receipt)).toThrow()
    }

    const head = f.run(["rev-parse", "HEAD"])
    const objectPath = join(f.root, ".git", "objects", f.commit.slice(0, 2), f.commit.slice(2))
    expect(existsSync(objectPath)).toBe(true)
    rmSync(objectPath)
    await expect(readWorkspaceCheckBaseHead(f.root, f.receipt)).rejects.toThrow()
    await expect(readWorkspaceCheckBaseSnapshot(f.root, f.receipt)).rejects.toThrow()
    expect(f.run(["rev-parse", "HEAD"])).toBe(head)
  })
})

test("Stow rejects cycles before rereading and checks revision identity before files", async () => {
  const snapshot = await graph([{ name: "base", content: "tracked" }])
  const { workspaceRepository } = await verifyWorkspaceCheckSnapshot(snapshot)
  const calls: string[] = []
  const source = new StowWorkspaceCheckSource({
    head: async () => "a",
    base: async () => ({ revisionID: "base", snapshot }),
    read: async id => {
      calls.push(id)
      if (id === "bad") return { revisionID: "other", parentRevision: null, get files(): never { throw Error("unexpected files") } }
      return { revisionID: id, parentRevision: id === "a" ? "b" : "a", files: [] }
    },
  })
  await expect(source.head(workspaceRepository)).rejects.toThrow("Workspace check history does not reach its imported Git base within the limit")
  await expect(source.snapshot("bad", workspaceRepository)).rejects.toThrow("Stow returned a different revision")
  expect(calls).toEqual(["a", "b", "bad"])
})
