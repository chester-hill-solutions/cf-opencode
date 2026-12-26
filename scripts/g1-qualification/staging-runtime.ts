import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { StagingDeployError } from "./staging-config"

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

export interface CommandOptions {
  cwd?: string
}

export interface StagingCommandRunner {
  run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>
}

export interface StagingFileSystem {
  exists(path: string): Promise<boolean>
  read(path: string): Promise<string>
  write(path: string, content: string, options?: { mode?: number }): Promise<void>
  link(target: string, path: string): Promise<void>
  remove(path: string): Promise<void>
  removeDir(path: string): Promise<void>
}

export interface StagingHttpResult {
  status: number
  body: string
}

export interface StagingHttpClient {
  get(url: string, headers?: Record<string, string>): Promise<StagingHttpResult>
}

export class CfCliRunner implements StagingCommandRunner {
  async run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
    const child = Bun.spawn([command, ...args], {
      cwd: options.cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code: code ?? 1, stdout, stderr }
  }
}

export class BunStagingFileSystem implements StagingFileSystem {
  async exists(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isFile()
    } catch {
      return false
    }
  }

  async read(path: string): Promise<string> {
    return readFile(path, "utf8")
  }

  async write(path: string, content: string, options: { mode?: number } = {}): Promise<void> {
    const mode = options.mode ?? 0o600
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, content, { mode })
    await chmod(path, mode)
  }

  async link(target: string, path: string): Promise<void> {
    await symlink(target, path)
  }

  async remove(path: string): Promise<void> {
    await rm(path, { force: true })
  }

  async removeDir(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true })
  }
}

export class FetchStagingHttpClient implements StagingHttpClient {
  async get(url: string, headers: Record<string, string> = {}): Promise<StagingHttpResult> {
    const response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    return { status: response.status, body: await response.text() }
  }
}

export async function runCf(
  runner: StagingCommandRunner,
  args: string[],
  errorCode: string,
  cwd?: string,
): Promise<CommandResult> {
  const result = await runner.run("cf", args, cwd ? { cwd } : undefined)
  if (result.code !== 0) throw new StagingDeployError(errorCode)
  return result
}

export function parseJsonOutput(result: CommandResult): unknown {
  const raw = result.stdout.trim()
  if (raw.length === 0) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function extractItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value !== "object" || value === null) return []
  const record = value as Record<string, unknown>
  for (const key of ["result", "results", "items", "buckets", "databases", "workers", "applications"]) {
    if (!Object.hasOwn(record, key)) continue
    const nested = record[key]
    if (Array.isArray(nested)) return nested
    if (typeof nested === "object" && nested !== null) {
      const inner = extractItems(nested)
      if (inner.length > 0) return inner
    }
  }
  return []
}

export function extractD1Rows(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    if (value.every(item => typeof item === "object" && item !== null && "success" in item)) {
      return value.flatMap(item => extractD1Rows((item as { results?: unknown }).results))
    }
    return value
  }
  if (typeof value !== "object" || value === null) return []
  const record = value as { results?: unknown; result?: unknown }
  if (Array.isArray(record.results)) return record.results
  if (record.result !== undefined) return extractD1Rows(record.result)
  return []
}

function stringField(record: Record<string, unknown>, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = record[field]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

export function extractContainerApps(value: unknown, containerName: string): Array<{ id: string; name: string }> {
  return extractItems(value).flatMap(item => {
    if (typeof item !== "object" || item === null) return []
    const record = item as Record<string, unknown>
    const id = stringField(record, ["id", "application_id", "applicationId"])
    const name = stringField(record, ["name"])
    return id && name === containerName ? [{ id, name }] : []
  })
}

export function extractNames(value: unknown, fields: readonly string[] = ["name", "id"]): string[] {
  return extractItems(value).flatMap(item => {
    if (typeof item === "string") return [item]
    if (typeof item !== "object" || item === null) return []
    const found = stringField(item as Record<string, unknown>, fields)
    return found ? [found] : []
  })
}

export function extractD1Entries(value: unknown): Array<{ id: string; name: string }> {
  return extractItems(value).flatMap(item => {
    if (typeof item !== "object" || item === null) return []
    const record = item as Record<string, unknown>
    const id = stringField(record, ["uuid", "id", "database_id", "databaseId"])
    const name = stringField(record, ["name"])
    return id && name ? [{ id, name }] : []
  })
}

export function findDatabaseID(value: unknown, databaseName: string): string | undefined {
  return extractD1Entries(value).find(entry => entry.name === databaseName)?.id
}

export function findCreatedDatabaseID(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findCreatedDatabaseID(item)
      if (found) return found
    }
    return undefined
  }
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const direct = stringField(record, ["uuid", "database_id", "databaseId", "id"])
  if (direct) return direct
  for (const key of ["result", "database"]) {
    if (Object.hasOwn(record, key)) {
      const found = findCreatedDatabaseID(record[key])
      if (found) return found
    }
  }
  return undefined
}
