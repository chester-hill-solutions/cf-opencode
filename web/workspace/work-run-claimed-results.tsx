import { useEffect, useId, useState } from "react"
import { LinkButton } from "@aboiteau/ui"
import { scopeKey } from "../shared/agent-scope"
import { useSession } from "../shared/session"
import { dateTime } from "./work-data"
import { readClaimedWorkResults, workRunResultLink, type ClaimedWorkResult } from "./work-run-claim-data"

function ClaimedWorkResultsList() {
  const heading = useId()
  const [results, setResults] = useState<ClaimedWorkResult[]>([])

  /**
   * @effect Discover claimed Work results for the signed-in Workspace session.
   * @effect-deps none
   * @effect-side-effects Read bounded account metadata and cancel when that session is removed.
   * @effect-why-not-loader The signed-in session is loaded by the browser Workspace.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readClaimedWorkResults(controller.signal).then(
      (items) => { if (!controller.signal.aborted) setResults(items) },
      () => { /* This optional section has no items to show if it cannot be read. */ },
    )
    return () => controller.abort()
  }, [])

  if (!results.length) return null
  return <section className="overview-section" aria-labelledby={heading}>
    <div className="overview-section-heading"><h2 id={heading}>Claimed Work results</h2></div>
    <ul className="conversation-list">
      {results.map(({ id, finishedAt, claimedAt }) => <li key={id}>
        <div>
          <p>Work completed {dateTime(finishedAt)}</p>
          <span>Claimed {dateTime(claimedAt)}</span>
        </div>
        <LinkButton variant="outline" href={workRunResultLink(id)}
          aria-label={`Open result from ${dateTime(finishedAt)}`}>Open result</LinkButton>
      </li>)}
    </ul>
  </section>
}

export function ClaimedWorkResults() {
  const session = useSession()
  return session.status === "signed-in"
    ? <ClaimedWorkResultsList key={scopeKey(session.session)} />
    : null
}
