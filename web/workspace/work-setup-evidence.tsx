import { useId } from "react"
import { Status } from "@aboiteau/ui"
import type { WorkspaceOfflineSetupReview } from "../../src/workspace-offline-setup-report"
import type { WorkspaceProjectSetupReview } from "../../src/workspace-project-setup-report"
import { dateTime } from "./work-data"

type Receipt = WorkspaceOfflineSetupReview | WorkspaceProjectSetupReview

const setupGroups = {
  project: {
    title: "Project setup",
    passedScope: "Offline install from a sealed Bun cache in a disposable checker. Lifecycle hooks were skipped.",
    profileScope: "Offline project setup profile for a disposable checker. Lifecycle hooks disabled.",
    empty: "No project setup evidence recorded.",
    unavailable: "Retained project setup evidence is unavailable.",
  },
  fixture: {
    title: "Fixture setup",
    passedScope: "Offline fixture in a disposable checker. Lifecycle hooks were skipped.",
    profileScope: "Offline fixture profile for a disposable checker. Lifecycle hooks disabled.",
    empty: "No fixture setup evidence recorded.",
    unavailable: "Retained setup evidence is unavailable.",
  },
} as const

const outcomeLabel: Record<Receipt["outcome"], string> = {
  passed: "passed",
  failed: "failed",
  timeout: "timed out",
  cancelled: "cancelled",
  oom: "ran out of memory",
  collector_error: "collector error",
  not_run: "did not run",
  cleanup_unknown: "outcome unavailable",
}

function setupHeadline({ comparison, verified, outcome }: Receipt, title: string): string {
  if (outcome !== "passed" || verified) return `${title} ${outcomeLabel[outcome]}`
  return comparison === "different" ? `Past ${title.toLowerCase()} passed` : `${title} pass reported`
}

function revisionScope({ comparison, verified }: Receipt): string {
  if (comparison === "different") return "Historical receipt. The recorded revision differs from the observed commit or tree."
  if (comparison === "unknown") return "Observed head unavailable. This setup result is unverified for the current revision."
  return verified ? "Verified for the observed commit and tree." : "Matches the observed commit and tree. No verified setup success recorded."
}

const checkerScope: Record<WorkspaceOfflineSetupReview["checker"], string> = {
  matches: "",
  different: "The configured setup checker has changed.",
  unknown: "No qualified setup checker is configured.",
}

const approvalScope: Record<WorkspaceProjectSetupReview["approval"], string> = {
  matches: "",
  different: "The approved project setup profile has changed.",
  unknown: "No project setup approval is available.",
}

function cleanupStatus(receipt: Receipt): string {
  const { outcome, cleanupConfirmed } = receipt
  if (outcome === "not_run" && "profile" in receipt) return "No checker started"
  if (cleanupConfirmed) return "Cleanup confirmed"
  if (outcome === "not_run") return "Cleanup record unavailable"
  return "Cleanup could not be confirmed"
}

function FixtureSetupFacts({ setup }: Pick<WorkspaceOfflineSetupReview, "setup">) {
  return <>
    <div><dt>Setup profile</dt><dd><code>{setup.profile}</code></dd></div>
    <div><dt>Tool</dt><dd>{setup.tool.name} {setup.tool.version}</dd></div>
    <div><dt>{setup.manifest.path} SHA-256</dt><dd><code>{setup.manifest.sha256}</code></dd></div>
    <div><dt>{setup.lockfile.path} SHA-256</dt><dd><code>{setup.lockfile.sha256}</code></dd></div>
    <div><dt>Fixture artifact SHA-256</dt><dd><code>{setup.artifactSHA256}</code></dd></div>
  </>
}

function ProjectSetupFacts({ profile }: Pick<WorkspaceProjectSetupReview, "profile">) {
  return <>
    <div><dt>Recorded repository</dt><dd><code>{profile.repository}</code></dd></div>
    <div><dt>Registry</dt><dd><code>{profile.registry}</code></dd></div>
    <div><dt>Tool</dt><dd>{profile.tool.name} {profile.tool.version}</dd></div>
    <div><dt>package.json SHA-256</dt><dd><code>{profile.manifestSHA256}</code></dd></div>
    <div><dt>bun.lock SHA-256</dt><dd><code>{profile.lockfileSHA256}</code></dd></div>
    <div><dt>Sealed cache SHA-256</dt><dd><code>{profile.cache.sha256}</code></dd></div>
    <div><dt>Sealed cache bytes</dt><dd>{profile.cache.bytes.toLocaleString("en-CA")}</dd></div>
    <div><dt>Package inventory count</dt><dd>{profile.inventory.count}</dd></div>
    <div><dt>Package inventory SHA-256</dt><dd><code>{profile.inventory.sha256}</code></dd></div>
  </>
}

function receiptDetailsLabel(receipt: Receipt) {
  const historical = receipt.comparison === "different"
  if ("profile" in receipt) return historical ? "Historical project setup receipt details" : "Project setup receipt details"
  return historical ? "Historical receipt details" : "Receipt details"
}

function SetupReceiptDetails({ receipt }: { receipt: Receipt }) {
  return <details>
    <summary>{receiptDetailsLabel(receipt)}</summary>
    <dl className="review-facts mt-3">
      <div><dt>Recorded commit</dt><dd><code>{receipt.commit}</code></dd></div>
      <div><dt>Recorded tree</dt><dd><code>{receipt.tree}</code></dd></div>
      <div><dt>Checker image</dt><dd><code>{receipt.imageID}</code></dd></div>
      <div><dt>Checker platform</dt><dd>{receipt.platform}</dd></div>
      {"profile" in receipt ? <ProjectSetupFacts profile={receipt.profile} /> : <FixtureSetupFacts setup={receipt.setup} />}
      <div><dt>Finished</dt><dd>{dateTime(receipt.finishedAt)}</dd></div>
      <div><dt>Reported by authenticated collector</dt><dd>{dateTime(receipt.reportedAt)}</dd></div>
      {receipt.exitCode !== null && <div><dt>Exit code</dt><dd>{receipt.exitCode}</dd></div>}
    </dl>
  </details>
}

function SetupReceipt({ receipt, title }: { receipt: Receipt; title: string }) {
  const configuredScope = "approval" in receipt ? approvalScope[receipt.approval] : checkerScope[receipt.checker]
  return <div className="review-check">
    <div className="work-actions">
      <Status tone={receipt.verified && receipt.outcome === "passed" ? "success" : "neutral"}>{setupHeadline(receipt, title)}</Status>
      <span>{cleanupStatus(receipt)}</span>
    </div>
    <p className="connection-note">{revisionScope(receipt)} {configuredScope}</p>
    <SetupReceiptDetails receipt={receipt} />
  </div>
}

function visibleReceipts(receipts: readonly Receipt[]) {
  const recent = [...receipts].sort((a, b) => b.finishedAt - a.finishedAt || b.reportedAt - a.reportedAt)
  const exact = recent.find(receipt => receipt.comparison === "matches")
  const historical = recent.find(receipt => receipt.comparison === "different")
  if (exact && historical) return [exact, historical]
  const latest = exact ?? recent[0]
  return latest ? [latest] : []
}

function SetupEvidenceGroup({ kind, receipts = [], unavailable }: {
  kind: keyof typeof setupGroups; receipts?: readonly Receipt[]; unavailable?: boolean
}) {
  const heading = useId()
  const group = setupGroups[kind]
  const visible = visibleReceipts(receipts)
  return <section className="mt-3" aria-labelledby={heading}>
    <h4 id={heading} className="font-semibold">{group.title}</h4>
    {unavailable && <p className="connection-note">{group.unavailable}</p>}
    {visible.length ? <>
      <p className="connection-note">{visible.some(receipt => receipt.outcome === "passed")
        ? group.passedScope : group.profileScope}</p>
      {visible.map(receipt => <SetupReceipt key={receipt.requestID} receipt={receipt} title={group.title} />)}
    </> : !unavailable && <p className="connection-note">{group.empty}</p>}
  </section>
}

export function WorkSetupEvidence({ receipts, unavailable, projectReceipts, projectUnavailable }: {
  receipts?: readonly WorkspaceOfflineSetupReview[]; unavailable?: boolean
  projectReceipts?: readonly WorkspaceProjectSetupReview[]; projectUnavailable?: boolean
}) {
  const heading = useId()
  return <section className="review-check-group" aria-labelledby={heading}>
    <h3 id={heading}>Setup evidence</h3>
    <SetupEvidenceGroup kind="project" receipts={projectReceipts} unavailable={projectUnavailable} />
    <SetupEvidenceGroup kind="fixture" receipts={receipts} unavailable={unavailable} />
  </section>
}
