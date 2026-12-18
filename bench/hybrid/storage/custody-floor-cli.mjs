#!/usr/bin/env node
// Offline reference verifier CLI for synthetic custody-floor fixtures. No network or Cloudflare imports.
import { readFileSync } from "node:fs"
import { CUSTODY_SYNTHETIC_LABEL, openFloorHeadStore, verifyCustody } from "./custody-floor.mjs"

const REQUIRED = [
  "envelope", "floor", "freeze", "mapping", "lineage", "authorization", "trust-anchors",
  "key-file", "tenant", "workspace", "ledger-scope", "namespace", "head-dir",
]
const FLAGS = new Set([...REQUIRED, "now", "trust-on-first-use", "expected-head-sequence", "expected-head-digest", "help"])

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
    if (name === "trust-on-first-use" || name === "help") {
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

function decodeBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    fail("separate key file is malformed")
  }
  const binary = atob(value)
  if (btoa(binary) !== value) fail("separate key file is not canonical base64")
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

async function readArchiveKey(path) {
  const raw = readJson(path, "separate key")
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
    Object.keys(raw).sort().join(",") !== "key,keyID" || typeof raw.keyID !== "string" || typeof raw.key !== "string") {
    fail("separate key file must contain only keyID and base64 key material")
  }
  const bytes = decodeBase64(raw.key)
  if (bytes.byteLength !== 32) fail("archive key must be 32 bytes")
  const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["decrypt"])
  return { keyID: raw.keyID, key }
}

function usage() {
  return [
    "Synthetic custody-floor offline verifier (no independent custody claim).",
    "Usage: custody-floor-cli.mjs verify --envelope F --floor F --freeze F --mapping F --lineage F",
    "  --authorization F --trust-anchors F --key-file F --tenant UUID --workspace UUID",
    "  --ledger-scope ID --namespace NAME --head-dir DIR [--now EPOCH_MS] [--trust-on-first-use]",
    "  [--expected-head-sequence N --expected-head-digest SHA256_OF_CANONICAL_HEAD_ENTRY]",
    "External head pin refuses a truncated or replaced head. Without it, a fresh/truncated",
    "verifier head still follows the documented TOFU/no-external-pin negative boundary.",
    "Key material is read only from --key-file and is never accepted in argv or environment.",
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
  let expectedHeadSequence
  if (args["expected-head-sequence"] !== undefined) {
    if (!/^\d+$/.test(args["expected-head-sequence"])) fail("--expected-head-sequence must be a positive integer")
    expectedHeadSequence = Number(args["expected-head-sequence"])
    if (!Number.isSafeInteger(expectedHeadSequence) || expectedHeadSequence < 1) fail("--expected-head-sequence is out of range")
  }
  const expectedHeadDigest = args["expected-head-digest"]
  if ((expectedHeadSequence === undefined) !== (expectedHeadDigest === undefined)) {
    fail("--expected-head-sequence and --expected-head-digest must be supplied together")
  }
  const headStore = openFloorHeadStore(args["head-dir"])
  const archiveKey = await readArchiveKey(args["key-file"])
  const result = await verifyCustody({
    envelope: readJson(args.envelope, "envelope"),
    floor: readJson(args.floor, "floor"),
    freezeReceipt: readJson(args.freeze, "freeze"),
    mapping: readJson(args.mapping, "mapping"),
    keyLineage: readJson(args.lineage, "lineage"),
    authorization: readJson(args.authorization, "authorization"),
    trustAnchors: readJson(args["trust-anchors"], "trust anchors"),
    archiveKey,
    expected: {
      tenantID: args.tenant,
      workspaceID: args.workspace,
      ledgerScope: args["ledger-scope"],
      archiveNamespace: args.namespace,
    },
    headStore,
    now,
    trustOnFirstUse: args["trust-on-first-use"] === true,
    ...(expectedHeadSequence === undefined ? {} : { expectedHeadSequence, expectedHeadDigest }),
  })
  process.stdout.write(`${JSON.stringify({ ...result, synthetic: true, label: CUSTODY_SYNTHETIC_LABEL })}\n`)
}

try {
  await run(process.argv.slice(2))
} catch (error) {
  const reason = error instanceof Error ? error.message : "verification failed"
  process.stdout.write(`${JSON.stringify({ status: "refused", synthetic: true, label: CUSTODY_SYNTHETIC_LABEL, reason })}\n`)
  process.exitCode = 1
}
