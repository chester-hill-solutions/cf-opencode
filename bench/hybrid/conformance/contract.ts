// This is one scoped corpus. Adding or removing a case requires an oracle review.
export const corpus = Object.freeze({
  version: 2, id: "edit-delayed-ack-reconnect-v2", path: "answer.txt", text: "verified answer: 42\n",
  edit: "tool:workspace_edit_files", inspect: "tool:workspace_edit_result",
})
export const marker = "ABOITEAU_EDIT_REPORT="
export const backends = Object.freeze({ worker: "workerd-do-r2", bun: "bun-ledger-sqlite-object-fixture" })
export type Host = keyof typeof backends

export type Run = Readonly<{ operation: string; base: string }>
export const fresh = (): Run => Object.freeze({ operation: crypto.randomUUID(), base: crypto.randomUUID() })

export function challenge(encoded: string): Run {
  const { operation, base } = JSON.parse(encoded)
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
  if (typeof operation !== "string" || typeof base !== "string" || operation === base ||
      !uuid.test(operation) || !uuid.test(base)) throw Error("Invalid run identity")
  return Object.freeze({ operation, base })
}

export async function digest(data: Uint8Array | string) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data)
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("")
}

export function inputDigest(run: Run) {
  return digest(JSON.stringify({ run, corpus }))
}

export async function expected(run: Run, host: Host) {
  return {
    version: corpus.version, case: corpus.id, backend: backends[host], input: await inputDigest(run),
    initial: host === "bun" ? "closed-handle" : "unknown", terminal: "committed", edits: 1, headPublications: 1, recoveryWrites: 0,
    content: await digest(corpus.text), receipts: 1, replay: true, changedRejected: true, foreignOperationRejected: true, foreignSessionRejected: true,
    faults: {
      editAcknowledgementLostAfterCommit: true,
      callbackReleasedAfterRestart: true,
      duplicateRequestReplayed: true,
      reconnectRecoveredSameReceipt: true,
      inspectionAcknowledgementLost: true,
    },
    trace: [
      "edit-committed",
      "callback-held",
      "host-restarted-before-callback",
      "callback-released-and-ack-dropped",
      "inspection-ack-dropped",
      "same-request-replayed",
      "receipt-reconnected-after-restart",
    ],
  }
}

// Each adapter must match this run's independently computed outcome. Never forward
// raw child output, including an otherwise valid receipt with extra fields.
export async function validate(run: Run, host: Host, output: string) {
  if (!Object.hasOwn(backends, host)) throw Error("Unsupported backend")
  const lines = output.split(/\r?\n/).filter(line => line.includes(marker))
  const oracle = await expected(run, host)
  if (lines.length !== 1 || lines[0] !== marker + JSON.stringify(oracle)) {
    throw Error("Missing, duplicate or mismatched host receipt. Rerun both hosts with a fresh corpus.")
  }
  return JSON.parse(lines[0].slice(marker.length)) as typeof oracle
}
