import { useState } from "react"
import { Field, FieldDescription, FieldLabel, Input, Status } from "@aboiteau/ui"
import type { SettingsState } from "./use-settings"
import { previewHost } from "./internet-draft"

function Outcome({ result }: { result: ReturnType<typeof previewHost> }) {
  switch (result) {
    case "allowed": return <Status tone="success">Allowed by draft</Status>
    case "blocked": return <Status tone="warning">Blocked by draft</Status>
    case "invalid-policy": return <>Fix the host patterns to test this destination.</>
    case "invalid-host": return <>Enter a hostname such as api.example.com without a scheme, port or path.</>
    default: return null
  }
}

export function DestinationTest({ state }: { state: SettingsState }) {
  const [host, setHost] = useState("")
  const result = previewHost(state.draft, host, state.saved?.internetBounds)
  return (
    <div className="destination-test">
      <Field>
        <FieldLabel htmlFor="internet-destination">Test a destination</FieldLabel>
        <Input id="internet-destination" type="text" autoCorrect="off" spellCheck={false} autoCapitalize="none" autoComplete="off"
          maxLength={253} placeholder="api.example.com" value={host} aria-describedby="destination-note destination-result"
          onChange={event => setHost(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault() }} />
        <FieldDescription id="destination-note">
          Checks this draft and operator rules locally. No request goes to the destination.
        </FieldDescription>
      </Field>
      <div role="status" id="destination-result" aria-atomic="true"><Outcome result={result} /></div>
    </div>
  )
}
