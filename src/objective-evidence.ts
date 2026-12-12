/**
 * One already-scoped objective snapshot. No reads, scheduling or publication decisions.
 * Compare built-from revisions, then propagate contradictions to consumers.
 * Reference semantics: https://github.com/chester-hill-solutions/ingress/blob/301aaa5d5b176dbe8b1fb4c844d8d22f18d79b54/src/product/invalidation.mjs
 * Fact IDs name artifacts or contracts, independent of file overlap or task ordering.
 */
export interface ObjectiveRevision {
  readonly id: string
  readonly revision: string
}

/** Omission means unobserved. A null input revision records a confirmed absence. */
export type ObjectiveEvidenceFact =
  | (ObjectiveRevision & { readonly kind: "output" })
  | { readonly id: string; readonly kind: "input"; readonly revision: string | null }

export interface ObjectiveEvidenceReceipt {
  readonly id: string
  readonly output: ObjectiveRevision
  readonly builtFrom: readonly ObjectiveRevision[]
  /** Only the caller's independent successful check can supply verified evidence. */
  readonly source: "declared" | "observed" | "verified" | "unknown"
}

export interface ObjectiveEvidenceSnapshot {
  readonly schemaVersion?: 1
  readonly facts: readonly ObjectiveEvidenceFact[]
  /** Oldest to newest, in the caller's durable receipt order. */
  readonly history: readonly ObjectiveEvidenceReceipt[]
}

type Reason = "matched" | "input_changed" | "input_missing" | "input_uncovered" |
  "output_uncovered" | "output_changed" | "unverified"

export interface ObjectiveEvidenceOutput extends ObjectiveRevision {
  readonly receiptID: string | null
  readonly source: ObjectiveEvidenceReceipt["source"]
  readonly status: "current" | "stale" | "unknown"
  readonly reason: Reason
  /** A shortest path from this output to the cause. Empty when current. */
  readonly path: readonly string[]
  readonly causeReceiptID: string | null
  readonly expectedRevision: string | null
  readonly actualRevision: string | null
}

export interface ObjectiveEvidenceReport extends ObjectiveEvidenceSnapshot {
  readonly schemaVersion: 1
  readonly outputs: readonly ObjectiveEvidenceOutput[]
}

// Representation bounds only. An oversized graph must never yield a partial clearance.
export const objectiveEvidenceLimits = Object.freeze({ facts: 128, history: 256, inputs: 32 })

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("invalid_objective_evidence")
}

function identifier(value: string): string {
  requireValid(typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value))
  return value
}

function revision(value: ObjectiveRevision): ObjectiveRevision {
  requireValid(value && typeof value === "object")
  return { id: identifier(value.id), revision: identifier(value.revision) }
}

function byID(left: { id: string }, right: { id: string }) {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

function unique<T extends { readonly id: string }>(list: readonly T[], limit: number, clone: (entry: T) => T) {
  requireValid(Array.isArray(list) && list.length <= limit)
  const result = Array.from(list, clone)
  requireValid(new Set(result.map(entry => entry.id)).size === result.length)
  return result
}

function fact(value: ObjectiveEvidenceFact): ObjectiveEvidenceFact {
  requireValid(value?.kind === "input" || value?.kind === "output")
  if (value.revision === null) {
    requireValid(value.kind === "input")
    return { kind: "input", id: identifier(value.id), revision: null }
  }
  return { kind: value.kind, id: identifier(value.id), revision: identifier(value.revision) }
}

function receipt(value: ObjectiveEvidenceReceipt): ObjectiveEvidenceReceipt {
  requireValid(["declared", "observed", "verified", "unknown"].includes(value?.source))
  return {
    id: identifier(value.id), source: value.source, output: revision(value.output),
    builtFrom: unique(value.builtFrom, objectiveEvidenceLimits.inputs, revision),
  }
}

type Issue = Pick<ObjectiveEvidenceOutput, "reason" | "path" | "causeReceiptID" | "expectedRevision" | "actualRevision">
type Issues = Map<string, Issue>

function issue(reason: Reason, causeReceiptID: string | null, path: string[],
  [expectedRevision, actualRevision]: [string | null, string | null] = [null, null]): Issue {
  return { reason, causeReceiptID, path, expectedRevision, actualRevision }
}

/** Only an explicit check of this exact output revision replaces earlier dependency evidence.
 * A late observation or declaration cannot silently drop a contradicted input. */
function activeReceipts(history: readonly ObjectiveEvidenceReceipt[]) {
  const active = new Map<string, ObjectiveEvidenceReceipt[]>()
  for (const entry of history) {
    const prior = active.get(entry.output.id)
    if (entry.source === "verified" || prior?.[0]?.output.revision !== entry.output.revision) {
      active.set(entry.output.id, [entry])
    } else prior.push(entry)
  }
  return active
}

interface Graph {
  facts: Map<string, ObjectiveEvidenceFact>
  consumers: Map<string, Set<string>>
  stale: Issues
  unknown: Issues
}

function dependency(graph: Graph, entry: ObjectiveEvidenceReceipt, input: ObjectiveRevision) {
  const output = entry.output.id
  const actual = graph.facts.get(input.id)
  const path = [output, input.id]
  if (!actual) {
    if (!graph.unknown.has(output)) graph.unknown.set(output, issue("input_uncovered", entry.id, path, [input.revision, null]))
  } else if (actual.revision !== input.revision) {
    const reason = actual.revision === null ? "input_missing" : "input_changed"
    if (!graph.stale.has(output)) graph.stale.set(output, issue(reason, entry.id, path, [input.revision, actual.revision]))
  } else if (actual.kind === "output") {
    const users = graph.consumers.get(input.id) ?? new Set<string>()
    users.add(output)
    graph.consumers.set(input.id, users)
  }
}

function inspect(graph: Graph, output: ObjectiveRevision, records: ObjectiveEvidenceReceipt[]) {
  const latest = records.at(-1)
  if (!latest) {
    graph.unknown.set(output.id, issue("output_uncovered", null, [output.id]))
    return { ...output, receiptID: null, source: "unknown" as const }
  }
  if (latest.output.revision !== output.revision) {
    graph.unknown.set(output.id, issue("output_changed", latest.id, [output.id], [latest.output.revision, output.revision]))
  } else {
    for (const record of records) {
      for (const input of [...record.builtFrom].sort(byID)) dependency(graph, record, input)
    }
    if (latest.source !== "verified" && !graph.unknown.has(output.id)) {
      graph.unknown.set(output.id, issue("unverified", latest.id, [output.id]))
    }
  }
  return { ...output, receiptID: latest.id, source: latest.source }
}

/** Each output is queued at most once per pass, even when evidence contains a cycle.
 * Sorted output insertion breaks equal-length ties independently of inventory order. */
function propagate(issues: Issues, consumers: Graph["consumers"]) {
  // Uncovered outputs start one step closer than a missing input of a known output.
  const queue = [...issues.entries()]
    .sort(([, left], [, right]) => left.path.length - right.path.length)
    .map(([id]) => id)
  for (const current of queue) {
    const cause = issues.get(current)
    if (!cause) continue
    for (const dependent of consumers.get(current) ?? []) {
      if (issues.has(dependent)) continue
      issues.set(dependent, { ...cause, path: [dependent, ...cause.path] })
      queue.push(dependent)
    }
  }
}

/** Current means evidence matches supplied revisions. Authenticity, scope and release checks remain separate. */
export function assessObjectiveEvidence(snapshot: ObjectiveEvidenceSnapshot): ObjectiveEvidenceReport {
  requireValid(snapshot?.schemaVersion === undefined || snapshot.schemaVersion === 1)
  const facts = unique(snapshot?.facts, objectiveEvidenceLimits.facts, fact).sort(byID)
  const history = unique(snapshot?.history, objectiveEvidenceLimits.history, receipt)
  const records = activeReceipts(history)
  const graph: Graph = {
    facts: new Map(facts.map(value => [value.id, value])),
    consumers: new Map(), stale: new Map(), unknown: new Map(),
  }
  const candidates = facts.flatMap(value =>
    value.kind === "output" ? [inspect(graph, { id: value.id, revision: value.revision }, records.get(value.id) ?? [])] : [])
  propagate(graph.stale, graph.consumers)
  propagate(graph.unknown, graph.consumers)
  const outputs = candidates.map((candidate): ObjectiveEvidenceOutput => {
    const stale = graph.stale.get(candidate.id)
    const unknown = graph.unknown.get(candidate.id)
    const status = stale ? "stale" : unknown ? "unknown" : "current"
    return { ...candidate, status, ...(stale ?? unknown ?? issue("matched", null, [])) }
  })
  return { schemaVersion: 1, facts, history, outputs }
}
