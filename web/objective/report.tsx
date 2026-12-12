import { ArrowDown, GitBranch } from "lucide-react"
import { Status } from "@aboiteau/ui"
import type { LocalReceipt, ObjectiveReview } from "./receipt"

type Field = [string, string | undefined]
type Row = ObjectiveReview["checks"][number]

function Facts({ items }: { items: Field[] }) {
  return <dl className="objective-facts">{items.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd><code>{value || "Unknown"}</code></dd></div>
  )}</dl>
}

function workerEvidence(data: LocalReceipt, index: 0 | 1) {
  if (data.kind !== "local-objective-execution") return { label: "Queued, then cancelled", items: [] }
  const run = data.execution
  const worker = data.workers[index]
  const attempt = run.metrics.attempts[index]
  const proof = run.recoveredSessions?.[index]
  const items: Field[] = [
    ["OpenCode session", worker.sessionID], ["Edit", worker.toolCallID], ["Prompt context SHA-256", run.contexts[index].contextSHA256],
    ["Reconnect interval", attempt.recoveryMs.toFixed(1) + " ms"],
  ]
  if (proof) items.push(["Original prompt", proof.messageID], ["After restart", "1 original prompt · 1 completed edit"],
    ["Matched events", String(proof.verifiedEvents)], ["History SHA-256", proof.historySHA256])
  const label = "Edited · " + (attempt.durationMs / 1000).toFixed(2) + " s · " + attempt.localProviderCalls + " local calls"
  return { label, items, proof }
}

function Worker({ worker, data }: { worker: LocalReceipt["workers"][number]; data: LocalReceipt }) {
  const consumer = worker.slot === "consumer"
  const name = consumer ? "Consumer" : "Contract"
  const evidence = workerEvidence(data, consumer ? 1 : 0)
  const stale = worker.observedContractSHA256 !== data.integration.contractSHA256
  return <article className="objective-card">
    <div className="objective-row"><h4>{name}</h4><code>{worker.paths[0]}</code></div>
    <p>{evidence.label}</p>
    {evidence.proof && <p className="objective-note">Restart matched {evidence.proof.verifiedEvents} events</p>}
    <p className={stale ? "objective-warning" : "objective-note"}>
      {stale ? "Observed a different contract" : "Observed contract matches"}
    </p>
    <details>
      <summary>{name} receipt</summary>
      <Facts items={[["Turn", worker.turnID], ["Branch", worker.workingBranch], ["Commit", worker.commit],
        ["Tree", worker.tree], ["Observed contract SHA-256", worker.observedContractSHA256], ...evidence.items]} />
    </details>
  </article>
}

function revisionLabel({ check, consistent, recomputed }: Row) {
  if (!consistent) return "Evidence mismatch"
  if (recomputed.status === "stale") return "Stale dependency"
  if (recomputed.status === "unknown") return "Unverified"
  return check.accepted && !check.findings.length ? "Passed" : "Blocked"
}

function Revision({ row, current, index }: { row: Row; current: Row; index: number }) {
  const { check, recomputed } = row
  const same = check.tree === current.check.tree && check.commit === current.check.commit
  return <details className="objective-check" open={row === current}>
    <summary>{row === current ? "Latest check" : "Check " + (index + 1)} · {revisionLabel(row)}</summary>
    {row !== current && same && <p>Same commit and tree as the latest check.</p>}
    {recomputed.path.length > 0 && <p className="objective-warning">Dependency · {recomputed.path.join(" → ")}</p>}
    {check.findings.length > 0 && <ul>{check.findings.map((text, i) => <li key={i}>{text}</li>)}</ul>}
    <Facts items={[["Commit", check.commit], ["Tree", check.tree], ["Dependency", recomputed.status],
      ["Reason", recomputed.reason.replaceAll("_", " ")]]} />
    <details>
      <summary>Compare exact inputs</summary>
      <Facts items={[["Consumer tree", check.consumerTree], ["Contract SHA-256", check.contractSHA256],
        ["Consumer input SHA-256", check.consumerInputSHA256], ["Checker SHA-256", check.checkerSHA256]]} />
    </details>
  </details>
}

function Integration({ checks, data }: Pick<ObjectiveReview, "checks" | "data">) {
  const current = checks.at(-1)
  if (!current) return null
  return <article className="objective-card">
    <h4>Combined revision</h4>
    <p className="objective-note">The local checker tested both files together. {data.kind === "local-objective-execution"
      ? "The earlier check deliberately used the old contract to test rejection." : "Earlier checks appear below the latest result."}</p>
    {checks.map((row, index) => <Revision key={index} row={row} index={index} current={current} />).reverse()}
  </article>
}

function ExecutionRecovery({ data }: { data: Extract<LocalReceipt, { kind: "local-objective-execution" }> }) {
  return <>
    <p>{data.execution.recoveredSessions
      ? "After a full local restart, both sessions matched their saved events. Each had one original prompt and one completed edit. Open each worker receipt for details."
      : "OpenCode resumed the original contract session. The receipt records one prompt and one completed edit."}</p>
    <p>The consumer prompt included the changed contract and one delivered message. The client confirmed incorporation. Model consumption is unknown.</p>
    <details>
      <summary>Session and checker</summary>
      <Facts items={[["Contract session", data.recoveredSession.sessionID], ["Original prompt", data.recoveredSession.messageID],
        ["Completed edit", data.recoveredSession.toolCallID], ["Execution checker SHA-256", data.execution.checkerSHA256]]} />
    </details>
  </>
}

function Recovery({ data }: { data: LocalReceipt }) {
  return <article className="objective-card">
    <h4>Recovery and cost</h4>
    <p>The contract turn was recovered after a lost reply, with one admission. The previous grant was rejected.</p>
    {data.kind === "local-objective-execution" ? <ExecutionRecovery data={data} /> :
      <p>The consumer received one message after restart. Incorporation and model consumption are unknown.</p>}
    <p className="objective-note">No sandbox checkpoint or live resume was verified. Infrastructure cost is unknown.</p>
    <details>
      <summary>Recovery evidence</summary>
      <Facts items={[["Run", data.runID], ["Pinned base", data.baseCommit], ["Plan SHA-256", data.coordination.planSHA256],
        ["Recovered turn", data.recovered.turnID], ["Consumer turn", data.coordination.message.turnID],
        ["Message digest", data.coordination.message.digest], ["External provider calls", data.usage?.providerCalls.toString()],
        ["Provider budget", data.usage ? "$0.00 USD" : undefined]]} />
    </details>
  </article>
}

function Scope({ data }: { data: LocalReceipt }) {
  if (data.kind === "local-objective-pilot") return <p>Both turns were cancelled before execution. A local Git fixture produced the edits.</p>
  const { metrics } = data.execution
  return <>
    <p>OpenCode edited both local branches with a scripted provider. Work queued both turns and cancelled them after the handoff.</p>
    <p className="objective-note">{metrics.localProviderCalls} local calls · 0 external calls · {(metrics.elapsedMs / 1000).toFixed(2)} s elapsed · No live model or publication</p>
  </>
}

export function Report({ review }: { review: ObjectiveReview }) {
  const { data, checks, problems } = review
  return <div className="objective-report">
    <div className="objective-row">
      <Status tone={problems.length ? "warning" : "success"}>{problems.length ? "Review blocked" : "Local checks passed"}</Status>
      <span>Reported cost · <strong>{data.usage ? "$0.00 USD" : "Unknown"}</strong></span>
    </div>
    <h3>{data.goal}</h3>
    <p className="objective-base"><GitBranch size={16} aria-hidden="true" />{data.repository.replace("https://github.com/", "")}
      <code>{data.baseCommit.slice(0, 12)}</code></p>
    <Scope data={data} />
    {problems.length > 0 && <ul className="objective-warning">{problems.map(problem => <li key={problem}>{problem}</li>)}</ul>}
    <div className="objective-pair">{data.workers.map(worker => <Worker key={worker.slot} worker={worker} data={data} />)}</div>
    <ArrowDown className="objective-arrow" aria-hidden="true" size={20} />
    <Integration checks={checks} data={data} />
    <Recovery data={data} />
  </div>
}
