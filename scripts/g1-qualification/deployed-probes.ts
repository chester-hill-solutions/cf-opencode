import type { R2Probe } from "./seams"

export type CfCommand = (args: string[]) => Promise<string>

async function defaultCfCommand(args: string[]): Promise<string> {
  const child = Bun.spawn(["cf", ...args], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(stderr.trim().slice(0, 120) || "cf_command_failed")
  return stdout
}

/** Extract object keys from the cf r2 list JSON shapes. */
export function extractR2Keys(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(item => {
      if (typeof item === "string") return [item]
      if (typeof item !== "object" || item === null) return []
      const key = (item as { key?: unknown; name?: unknown }).key ?? (item as { name?: unknown }).name
      return typeof key === "string" ? [key] : []
    })
  }
  if (typeof value !== "object" || value === null) return []
  const record = value as { result?: unknown; results?: unknown; items?: unknown; objects?: unknown }
  for (const candidate of [record.result, record.results, record.items, record.objects]) {
    if (candidate !== undefined) return extractR2Keys(candidate)
  }
  return []
}

/** Read-only deployed R2 probe over the pinned cf CLI; never mutates objects. */
export class CfCliR2Probe implements R2Probe {
  constructor(private readonly bucket: string, private readonly cf: CfCommand = defaultCfCommand) {}

  async list(prefix: string): Promise<string[]> {
    const output = await this.cf(["r2", "objects", "list", "--bucket-name", this.bucket, "--prefix", prefix])
    const parsed = output.trim().length === 0 ? [] : JSON.parse(output) as unknown
    return extractR2Keys(parsed)
  }

  async getText(key: string): Promise<string | null> {
    try {
      return await this.cf(["r2", "objects", "get", key, "--bucket-name", this.bucket, "--text"])
    } catch {
      return null
    }
  }
}
