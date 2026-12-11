import { useId } from "react"
import { Status } from "@aboiteau/ui"
import type { WorkspaceOfflineSetupReview } from "../../src/workspace-offline-setup-report"
import { dateTime } from "./work-data"

const outcomeLabel: Record<WorkspaceOfflineSetupReview["outcome"], string> = {
  passed: "Fixture setup passed",
  failed: "Fixture setup failed",
  timeout: "Fixture setup timed out",
  oom: "Fixture setup ran out of memory",
  collector_error: "Fixture setup collector error",
  not_run: "Fixture setup did not run",
  cleanup_unknown: "Fixture setup outcome unavailable",
}

function setupHeadline({ comparison, verified, outcome }: WorkspaceOfflineSetupReview): string {
  if (outcome !== "passed" || verified) return outcomeLabel[outcome]
  return comparison === "different" ? "Past fixture setup passed" : "Fixture setup pass reported"
}

function revisionScope({ comparison, verified }: WorkspaceOfflineSetupReview): string {
  if (comparison === "different") return "Historical receipt. The recorded revision differs from the observed commit or tree."
  if (comparison === "unknown") return "Observed head unavailable. This setup result is unverified for the current revision."
  return verified ? "Verified for the observed commit and tree." : "Matches the observed commit and tree. No verified setup success recorded."
}

const checkerScope: Record<WorkspaceOfflineSetupReview["checker"], string> = {
  matches: "",
  different: "The configured setup checker has changed.",
  unknown: "No qualified setup checker is configured.",
}

function cleanupStatus({ outcome, cleanupConfirmed }: WorkspaceOfflineSetupReview): string {
  if (cleanupConfirmed) return "Cleanup confirmed"
  if (outcome === "not_run") return "Cleanup record unavailable"
  return "Cleanup could not be confirmed"
}

function SetupReceiptDetails({ receipt }: { receipt: WorkspaceOfflineSetupReview }) {
  const { setup } = receipt
  return <details>
    <summary>{receipt.comparison === "different" ? "Historical receipt details" : "Receipt details"}</summary>
    <dl className="review-facts mt-3">
      <div><dt>Recorded commit</dt><dd><code>{receipt.commit}</code></dd></div>
      <div><dt>Recorded tree</dt><dd><code>{receipt.tree}</code></dd></div>
      <div><dt>Checker image</dt><dd><code>{receipt.imageID}</code></dd></div>
      <div><dt>Checker platform</dt><dd>{receipt.platform}</dd></div>
      <div><dt>Setup profile</dt><dd><code>{setup.profile}</code></dd></div>
      <div><dt>Tool</dt><dd>{setup.tool.name} {setup.tool.version}</dd></div>
      <div><dt>{setup.manifest.path} SHA-256</dt><dd><code>{setup.manifest.sha256}</code></dd></div>
      <div><dt>{setup.lockfile.path} SHA-256</dt><dd><code>{setup.lockfile.sha256}</code></dd></div>
      <div><dt>Fixture artifact SHA-256</dt><dd><code>{setup.artifactSHA256}</code></dd></div>
      <div><dt>Finished</dt><dd>{dateTime(receipt.finishedAt)}</dd></div>
      <div><dt>Reported by authenticated collector</dt><dd>{dateTime(receipt.reportedAt)}</dd></div>
      {receipt.exitCode !== null && <div><dt>Exit code</dt><dd>{receipt.exitCode}</dd></div>}
    </dl>
  </details>
}

function SetupReceipt({ receipt }: { receipt: WorkspaceOfflineSetupReview }) {
  return <div className="review-check">
    <div className="work-actions">
      <Status tone={receipt.verified && receipt.outcome === "passed" ? "success" : "neutral"}>{setupHeadline(receipt)}</Status>
      <span>{cleanupStatus(receipt)}</span>
    </div>
    <p className="connection-note">{revisionScope(receipt)} {checkerScope[receipt.checker]}</p>
    <SetupReceiptDetails receipt={receipt} />
  </div>
}

function visibleReceipts(receipts: readonly WorkspaceOfflineSetupReview[]) {
  const recent = [...receipts].sort((a, b) => b.finishedAt - a.finishedAt || b.reportedAt - a.reportedAt)
  const exact = recent.find(receipt => receipt.comparison === "matches")
  const historical = recent.find(receipt => receipt.comparison === "different")
  if (exact && historical) return [exact, historical]
  const latest = exact ?? recent[0]
  return latest ? [latest] : []
}

export function WorkSetupEvidence({ receipts = [], unavailable }: {
  receipts?: readonly WorkspaceOfflineSetupReview[]; unavailable?: boolean
}) {
  const heading = useId()
  const visible = visibleReceipts(receipts)
  return <section className="review-check-group" aria-labelledby={heading}>
    <h3 id={heading}>Setup evidence</h3>
    {unavailable && <p className="connection-note">Retained setup evidence is unavailable.</p>}
    {visible.length ? <>
      <p className="connection-note">{visible.some(receipt => receipt.outcome === "passed")
        ? "Offline fixture in a disposable checker. Lifecycle hooks were skipped."
        : "Offline fixture profile for a disposable checker. Lifecycle hooks disabled."}</p>
      {visible.map(receipt => <SetupReceipt key={receipt.requestID} receipt={receipt} />)}
    </> : !unavailable && <p className="connection-note">No fixture setup evidence recorded.</p>}
  </section>
}
