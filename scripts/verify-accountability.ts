import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { verifyAccountabilityBundle, type VerificationResult } from "../src/accountability/verify"
import { ACCOUNTABILITY_MAX_BUNDLE_BYTES } from "../src/accountability/schema"

const READ_LIMIT = ACCOUNTABILITY_MAX_BUNDLE_BYTES + 65_536
const USAGE = "Use: verify-accountability <bundle.json> [--sha256 <pinned-sha256>]"

function inputError(message: string): VerificationResult {
  return { ok: false, errors: [{ code: "invalid_input", message }] }
}

async function readBundle(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = await file.stat()
    if (!metadata.isFile() || metadata.size <= 0 || metadata.size > READ_LIMIT) throw new Error("invalid file")
    const bytes = Buffer.alloc(metadata.size)
    const { bytesRead } = await file.read(bytes, 0, metadata.size, 0)
    if (bytesRead !== metadata.size) throw new Error("changed file")
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } finally {
    await file.close()
  }
}

function parseArguments(args: string[]): { path: string; pinnedDigest?: string } {
  if (args.length === 1 && args[0]) return { path: args[0] }
  if (args.length !== 3 || !args[0] || args[1] !== "--sha256" || !args[2]) throw new Error(USAGE)
  return { path: args[0], pinnedDigest: args[2] }
}

async function main(): Promise<number> {
  let result: VerificationResult
  try {
    const args = parseArguments(process.argv.slice(2))
    const text = await readBundle(args.path)
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      result = inputError("Bundle file is not valid JSON")
      process.stdout.write(JSON.stringify(result) + "\n")
      return 1
    }
    result = await verifyAccountabilityBundle(value, args.pinnedDigest ? { pinnedDigest: args.pinnedDigest } : {})
  } catch {
    result = inputError("Bundle file is unreadable or arguments are invalid. " + USAGE)
  }
  process.stdout.write(JSON.stringify(result) + "\n")
  return result.ok ? 0 : 1
}

if (import.meta.main) {
  process.exitCode = await main()
}
