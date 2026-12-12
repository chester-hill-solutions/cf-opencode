import { useEffect, useRef, useState } from "react"
import { Button, Status } from "@aboiteau/ui"
import type { WorkspacePreflight } from "../../src/workspace-preflight"
import type { WorkspaceRepositoryBinding } from "../../src/workspace-repository"
import { ApiError } from "../shared/api"
import { dateTime, readWorkspacePreflight } from "./work-data"

export type ReadinessFailure = "cold" | "error"

export function readinessFailure(cause: unknown): ReadinessFailure {
  if (cause instanceof ApiError && cause.status === 409 && cause.details && typeof cause.details === "object" &&
    "code" in cause.details && cause.details.code === "WORKSPACE_NOT_RUNNING") return "cold"
  return "error"
}

function repositoryKind(report: WorkspacePreflight) {
  if (report.repository.kind === "git") return "Git checkout observed"
  if (report.repository.kind === "none") return "No Git checkout observed"
  return "Repository details unavailable"
}

function selectedBindingMismatch(binding: WorkspaceRepositoryBinding | null | undefined, report: WorkspacePreflight) {
  if (!binding) return undefined
  if (report.repository.kind === "none") {
    return "A repository is selected, but no Git checkout was observed. Review the workspace before continuing."
  }
  if (report.repository.kind === "git" && report.repository.branch && report.repository.branch !== binding.workingBranch) {
    return "The observed branch differs from the selected working branch. Review the workspace before continuing."
  }
  return undefined
}

function RepositoryFacts({ report }: { report: WorkspacePreflight }) {
  return <dl className="inspection-grid">
    <div><dt>Checkout</dt><dd>{repositoryKind(report)}</dd></div>
    <div><dt>Branch</dt><dd>{report.repository.branch ?? "Not reported"}</dd></div>
    <div><dt>HEAD</dt><dd>{report.repository.head ? <code>{report.repository.head}</code> : "Not reported"}</dd></div>
    <div><dt>Working tree</dt><dd>{report.repository.dirty === null ? "Not reported" : report.repository.dirty ? "Uncommitted changes observed" : "No uncommitted changes observed"}</dd></div>
  </dl>
}

function ProjectFacts({ report }: { report: WorkspacePreflight }) {
  const { project } = report
  return <>
    <h4>Project setup</h4>
    <dl className="inspection-grid">
      <div><dt>Package manager</dt><dd>{project.packageManager ?? "Not detected"}</dd></div>
      <div><dt>Dependencies</dt><dd>{project.dependencies}</dd></div>
      <div><dt>Manifests</dt><dd>{project.manifests.length ? project.manifests.join(", ") : "None detected"}</dd></div>
      <div><dt>Scripts</dt><dd>{project.scripts.length ? project.scripts.join(", ") : "None detected"}</dd></div>
      <div><dt>Guidance files</dt><dd>{project.guidance.length ? project.guidance.join(", ") : "None detected"}</dd></div>
    </dl>
  </>
}

function Findings({ report }: { report: WorkspacePreflight }) {
  if (!report.findings.length) return <p>No setup blockers were reported. Verification is still pending.</p>
  return <div>
    <h4>Findings</h4>
    <ul>{report.findings.map((finding, index) => <li key={`${finding.code}:${index}`}>
      <strong>{finding.severity === "blocker" ? "Blocker" : finding.severity === "warning" ? "Review" : "Info"}:</strong> {finding.message}
    </li>)}</ul>
  </div>
}

function Suggestions({ report }: { report: WorkspacePreflight }) {
  if (!report.suggestions.length) return null
  return <div>
    <h4>Suggested commands · not run</h4>
    <ul>{report.suggestions.map(({ purpose, argv }, index) => <li key={`${purpose}:${index}`}>
      {purpose === "setup" ? "Setup suggestion" : "Check suggestion"}: <code>{argv.join(" ")}</code>
    </li>)}</ul>
  </div>
}

function RepositorySelection({ binding }: { binding?: WorkspaceRepositoryBinding | null }) {
  if (binding === null) return <p className="connection-note">
    No repository override. New workspaces use the default in <a href="/settings/#repository">Settings</a> if one is set.
  </p>
  if (binding) return <p className="connection-note">Selected repository: {binding.repository} · {binding.workingBranch}.</p>
  return <p className="connection-note">Repository selection has not been verified.</p>
}

function inspectionStatus(report: WorkspacePreflight | undefined, failure: ReadinessFailure | undefined, pending: boolean, inspectedAt: number | undefined) {
  if (pending) return { label: "Inspecting workspace…", tone: "busy" as const }
  if (failure && report && inspectedAt) return { label: `Refresh failed. Showing the previous inspection from ${dateTime(inspectedAt)}.`, tone: "warning" as const }
  if (failure === "cold") return { label: "Workspace is not running; no inspection is available.", tone: "warning" as const }
  if (failure) return { label: "Inspection could not be completed.", tone: "error" as const }
  if (report?.status === "blocked") return { label: "Inspection found blockers.", tone: "error" as const }
  if (report) return { label: "Inspection complete. Verification is needed.", tone: "warning" as const }
  return { label: "Not inspected.", tone: "neutral" as const }
}

function InspectionStatus(props: { report?: WorkspacePreflight; failure?: ReadinessFailure; pending: boolean; inspectedAt?: number }) {
  const status = inspectionStatus(props.report, props.failure, props.pending, props.inspectedAt)
  return <p className="workspace-readiness-status" role="status" aria-live="polite"><Status tone={status.tone}>{status.label}</Status></p>
}

function InspectionFailure({ failure }: { failure?: ReadinessFailure }) {
  return <>
    {failure === "cold" && <p className="connection-note">Inspection did not start the workspace. Start it from its conversation, then inspect again. If a checkpoint is available, use Restore in Review.</p>}
    {failure === "error" && <p className="field-error">Couldn’t inspect workspace. Try again.</p>}
  </>
}

function InspectionSummary({ report, binding }: { report: WorkspacePreflight; binding?: WorkspaceRepositoryBinding | null }) {
  const mismatch = selectedBindingMismatch(binding, report)
  const finding = report.findings.find(item => item.severity === "blocker") ?? report.findings[0]
  if (mismatch) return <p className="connection-note">{mismatch}</p>
  if (finding) return <p className="connection-note"><strong>{finding.severity === "blocker" ? "Blocker" : finding.severity === "warning" ? "Review" : "Info"}:</strong> {finding.message}</p>
  return <p className="connection-note">No setup blockers were reported. Verification is still pending.</p>
}

function InspectionDetails({ report }: { report: WorkspacePreflight }) {
  return <details className="workspace-review">
    <summary>Inspection details</summary>
    <div className="review-body">
      <Findings report={report} />
      <Suggestions report={report} />
      <RepositoryFacts report={report} />
      <h4>Available tools</h4>
      {report.tools.length ? <ul>{report.tools.map(tool => <li key={tool.name}>{tool.name}: {tool.available ? "available" : "not available"}</li>)}</ul> : <p>No tools were reported.</p>}
      <ProjectFacts report={report} />
    </div>
  </details>
}

export function WorkReadiness({ token, conversation, binding }: {
  token: string
  conversation: string
  binding?: WorkspaceRepositoryBinding | null
}) {
  const [report, setReport] = useState<WorkspacePreflight>()
  const [failure, setFailure] = useState<ReadinessFailure>()
  const [inspectedAt, setInspectedAt] = useState<number>()
  const [pending, setPending] = useState(false)
  const request = useRef<AbortController | undefined>(undefined)
  const inspecting = useRef(false)

  /**
   * @effect Abort explicit readiness inspection when this conversation panel closes.
   * @effect-deps none
   * @effect-side-effects Cancels only the in-flight GET request.
   * @effect-why-not-loader Inspection begins only when the user presses the explicit button.
   */
  useEffect(() => () => request.current?.abort(), [])

  async function inspect() {
    if (inspecting.current) return
    inspecting.current = true
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setFailure(undefined)
    try {
      const value = await readWorkspacePreflight(token, conversation, controller.signal)
      if (!controller.signal.aborted) {
        setReport(value)
        setInspectedAt(Date.now())
      }
    } catch (cause) {
      if (!controller.signal.aborted) setFailure(readinessFailure(cause))
    } finally {
      if (!controller.signal.aborted) {
        inspecting.current = false
        setPending(false)
      }
    }
  }

  return <section className="workspace-readiness" aria-labelledby="workspace-readiness-heading">
    <div className="work-actions">
      <h3 id="workspace-readiness-heading">Workspace readiness</h3>
      <Button variant="outline" isPending={pending} onPress={inspect}>{pending ? "Inspecting…" : "Inspect workspace"}</Button>
    </div>
    <InspectionStatus report={report} failure={failure} pending={pending} inspectedAt={inspectedAt} />
    <p className="connection-note">Inspection only reads an already running workspace. It does not start it, install dependencies, or run commands.</p>
    <p className="workspace-readiness-status"><strong>Setup and checks have not run as part of this inspection.</strong></p>
    <RepositorySelection binding={binding} />
    <InspectionFailure failure={failure} />
    {report && <>
      {inspectedAt && <p className="connection-note">Inspected {dateTime(inspectedAt)}</p>}
      <InspectionSummary report={report} binding={binding} />
      <InspectionDetails report={report} />
    </>}
  </section>
}
