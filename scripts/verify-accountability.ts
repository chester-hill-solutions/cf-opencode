import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { verifyAccountabilityBundle, type VerificationResult, type VerifyOptions } from "../src/accountability/verify"
import { ACCOUNTABILITY_MAX_BUNDLE_BYTES } from "../src/accountability/schema"

const READ_LIMIT = ACCOUNTABILITY_MAX_BUNDLE_BYTES + 65_536
const USAGE = "Use: verify-accountability <bundle.json> [--sha256 <pinned-sha256>] [--tenant <id>] [--agent <id>] [--conversation-key <key>] [--accounting-conversation-id <id>]"
const SCOPE_FLAGS: Record<string, keyof NonNullable<VerifyOptions["expected"]>> = {
  "--tenant": "tenantID",
  "--agent": "agentID",
  "--conversation-key": "conversationKey",
  "--accounting-conversation-id": "accountingConversationID",
}

interface CliOptions {
  path: string
  pinnedDigest?: string
  expected?: NonNullable<VerifyOptions["expected"]>
}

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

interface ParsedFlags {
  pinnedDigest?: string
  expected: NonNullable<VerifyOptions["expected"]>
}

function applyFlag(flag: string, value: string, state: ParsedFlags): void {
  if (flag === "--sha256") {
    if (state.pinnedDigest !== undefined) throw new Error(USAGE)
    state.pinnedDigest = value
    return
  }
  const key = SCOPE_FLAGS[flag]
  if (!key || state.expected[key] !== undefined) throw new Error(USAGE)
  state.expected[key] = value
}

function parseArguments(args: string[]): CliOptions {
  let path: string | undefined
  let index = 0
  const state: ParsedFlags = { expected: {} }
  while (index < args.length) {
    const flag = args[index]
    if (!flag) throw new Error(USAGE)
    if (!flag.startsWith("--")) {
      if (path !== undefined) throw new Error(USAGE)
      path = flag
      index++
      continue
    }
    const value = args[index + 1]
    if (!value || value.startsWith("--")) throw new Error(USAGE)
    applyFlag(flag, value, state)
    index += 2
  }
  if (!path) throw new Error(USAGE)
  return {
    path,
    ...(state.pinnedDigest ? { pinnedDigest: state.pinnedDigest } : {}),
    ...(Object.keys(state.expected).length ? { expected: state.expected } : {}),
  }
}

async function main(): Promise<number> {
  let result: VerificationResult
  try {
    const options = parseArguments(process.argv.slice(2))
    const text = await readBundle(options.path)
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      result = inputError("Bundle file is not valid JSON")
      process.stdout.write(JSON.stringify(result) + "\n")
      return 1
    }
    result = await verifyAccountabilityBundle(value, {
      ...(options.pinnedDigest ? { pinnedDigest: options.pinnedDigest } : {}),
      ...(options.expected ? { expected: options.expected } : {}),
    })
  } catch {
    result = inputError("Bundle file is unreadable or arguments are invalid. " + USAGE)
  }
  process.stdout.write(JSON.stringify(result) + "\n")
  return result.ok ? 0 : 1
}

if (import.meta.main) {
  process.exitCode = await main()
}
