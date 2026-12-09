import { useEffect, useReducer, useRef } from "react"
import { Button } from "@aboiteau/ui"
import type { SlackAutomationDestination, SlackDestinationExpectation } from "../../src/slack-automation-destination-contract"
import type { AutomationStatus } from "../../src/workspace-automation"
import { errorMessage, verifySlackDestination } from "./work-data"

type Connection = { token: string; conversation: string }
type Verification = { state: "idle" | "checking" | "verified" } | { state: "error"; message: string }

type CheckEvent = { type: "start" } | { type: "confirmed" } | { type: "failed"; message: string }

function checkReducer(_current: Verification, event: CheckEvent): Verification {
  if (event.type === "start") return { state: "checking" }
  if (event.type === "confirmed") return { state: "verified" }
  return { state: "error", message: event.message }
}

function DestinationCheck({ token, conversation, destination, expected }: Connection & {
  destination: SlackAutomationDestination
  expected: SlackDestinationExpectation
}) {
  const [result, dispatch] = useReducer(checkReducer, { state: "idle" })
  const pending = useRef<AbortController | null>(null)
  /**
   * @effect Cancel verification when its exact scope, target or revision is unmounted.
   * @effect-deps none
   * @effect-side-effects Aborts the outstanding metadata check on cleanup.
   * @effect-why-not-loader Verification is explicitly initiated by the operator.
   */
  useEffect(() => () => pending.current?.abort(), [])

  async function verify() {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    dispatch({ type: "start" })
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)])
      const reply = await verifySlackDestination(token, conversation, expected, signal)
      if (reply.destination.url !== destination.url) throw new Error("The Slack destination changed. Refresh and try again.")
      if (!request.signal.aborted) dispatch({ type: "confirmed" })
    } catch (cause) {
      if (!request.signal.aborted) {
        const message = cause instanceof DOMException && cause.name === "TimeoutError"
          ? "Slack couldn’t verify this thread. Try again."
          : errorMessage(cause)
        dispatch({ type: "failed", message })
      }
    } finally { pending.current = null }
  }

  return <section className="automation-history" aria-label="Slack destination">
    <h3 className="m-0 text-sm font-semibold">Slack destination</h3>
    <p className="connection-note">{destination.workspaceHost} · Channel {destination.channelID} · Thread {destination.rootTs}</p>
    <div className="work-actions">
      <Button variant="outline" isPending={result.state === "checking"} onPress={() => void verify()}>
        Verify thread
      </Button>
      {result.state === "verified" && <a href={destination.url} target="_blank" rel="noopener noreferrer">Open verified thread</a>}
    </div>
    <p role="status" aria-atomic="true" className={result.state === "error" ? "field-error" : "connection-note"}>
      {result.state === "verified" ? "Thread verified. No Slack message was sent. Choose Slack delivery when saving the schedule to post run results here." :
        result.state === "error" ? result.message : result.state === "checking" ? "Checking Slack…" : "Check the configured Slack thread link."}
    </p>
  </section>
}

export function WorkSlackDestination({ token, conversation, status }: Connection & { status: AutomationStatus }) {
  if (!status.slackDestination || !status.scope) return null
  const expected: SlackDestinationExpectation = {
    expectedProfileID: status.scope.profileID,
    expectedBindingID: status.scope.bindingID,
    expectedRuleID: status.rule?.ruleID ?? null,
    expectedRevision: status.rule?.revision ?? null,
    expectedDestinationURL: status.slackDestination.url,
  }
  return <DestinationCheck key={JSON.stringify([conversation, expected])} token={token} conversation={conversation}
    destination={status.slackDestination} expected={expected} />
}
