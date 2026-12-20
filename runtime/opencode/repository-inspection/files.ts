import { constants } from "node:fs"
import { open, opendir, readlink, realpath, stat, type FileHandle } from "node:fs/promises"
import { join } from "node:path"
import { repositoryInspectionPath, type RepositoryInspectionOperation } from "../../../src/repository-inspection.ts"

const maxFileBytes = 128 * 1024
const maxEntries = 256
const maxResults = 80

export type Inspection = { operation: RepositoryInspectionOperation; path?: string; query?: string; offset?: number }

// Reading the native tool signal before asking opts into cooperative stop.
// A late permission reply can still resolve after the execution was interrupted.
export async function runApprovedTool<T>(signal: AbortSignal, ask: () => Promise<void>, execute: () => T): Promise<T> {
  signal.throwIfAborted()
  await ask()
  signal.throwIfAborted()
  return execute()
}

async function openMember(root: string, relative: string): Promise<FileHandle> {
  const path = join(root, relative)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    await assertOpenedMember(file, path)
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

async function assertOpenedMember(file: FileHandle, path: string): Promise<void> {
  // The Linux runtime checks the opened descriptor, including symlinks in parent components.
  if (process.platform === "linux") {
    if (await readlink(`/proc/self/fd/${file.fd}`) !== path) throw new Error("Inspection cannot follow links outside its selected path.")
    return
  }
  const [resolved, named, opened] = await Promise.all([realpath(path), stat(path), file.stat()])
  if (resolved !== path || named.dev !== opened.dev || named.ino !== opened.ino) throw new Error("Inspection path changed.")
}

async function textFile(root: string, path: string): Promise<string> {
  const fd = await openMember(root, path)
  try {
    if (!(await fd.stat()).isFile()) throw new Error("Inspection requires a regular file.")
    const data = Buffer.alloc(maxFileBytes)
    const { bytesRead } = await fd.read(data, 0, data.length, 0)
    const body = data.subarray(0, bytesRead)
    if (body.includes(0)) throw new Error("Inspection supports text files.")
    return body.toString("utf8")
  } finally { await fd.close() }
}

async function directoryEntries(root: string, path: string, signal: AbortSignal, limit = maxEntries) {
  const fd = await openMember(root, path)
  try {
    if (!(await fd.stat()).isDirectory()) throw new Error("Inspection requires a directory.")
    const dir = await opendir(process.platform === "linux" ? `/proc/self/fd/${fd.fd}` : join(root, path))
    const entries: { path: string; directory: boolean }[] = []
    let seen = 0
    for await (const entry of dir) {
      signal.throwIfAborted()
      if (++seen > limit) break
      const child = repositoryInspectionPath(path === "." ? entry.name : `${path}/${entry.name}`)
      if (child && (entry.isDirectory() || entry.isFile())) entries.push({ path: child, directory: entry.isDirectory() })
    }
    return { entries, seen }
  } finally { await fd.close() }
}

function numberedLine(path: string, line: string, number: number) { return `${path}:${number}: ${line.slice(0, 500)}` }

function lineMatches(path: string, text: string, query: string, limit: number): string[] {
  const lines = text.split("\n")
  const matches: string[] = []
  for (const [index, line] of lines.entries()) {
    if (line.includes(query)) matches.push(numberedLine(path, line, index + 1))
    if (matches.length >= limit) break
  }
  return matches
}

type Search = { pending: { path: string; directory: boolean }[]; output: string[]; remaining: number; query: string }

async function scanNext(root: string, signal: AbortSignal, search: Search): Promise<void> {
  signal.throwIfAborted()
  const entry = search.pending.shift()
  if (!entry || search.output.length >= maxResults) return
  if (entry.directory) {
    if (search.remaining > 0) {
      const result = await directoryEntries(root, entry.path, signal, search.remaining).catch(() => undefined)
      if (result) {
        search.remaining -= result.seen
        search.pending.push(...result.entries)
      }
    }
  } else {
    const text = await textFile(root, entry.path).catch(() => "")
    search.output.push(...lineMatches(entry.path, text, search.query, maxResults - search.output.length))
  }
  return scanNext(root, signal, search)
}

async function searchFiles(root: string, start: string, query: string, signal: AbortSignal): Promise<string[]> {
  const search: Search = { pending: [{ path: start, directory: true }], output: [], remaining: maxEntries, query }
  await scanNext(root, signal, search)
  if (search.remaining <= 0 || search.output.length >= maxResults) search.output.push("Inspection limit reached. Narrow the search path.")
  return search.output
}

export async function inspectRepository(rootPath: string, input: Inspection, signal: AbortSignal): Promise<string> {
  const path = repositoryInspectionPath(input.path ?? ".")
  if (!path) throw new Error("Choose a relative path inside the checkout.")
  const root = await realpath(rootPath)
  signal.throwIfAborted()
  if (input.operation === "list") {
    const { entries } = await directoryEntries(root, path, signal, maxResults)
    return entries.map(entry => `${entry.path}${entry.directory ? "/" : ""}`).join("\n")
  }
  if (input.operation === "read") {
    const first = Math.max(0, (input.offset ?? 1) - 1)
    const lines = (await textFile(root, path)).split("\n")
    return lines.slice(first, first + maxResults).map((line, index) => numberedLine(path, line, first + index + 1)).join("\n")
  }
  if (!input.query || input.query.length > 250) throw new Error("Provide a nonempty literal search up to 250 characters.")
  const results = await searchFiles(root, path, input.query, signal)
  return results.join("\n") || "No matches found within the inspection limit."
}
