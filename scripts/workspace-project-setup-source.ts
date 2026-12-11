import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, type PathLike } from "node:fs"
import { lstat, open, type FileHandle } from "node:fs/promises"
import { join, resolve } from "node:path"
import { workspaceCheckObjectOID, workspaceCheckTreeEntries } from "../src/workspace-check-snapshot"
import { WORKSPACE_PROJECT_SETUP_LIMITS, type WorkspaceProjectSetupProfile } from "../src/workspace-project-setup"

const gitEnvironment = {
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0",
  GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null",
}
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const chunkBytes = 256 * 1024

function readGit(root: string, args: string[], limit: number, message: string): Buffer {
  const result = spawnSync("git", ["--no-pager", "--no-optional-locks", "-C", resolve(root),
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "-c", "credential.helper=",
    ...args], { env: gitEnvironment, timeout: 5_000, maxBuffer: limit, stdio: ["ignore", "pipe", "ignore"] })
  if (result.error || result.status !== 0 || result.stdout.byteLength > limit) throw new Error(message)
  return result.stdout
}

async function readGitObject(root: string, type: "commit" | "tree" | "blob", oid: string, limit: number): Promise<Buffer> {
  const contents = readGit(root, ["cat-file", type, oid], limit, `The pinned Git ${type} is unavailable or exceeds the setup limit.`)
  const algorithm = oid.length === 40 ? "SHA-1" : "SHA-256"
  if (await workspaceCheckObjectOID(type, contents, algorithm) !== oid) throw new Error(`The pinned Git ${type} did not match its object ID.`)
  return contents
}

function requireProjectOrigin(root: string, expected: string) {
  const message = "The local Git origin must match the profile's GitHub HTTPS repository."
  const origin = decoder.decode(readGit(root, ["config", "--local", "--get-all", "remote.origin.url"], 1024, message)).trim()
  const canonical = (url: string) => url.toLowerCase().replace(/\.git$/, "")
  if (!/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(origin) || canonical(origin) !== canonical(expected)) throw new Error(message)
}

async function readSetupFile(root: string, entries: ReturnType<typeof workspaceCheckTreeEntries>, path: string, limit: number) {
  const matches = entries.filter(file => file.name === path)
  const entry = matches[0]
  if (matches.length !== 1 || !entry || entry.mode !== "100644") throw new Error(`The pinned Git tree must have one regular ${path} file.`)
  return decoder.decode(await readGitObject(root, "blob", entry.oid, limit))
}

/** Read the local origin label and exact Git objects without a network lookup. */
export async function readProjectSetupGitInputs(root: string, identity: WorkspaceProjectSetupProfile["source"]) {
  requireProjectOrigin(root, identity.repository)
  const commit = await readGitObject(root, "commit", identity.commit, 128 * 1024)
  const firstLine = commit.subarray(0, commit.indexOf(10)).toString("ascii")
  if (firstLine !== `tree ${identity.tree}`) throw new Error("The pinned Git commit has a different tree.")
  const tree = await readGitObject(root, "tree", identity.tree, 512 * 1024)
  const files = workspaceCheckTreeEntries(tree, identity.tree.length)
  const [manifest, lockfile] = await Promise.all([
    readSetupFile(root, files, "package.json", 64 * 1024), readSetupFile(root, files, "bun.lock", 256 * 1024),
  ])
  return { manifest, lockfile }
}

export async function readProjectSetupProfileFile(path: PathLike): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > 8192) throw new Error("Use a regular setup profile file of at most 8 KiB.")
    const bytes = []
    for await (const chunk of readFileChunks(file, stat.size)) bytes.push(chunk)
    return JSON.parse(decoder.decode(Buffer.concat(bytes)))
  } finally { await file.close() }
}

async function* readFileChunks(file: FileHandle, limit: number) {
  let offset = 0
  while (offset < limit) {
    const bytes = Buffer.allocUnsafe(Math.min(chunkBytes, limit - offset))
    const { bytesRead } = await file.read(bytes, 0, bytes.byteLength, offset)
    if (!bytesRead) throw new Error("The setup input was shortened during reading.")
    offset += bytesRead
    yield bytes.subarray(0, bytesRead)
  }
}

async function fileSHA256(file: FileHandle, size: number): Promise<string> {
  const hash = createHash("sha256")
  for await (const bytes of readFileChunks(file, size)) hash.update(bytes)
  return hash.digest("hex")
}

async function requireWorkingSetupFile(path: string, digest: string, limit: number): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size > limit || await fileSHA256(file, before.size) !== digest) throw new Error("A working setup input did not match the pinned source.")
    const after = await file.stat()
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("A working setup input changed while reading it.")
  } finally { await file.close() }
}

async function requireNoInstalledProjectDependencies(root: string): Promise<void> {
  try { await lstat(join(root, "node_modules")) }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return
    throw error
  }
  throw new Error("The qualification source already has a node_modules path.")
}

/** Separate worktree readback for the native pilot, without Git status, filters or hooks. */
export async function verifyProjectSetupWorktree(root: string, identity: WorkspaceProjectSetupProfile["source"]): Promise<void> {
  const message = "The qualification source HEAD did not match the pinned commit."
  const head = decoder.decode(readGit(root, ["rev-parse", "--verify", "HEAD"], 128, message)).trim()
  if (head !== identity.commit) throw new Error(message)
  await Promise.all([
    requireWorkingSetupFile(join(root, "package.json"), identity.manifestSHA256, WORKSPACE_PROJECT_SETUP_LIMITS.manifestBytes),
    requireWorkingSetupFile(join(root, "bun.lock"), identity.lockfileSHA256, WORKSPACE_PROJECT_SETUP_LIMITS.lockfileBytes),
    requireNoInstalledProjectDependencies(root),
  ])
}

/** Keep the verified file descriptor open through streaming so path replacement cannot change the input. */
export async function withProjectSetupCache<T>(path: string, pin: WorkspaceProjectSetupProfile["cache"], run: (cache: FileHandle) => Promise<T>): Promise<T> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== pin.bytes) throw new Error("The sealed Bun cache must be a regular file matching the pinned byte count.")
    if (await fileSHA256(file, stat.size) !== pin.sha256) throw new Error("The sealed Bun cache did not match its pinned SHA-256.")
    return await run(file)
  } finally { await file.close() }
}

export function projectSetupFrame(header: { profile: WorkspaceProjectSetupProfile; manifest: string; lockfile: string }, cache: FileHandle): ReadableStream<Uint8Array> {
  const prefix = new TextEncoder().encode(JSON.stringify(header) + "\n")
  if (prefix.byteLength > 1024 * 1024) throw new Error("The encoded setup inputs exceed the frame limit.")
  const chunks = readFileChunks(cache, header.profile.cache.bytes)
  return new ReadableStream({
    start(controller) { controller.enqueue(prefix) },
    async pull(controller) {
      const part = await chunks.next()
      if (part.done) controller.close()
      else controller.enqueue(part.value)
    },
    async cancel() { await chunks.return(undefined) },
  })
}
