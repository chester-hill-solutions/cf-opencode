import { useState } from "react"
import { Button, Field, FieldLabel, Input, SecretInput } from "@aboiteau/ui"
import type { AutomationRun, AutomationWebhook } from "../../src/workspace-automation"
import { workTurnPath } from "../shared/contracts/work-turn-link"
import { executionLabel, reasonText } from "../workspace/automation-settings"
import { dateTime } from "../workspace/work-data"
import type { Schedule } from "./automation-data"
import { hookURL } from "./webhook-data"

function Copy({ value, label }: { value: string; label: string }) {
  const [notice, setNotice] = useState("")
  async function copy() {
    try { await navigator.clipboard.writeText(value); setNotice("Copied.") }
    catch { setNotice("Select the text and copy it manually.") }
  }
  return <div className="agent-automation-actions">
    <Button size="sm" variant="outline" onPress={() => void copy()}>{label}</Button>
    <span role="status">{notice}</span>
  </div>
}

export function HookEndpoint({ hook }: { hook: AutomationWebhook }) {
  const url = hookURL(hook.path, window.location.origin)
  return <>
    <Field>
      <FieldLabel htmlFor="hook-endpoint">Webhook URL</FieldLabel>
      <Input id="hook-endpoint" value={url} readOnly onFocus={event => event.target.select()} />
    </Field>
    <Copy label="Copy URL" value={url} />
    <details>
      <summary>How to sign a delivery</summary>
      <p>Send a JSON POST up to 64 KiB with <code>event</code> set to <code>{hook.event}</code>.
        Allow up to 30 authenticated requests per minute.</p>
      <ul>
        <li><code>X-Aboiteau-Timestamp</code> · Unix seconds within five minutes.</li>
        <li><code>X-Aboiteau-Delivery</code> · Use a fresh ID for each new event.
          Use 1–128 letters, digits, periods, underscores, colons or hyphens.</li>
        <li><code>X-Aboiteau-Signature</code> · <code>sha256=</code> followed by the hexadecimal HMAC-SHA256 digest.
          Use the signing secret as a UTF-8 key and sign <code>timestamp.deliveryID.rawBody</code>, including the periods and exact request bytes.</li>
      </ul>
      <p>For retries, keep the same ID and exact body. Sign again with a fresh timestamp.
        Duplicate protection lasts at least seven days and continues while the run is on record.</p>
    </details>
  </>
}

export function HookSecret({ value, clear }: { value: string; clear(): void }) {
  const [shown, setShown] = useState(false)
  return <div className="agent-automation-edit">
    <p role="status">Save this signing secret now. You can’t retrieve it again. Store it securely on the sender.</p>
    <Field>
      <FieldLabel htmlFor="hook-secret">One-time signing secret</FieldLabel>
      {shown
        ? <Input id="hook-secret" readOnly autoComplete="off" spellCheck={false} value={value} onFocus={event => event.target.select()} />
        : <SecretInput id="hook-secret" readOnly value={value} />}
    </Field>
    <div className="agent-automation-actions">
      <Button size="sm" variant="outline" onPress={() => setShown(!shown)}>{shown ? "Hide secret" : "Reveal secret"}</Button>
      <Copy label="Copy secret" value={value} />
      <Button size="sm" onPress={clear}>Clear secret</Button>
    </div>
  </div>
}

function Delivery({ run, conversation }: { run: AutomationRun; conversation: string }) {
  const turn = run.turnID && run.turnHistoryPath && workTurnPath(conversation, run.turnID)
  const outcome = run.status === "queued" ? "Accepted" : run.status === "skipped" ? "Skipped" : "Blocked"
  return <li>
    {dateTime(run.at)} · {outcome} · {executionLabel(run) ?? (run.reason ? reasonText(run) : "Queued")}
    {!!run.webhookDuplicates && <p>Duplicates ignored · {run.webhookDuplicates}
      {run.webhookLastDuplicateAt && <> · Last retry {dateTime(run.webhookLastDuplicateAt)}</>}</p>}
    {turn && <p><a href={turn}>Open turn in Work</a></p>}
  </li>
}

export function HookHistory({ item }: { item: Schedule }) {
  const runs = item.status.runs.filter(run => run.trigger === "webhook")
  return <>
    <h5>Recent webhook deliveries</h5>
    {!runs.length && <p>No webhook deliveries recorded.</p>}
    <ul>{runs.map(run => <Delivery key={run.runID} run={run} conversation={item.conversation} />)}</ul>
  </>
}
