#!/usr/bin/env node
// Offline reference verifier CLI for the synthetic #461 key-envelope fixture slice.
// Reads archive, envelope, lineage, trust anchors and the separate B-side recovery key file.
// Never accepts raw key material in argv or environment; prints only a safe summary.
import { readFileSync } from "node:fs"
import { openRecoveryKeyCustody } from "./key-envelope-recovery.mjs"
import { KEY_ENVELOPE_SYNTHETIC_LABEL, bytesDigest, decryptArchiveEnvelope } from "./key-envelope.mjs"
import { serializeSafeSummary } from "./key-envelope-scan.mjs"

const REQUIRED = [
  "archive", "envelope", "lineage", "trust-anchors", "recovery-key",
  "tenant", "workspace", "ledger-scope", "namespace",
]
const FLAGS = new Set([...REQUIRED, "now", "help"])

function fail(message) {
  throw new Error(message)
}

function parseArguments(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (!argument.startsWith("--")) fail("arguments must use --name value form")
    const name = argument.slice(2)
    if (!FLAGS.has(name)) fail(`unknown argument --${name}`)
    if (name === "help") {
      values[name] = true
      continue
    }
    const value = argv[++index]
    if (typeof value !== "string" || value.length === 0 || value.startsWith("--")) fail(`missing value for --${name}`)
    values[name] = value
  }
  return values
}

function readJson(path, label) {
  try { return JSON.parse(readFileSync(path, "utf8")) }
  catch { return fail(`${label} file could not be read as JSON`) }
}

function readArchive(path) {
  try { return new Uint8Array(readFileSync(path)) }
  catch { return fail("archive file could not be read") }
}

function usage() {
  return [
    "Synthetic #461 key-envelope offline verifier (no independent custody claim).",
    "Usage: key-envelope-cli.mjs verify --archive F --envelope F --lineage F --trust-anchors F",
    "  --recovery-key F --tenant UUID --workspace UUID --ledger-scope ID --namespace NAME [--now EPOCH_MS]",
    "Recovery key material is read only from the separate --recovery-key file.",
  ].join("\n")
}

async function run(argv) {
  if (argv[0] !== "verify") fail("only the verify command is supported")
  const args = parseArguments(argv.slice(1))
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  for (const name of REQUIRED) {
    if (typeof args[name] !== "string" || args[name].length === 0) fail(`missing required --${name}`)
  }
  let now = Date.now()
  if (args.now !== undefined) {
    if (!/^\d+$/.test(args.now)) fail("--now must be a non-negative integer epoch in ms")
    now = Number(args.now)
    if (!Number.isSafeInteger(now)) fail("--now is out of range")
  }
  const custody = await openRecoveryKeyCustody(args["recovery-key"])
  const result = await decryptArchiveEnvelope({
    archiveCiphertext: readArchive(args.archive),
    envelope: readJson(args.envelope, "envelope"),
    lineage: readJson(args.lineage, "lineage"),
    trustAnchors: readJson(args["trust-anchors"], "trust anchors"),
    expected: {
      tenantID: args.tenant, workspaceID: args.workspace,
      ledgerScope: args["ledger-scope"], archiveNamespace: args.namespace,
    },
    now,
    unwrapDataKey: custody.unwrapDataKey,
  })
  const report = {
    status: "verified", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    keyID: result.verified.keyID, lineageRevision: result.verified.lineageRevision,
    lineageState: result.verified.lineageState, archiveDigest: result.verified.archiveDigest,
    envelopeDigest: result.verified.envelopeDigest, plaintextSHA256: bytesDigest(result.plaintext),
  }
  process.stdout.write(`${serializeSafeSummary(report)}\n`)
}

try {
  await run(process.argv.slice(2))
} catch (error) {
  const reason = error instanceof Error && error.message.startsWith("Custody refused:")
    ? error.message
    : "verification failed"
  process.stdout.write(`${JSON.stringify({
    status: "refused", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL, reason,
  })}\n`)
  process.exitCode = 1
}
