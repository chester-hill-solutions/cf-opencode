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

function Worker({ worker, data }: { worker: LocalReceipt["workers"][number]; data: LocalReceipt }) {
  const consumer = worker.slot === "consumer"
  const name = consumer ? "Consumer" : "Contract"
  const stale = worker.observedContractSHA256 !== data.integration.contractSHA256
  return <article className="objective-card">
    <div className="objective-row"><h4>{name}</h4><code>{worker.paths[0]}</code></div>
    <p>Queued, then cancelled</p>
    <p className={stale ? "objective-warning" : "objective-note"}>
      {stale ? "Observed a different contract" : "Observed contract matches"}
    </p>
    <details>
      <summary>{name} receipt</summary>
      <Facts items={[["Turn", worker.turnID], ["Branch", worker.workingBranch], ["Commit", worker.commit],
        ["Tree", worker.tree], ["Observed contract SHA-256", worker.observedContractSHA256]]} />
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

function Integration({ checks }: Pick<ObjectiveReview, "checks">) {
  const current = checks.at(-1)
  if (!current) return null
  return <article className="objective-card">
    <h4>Combined revision</h4>
    <p className="objective-note">The local checker tested both files together. Earlier checks appear below the latest result.</p>
    {checks.map((row, index) => <Revision key={index} row={row} index={index} current={current} />).reverse()}
  </article>
}

function Recovery({ data }: { data: LocalReceipt }) {
  return <article className="objective-card">
    <h4>Recovery and cost</h4>
    <p>The contract turn was recovered after a lost reply, with one admission. The previous grant was rejected.</p>
    <p>The consumer received one message after restart. Incorporation and model consumption are unknown.</p>
    <p className="objective-note">No sandbox checkpoint or live resume was verified. Infrastructure cost is unknown.</p>
    <details>
      <summary>Recovery evidence</summary>
      <Facts items={[["Run", data.runID], ["Pinned base", data.baseCommit], ["Plan SHA-256", data.coordination.planSHA256],
        ["Recovered turn", data.recovered.turnID], ["Consumer turn", data.coordination.message.turnID],
        ["Message digest", data.coordination.message.digest], ["Provider calls", data.usage?.providerCalls.toString()],
        ["Provider budget", data.usage ? "$0.00 USD" : undefined]]} />
    </details>
  </article>
}

export function Report({ review }: { review: ObjectiveReview }) {
  const { data, checks, problems } = review
  return <div className="objective-report">
    <div className="objective-row">
      <Status tone={problems.length ? "warning" : "success"}>{problems.length ? "Review blocked" : "Local checks passed"}</Status>
      <span>Provider cost · <strong>{data.usage ? "$0.00 USD" : "Unknown"}</strong></span>
    </div>
    <h3>{data.goal}</h3>
    <p className="objective-base"><GitBranch size={16} aria-hidden="true" />{data.repository.replace("https://github.com/", "")}
      <code>{data.baseCommit.slice(0, 12)}</code></p>
    <p>Both turns were cancelled before execution. A local Git fixture produced the edits.</p>
    {problems.length > 0 && <ul className="objective-warning">{problems.map(problem => <li key={problem}>{problem}</li>)}</ul>}
    <div className="objective-pair">{data.workers.map(worker => <Worker key={worker.slot} worker={worker} data={data} />)}</div>
    <ArrowDown className="objective-arrow" aria-hidden="true" size={20} />
    <Integration checks={checks} />
    <Recovery data={data} />
  </div>
}
