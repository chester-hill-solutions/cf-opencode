import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { importPKCS8 } from "jose"
import { sha256Hex } from "../src/control-auth"
import { sealTrace, traceLimit, verifyTrace } from "../src/trace-bundle"
import { tracePolicy, traceRecording, type TraceAuthority } from "../src/trace-policy"
import { restoreTrace } from "../src/trace-restore"

async function read(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = await file.stat()
    if (!metadata.isFile() || metadata.size > limit) throw new Error("Invalid file")
    const bytes = Buffer.alloc(limit + 1)
    const { bytesRead } = await file.read(bytes)
    if (bytesRead !== metadata.size) throw new Error("File changed")
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead))
  } finally { await file.close() }
}

async function stdinKey(algorithm: "ES256" | "RSA-OAEP-256") {
  if (process.stdin.isTTY) throw new Error("Private key required on stdin")
  let pem = ""
  for await (const chunk of process.stdin) {
    if (chunk.length + pem.length > 8192) throw new Error("Invalid key")
    pem += chunk.toString("ascii")
  }
  return importPKCS8(pem, algorithm)
}

async function trustedFile(path: string, pin: string) {
  // Obtain this public fingerprint over an independent authenticated channel.
  // Never accept a policy or a trust anchor embedded in the bundle itself.
  const policy = async () => {
    const raw = await read(path, 12_288)
    if (await sha256Hex(raw) !== pin) throw new Error("Policy changed")
    return tracePolicy.parse(JSON.parse(raw))
  }
  return { initial: await policy(), policy }
}

async function exportBundle(args: string[]) {
  const [, pin, policyPath, recordingPath, textPath] = args
  if (!pin || !policyPath || !recordingPath || args.length > 5) throw new Error("Invalid arguments")
  const [{ initial: current, policy }, recording] = await Promise.all([trustedFile(policyPath, pin), read(recordingPath, traceLimit)])
  if ((current.payload === "redacted-text") !== Boolean(textPath)) throw new Error("Invalid payload mode")
  const source = traceRecording.parse(JSON.parse(recording))
  const signingKey = await stdinKey("ES256")
  return sealTrace({ ...source, policy, signingKey, ...(textPath ? { redactedText: () => read(textPath, 65_536) } : {}) })
}

async function inspect(args: string[]) {
  const [operation, pin, policyPath, bundlePath] = args
  if (args.length !== 4 || !pin || !policyPath || !bundlePath) throw new Error("Invalid arguments")
  const [{ initial: current, policy }, source] = await Promise.all([trustedFile(policyPath, pin), read(bundlePath, traceLimit + 1)])
  const authority: TraceAuthority = { scope: current.scope, policy }
  const bundle = source.replace(/\n$/, "")
  if (operation === "verify") return verifyTrace(bundle, authority)
  if (operation !== "inspect" && operation !== "reveal") throw new Error("Invalid arguments")
  const { receipt, events, text } = await restoreTrace(bundle, authority, await stdinKey("RSA-OAEP-256"))
  return operation === "inspect" ? { receipt, events } : { receipt, events, text }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    const output = args[0] === "export" ? await exportBundle(args) : JSON.stringify(await inspect(args))
    process.stdout.write(output + "\n")
  } catch {
    process.stderr.write("Trace unavailable. Check operation, independent policy fingerprint, trusted files and required key.\n")
    process.exitCode = 1
  }
}
