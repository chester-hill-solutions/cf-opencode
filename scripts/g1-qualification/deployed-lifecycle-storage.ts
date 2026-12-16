import { extractR2Keys } from "./deployed-probes"

export type CfStorageCommand = (args: string[]) => Promise<string>

export function r2ObjectsListArgs(bucket: string, prefix: string): string[] {
  return ["r2", "objects", "list", "--bucket-name", bucket, "--prefix", prefix]
}

export function r2ObjectDeleteArgs(bucket: string, key: string): string[] {
  return ["r2", "objects", "delete", key, "--bucket-name", bucket, "--force"]
}

async function defaultCfStorageCommand(args: string[]): Promise<string> {
  const child = Bun.spawn(["cf", ...args], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(stderr.trim().slice(0, 120) || "cf_storage_command_failed")
  return stdout
}

/** Narrow run-scoped R2 mutation adapter for lifecycle qualification faults. */
export class CfCliR2Mutation {
  private readonly bucket: string
  private readonly cf: CfStorageCommand

  constructor(bucket: string, cf: CfStorageCommand = defaultCfStorageCommand) {
    this.bucket = bucket
    this.cf = cf
  }

  async list(prefix: string): Promise<string[]> {
    const output = await this.cf(r2ObjectsListArgs(this.bucket, prefix))
    const trimmed = output.trim()
    if (trimmed.length === 0) return []
    const parsed = JSON.parse(trimmed) as unknown
    return extractR2Keys(parsed)
  }

  async remove(keys: readonly string[]): Promise<number> {
    let removed = 0
    for (const key of keys) {
      await this.cf(r2ObjectDeleteArgs(this.bucket, key))
      removed += 1
    }
    return removed
  }
}
