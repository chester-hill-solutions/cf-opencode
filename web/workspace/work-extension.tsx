import { useState } from "react"
import { Button } from "@aboiteau/ui"
import type { WorkExtension } from "../../src/questions"
import { api, ApiError } from "../shared/api"
import { conversationPath } from "./work-data"

export interface ExtensionNotice {
  id: string
  message: string
  unconfirmed?: true
}

interface Props {
  request: WorkExtension
  conversation: string
  disabled: boolean
  begin(): boolean
  finish(notice: ExtensionNotice): void
}

function duration(ms: number) {
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000} sec`
}

export function WorkExtensionCard({ request, conversation, disabled, begin, finish }: Props) {
  const [saving, setSaving] = useState(false)
  const { minutes, status, turnID, id } = request
  const summary = {
    pending: `The agent requested ${minutes} more minutes. The limit has not changed.`,
    granted: `Granted ${minutes} more minutes of active time.`,
    declined: `Declined the ${minutes}-minute extension. The limit has not changed.`,
    unavailable: `The ${minutes}-minute request no longer fits the time limits.`,
  }

  async function decide(decision: "grant" | "decline") {
    if (disabled || !begin()) return
    setSaving(true)
    try {
      const path = `${conversationPath(conversation)}/questions/${encodeURIComponent(id)}`
      await api("", path, { body: { turnID, minutes, decision } })
      finish({ id, message: decision === "grant" ? `Granted ${minutes} more minutes in the preview.` : "Time extension declined." })
    } catch (error) {
      finish(error instanceof ApiError && [401, 403, 409].includes(error.status)
        ? { id, message: "This time request or your access changed. Check the current request." }
        : { id, unconfirmed: true, message: "Decision unconfirmed. Check the refreshed time request before trying again." })
    } finally { setSaving(false) }
  }

  return (
    <section className="question-card" aria-label="Time extension">
      <h4>Time extension · {status === "pending" ? "Pending" : "Preview"}</h4>
      <p>{summary[status]}</p>
      <p className="connection-note">
        Preview only: {duration(request.activeLimitMs)} active time, {duration(request.wallLimitMs)} total elapsed time.
        {" "}The turn won’t stop automatically. The spending limit stays the same.
      </p>
      {status === "pending" && (
        <div className="work-actions" aria-busy={saving}>
          <Button isDisabled={disabled || saving} onPress={() => void decide("grant")}>Grant {minutes} minutes</Button>
          <Button variant="outline" isDisabled={disabled || saving} onPress={() => void decide("decline")}>Decline extension</Button>
        </div>
      )}
    </section>
  )
}
