import { afterEach, expect, spyOn, test } from "bun:test"
import { exportPKCS8, exportSPKI, generateKeyPair } from "jose"
import { createHash, verify } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { emitConversationTelemetry, type ConversationTelemetryEnvelope } from "../src/conversation/telemetry"
import { sealTrace, traceLimit, verifyTrace } from "../src/trace-bundle"
import { restoreTrace } from "../src/trace-restore"
import type { TraceAuthority, TracePolicy, TraceScope } from "../src/trace-policy"

const [issuer, recipient, impostor, stranger] = await Promise.all([
  generateKeyPair("ES256", { extractable: true }), generateKeyPair("RSA-OAEP-256", { extractable: true }),
  generateKeyPair("ES256"), generateKeyPair("RSA-OAEP-256"),
])
const signerSPKI = await exportSPKI(issuer.publicKey)
const recipientSPKI = await exportSPKI(recipient.publicKey)
const alias = "private-correlation-canary"
const privateText = "synthetic-customer-text-only"
const exception = "synthetic-nested-failure"
const scope: TraceScope = { tenantID: "private-tenant", workspaceID: "private-workspace", runID: crypto.randomUUID(), purpose: "support" }
const defaultPolicy = {
  scope, signerSPKI, recipientSPKI, revision: crypto.randomUUID(), expiresAt: Date.now() + 600_000,
}
const authorized = (policy: unknown, target = scope): TraceAuthority => ({ scope: target, policy: async () => policy })
const metadata = authorized(defaultPolicy)
const optedIn: TracePolicy = { ...defaultPolicy, payload: "redacted-text" }
const access = authorized(optedIn)
const denied = "Trace unavailable"
const events: ConversationTelemetryEnvelope[] = []
for (const event of ["admission.started", "turn.started", "turn.settled"] as const) {
  emitConversationTelemetry({ event, sessionID: alias, reasonCode: alias, durationMs: 12 }, entry => events.push(entry))
}

const capture = {
  ...access, events, dropped: 2, signingKey: issuer.privateKey,
  redactedText: async () => privateText,
}
const original = await sealTrace(capture)

test("records only allowed lifecycle fields by default and never requests text", async () => {
  let read = false
  const bundle = await sealTrace({ ...capture, ...metadata, redactedText: async () => { read = true; throw new Error(exception) } })
  expect(read).toBe(false)
  const report = await restoreTrace(bundle, metadata, recipient.privateKey)
  expect(report.text).toBeUndefined()
  expect(report.receipt).toMatchObject({ eventCount: 3, dropped: 2, payload: "none" })
  expect(report.events.map(entry => entry.event)).toEqual(["admission.started", "turn.started", "turn.settled"])
  expect(JSON.stringify(report)).not.toContain(alias)
  await expect(verifyTrace(bundle, access)).rejects.toThrow(denied)
})

test("seals independent ciphertext per bundle and allows separate verification without decryption", async () => {
  const another = await sealTrace(capture)
  expect(original).not.toEqual(another)
  const verified = await verifyTrace(original, access)
  expect(verified.payload).toBe("redacted-text")
  for (const canary of [alias, privateText, ...Object.values(scope), signerSPKI, recipientSPKI]) {
    expect(original).not.toContain(canary)
    expect(JSON.stringify(verified)).not.toContain(canary)
  }
  const restored = await restoreTrace(original, access, recipient.privateKey)
  expect(restored).toMatchObject({ scope, text: privateText, receipt: verified })
  expect(JSON.stringify(restored)).not.toContain(alias)
})

test("a verifier independent of the JOSE library confirms the manifest and ciphertext digest", () => {
  const wire = JSON.parse(original) as { signature: string; ciphertext: string }
  const [header, encoded, signature] = wire.signature.split(".")
  if (!header || !encoded || !signature) throw new Error("Missing fixture")
  const authenticated = verify("sha256", Buffer.from(header + "." + encoded), {
    key: signerSPKI, dsaEncoding: "ieee-p1363",
  }, Buffer.from(signature, "base64url"))
  expect(authenticated).toBe(true)
  const claim = JSON.parse(Buffer.from(encoded, "base64url").toString())
  expect(claim.ciphertextSHA256).toBe(createHash("sha256").update(wire.ciphertext).digest("hex"))
  expect(claim.revision).toBe(optedIn.revision)
})

test("rejects wrong policy, authority, tenant, workspace, run and purpose even with the right key", async () => {
  for (const difference of [
    { tenantID: "other" }, { workspaceID: "other" }, { runID: crypto.randomUUID() }, { purpose: "diagnostics" as const },
  ]) {
    const other = { ...scope, ...difference }
    const wrong = authorized({ ...optedIn, scope: other }, other)
    await expect(restoreTrace(original, wrong, recipient.privateKey)).rejects.toThrow(denied)
    await expect(verifyTrace(original, authorized(optedIn, other))).rejects.toThrow(denied)
    await expect(sealTrace({ ...capture, scope: other })).rejects.toThrow(denied)
  }
  for (const policy of [null, undefined, { ...optedIn, revision: crypto.randomUUID() },
    { ...optedIn, expiresAt: Date.now() - 1 }, { ...optedIn, expiresAt: Date.now() + 9 * 86_400_000 },
    { ...optedIn, signerSPKI: await exportSPKI(impostor.publicKey) },
    { ...optedIn, recipientSPKI: await exportSPKI(stranger.publicKey) },
    { ...optedIn, fallback: true }, { ...optedIn, payload: "training" }]) {
    await expect(verifyTrace(original, authorized(policy))).rejects.toThrow(denied)
  }
  await expect(restoreTrace(original, access, stranger.privateKey)).rejects.toThrow(denied)
  await expect(sealTrace({ ...capture, signingKey: impostor.privateKey })).rejects.toThrow(denied)
})

test("rotation requires a current policy and does not fall back to old keys", async () => {
  const rotated = { ...optedIn, revision: crypto.randomUUID(), recipientSPKI: await exportSPKI(stranger.publicKey) }
  const next = authorized(rotated)
  const changed = await sealTrace({ ...capture, ...next })
  await expect(verifyTrace(changed, access)).rejects.toThrow(denied)
  await expect(restoreTrace(original, next, recipient.privateKey)).rejects.toThrow(denied)
  expect((await restoreTrace(changed, next, stranger.privateKey)).text).toBe(privateText)
})

test("no publish or release when permission is revoked during seal or restore", async () => {
  let current: TracePolicy | undefined = optedIn
  await expect(sealTrace({
    ...capture, policy: async () => current,
    redactedText: async () => { current = undefined; return privateText },
  })).rejects.toThrow(denied)
  let checks = 0
  const policy = async () => ++checks === 1 ? optedIn : undefined
  await expect(restoreTrace(original, { scope, policy }, recipient.privateKey)).rejects.toThrow(denied)
  expect(checks).toBe(2)
})

test("rejects tampered manifests, substituted ciphertext, ambiguous or overlong envelopes", async () => {
  const { signature, ciphertext } = JSON.parse(original)
  const replacement = JSON.parse(await sealTrace(capture))
  for (const broken of [
    original.slice(0, -2), original + "\n", "a".repeat(traceLimit + 1),
    JSON.stringify({ version: 1, signature, ciphertext: replacement.ciphertext }),
    JSON.stringify({ version: 1, signature: replacement.signature, ciphertext }),
    JSON.stringify({ version: 1, signature, ciphertext, text: privateText }),
    JSON.stringify({ version: 1, signature: signature.slice(0, -1), ciphertext }),
    original.replace('{"version":', '{"version":2,"version":'),
  ]) await expect(restoreTrace(broken, access, recipient.privateKey)).rejects.toThrow(denied)
})

test("rejects missing, oversized and unrecognized inputs without logging content or causes", async () => {
  const logs = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")]
  try {
    const unknown = { ...events[0], event: exception } as unknown as ConversationTelemetryEnvelope
    for (const input of [
      { ...access, events, signingKey: issuer.privateKey },
      { ...capture, redactedText: async () => privateText.repeat(900) },
      { ...capture, redactedText: async () => "Authorization: Bearer " + privateText },
      { ...capture, redactedText: async () => "github_pat_" + privateText },
      { ...capture, redactedText: async () => { throw new Error(exception) } },
      { ...capture, policy: async () => { throw new Error(exception, { cause: new Error(privateText) }) } },
      { ...capture, events: Array(129).fill(events[0]) },
      { ...capture, events: [unknown] },
      { ...capture, dropped: -1 },
    ]) await expect(sealTrace(input)).rejects.toThrow(denied)
    for (const log of logs) expect(log).not.toHaveBeenCalled()
  } finally {
    for (const log of logs) log.mockRestore()
  }
})

async function cli(args: string[], stdin = "") {
  const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/inspect-trace.ts", ...args], {
    stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", env: {},
  })
  const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { exit, out, err }
}

let directory: string | undefined
afterEach(async () => {
  if (directory) await rm(directory, { force: true, recursive: true })
  directory = undefined
})

test("a separate offline process verifies, inspects and explicitly reveals a restored bundle", async () => {
  directory = await mkdtemp(join(tmpdir(), "synthetic-trace-"))
  const files = [join(directory, "current.json"), join(directory, "backup.json")] as const
  const [policyPath, bundlePath] = files
  const key = await exportPKCS8(recipient.privateKey)
  await writeFile(policyPath, JSON.stringify(optedIn))
  const recording = join(directory, "recording.json")
  const excerpt = join(directory, "approved.txt")
  await writeFile(recording, JSON.stringify({ scope, events, dropped: 2 }))
  await writeFile(excerpt, privateText)
  const signer = await exportPKCS8(issuer.privateKey)
  const pin = (policy: unknown) => createHash("sha256").update(JSON.stringify(policy)).digest("hex")
  const trusted = pin(optedIn)
  const refusedExport = await cli(["export", "e".repeat(64), policyPath, recording, excerpt], signer)
  expect(refusedExport).toMatchObject({ exit: 1, out: "" })
  const exported = await cli(["export", trusted, policyPath, recording, excerpt], signer)
  expect(exported.exit).toBe(0)
  expect(exported.err).toBe("")
  for (const marker of [alias, privateText, scope.workspaceID, "PRIVATE KEY"]) expect(exported.out).not.toContain(marker)
  await writeFile(bundlePath, exported.out)
  const proof = await cli(["verify", trusted, ...files])
  expect(proof.exit).toBe(0)
  expect(JSON.parse(proof.out).eventCount).toBe(3)
  expect(proof.out).not.toContain(privateText)
  const timeline = await cli(["inspect", trusted, ...files], key)
  expect(timeline.exit).toBe(0)
  expect(timeline.out).toContain("turn.settled")
  expect(timeline.out).not.toContain(privateText)
  const revealed = await cli(["reveal", trusted, ...files], key)
  expect(revealed.exit).toBe(0)
  expect(JSON.parse(revealed.out).text).toEqual(privateText)
  expect(revealed.out).not.toContain("PRIVATE KEY")
  await writeFile(policyPath, JSON.stringify(defaultPolicy))
  const mismatch = await cli(["export", pin(defaultPolicy), policyPath, recording, excerpt], signer)
  expect(mismatch).toMatchObject({ exit: 1, out: "" })
  const metadataOnly = await cli(["export", pin(defaultPolicy), policyPath, recording], signer)
  expect(metadataOnly.exit).toBe(0)
  const restored = await restoreTrace(metadataOnly.out.trim(), metadata, recipient.privateKey)
  expect(restored.text).toBeUndefined()
  await writeFile(policyPath, JSON.stringify({ ...optedIn, revision: crypto.randomUUID() }))
  const refused = await cli(["reveal", trusted, ...files], key)
  expect(refused.exit).toBe(1)
  expect(refused.out).toBe("")
  for (const value of [privateText, "PRIVATE KEY", scope.workspaceID, scope.tenantID]) expect(refused.err).not.toContain(value)
})
