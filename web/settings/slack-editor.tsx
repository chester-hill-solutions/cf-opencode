import { useRef, useState } from "react"
import { Button, Checkbox, Field, FieldDescription, FieldError, FieldLabel, Input } from "@aboiteau/ui"
import type { SlackPolicy } from "../../src/slack-policy"
import type { EditableView } from "./slack-draft"

type Props = {
  view: EditableView
  draft: SlackPolicy
  update(next: SlackPolicy): void
  disabled: boolean
  onPendingMemberChange?(pending: boolean): void
}

const choices = [
  ["members", "All eligible members", "Anyone who meets the Slack and operator requirements."],
  ["selected", "Selected members", "Only eligible people whose Slack IDs you add below."],
  ["disabled", "Off", "Block new work and responses from Slack."],
] as const

function AccessMode({ draft, update, disabled, onPendingMemberChange }: Props) {
  return (
    <fieldset className="slack-modes" disabled={disabled}>
      <legend>Who can send work and respond to requests?</legend>
      <div>
        {choices.map(([mode, title, detail]) => (
          <label key={mode} htmlFor={"slack-mode-" + mode}>
            <input id={"slack-mode-" + mode} name="slack-access-mode" value={mode} type="radio"
              aria-label={title} aria-describedby={"slack-mode-hint-" + mode}
              checked={draft.mode === mode} onChange={() => {
                onPendingMemberChange?.(false)
                update({ ...draft, mode })
              }} />
            <span><strong>{title}</strong><small id={"slack-mode-hint-" + mode}>{detail}</small></span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function parseMember(value: string) {
  const text = value.trim()
  const id = /^<@([UW][A-Z0-9]{1,31})>$/.exec(text)?.[1] ?? text
  return /^[UW][A-Z0-9]{1,31}$/.test(id) ? id : undefined
}

function Members({ draft, update, disabled, onPendingMemberChange }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [text, setText] = useState("")
  const [issue, setIssue] = useState("")
  const { userIDs } = draft

  function add() {
    const id = parseMember(text)
    if (!id) return setIssue("Enter a Slack member ID starting with U or W, or paste a Slack mention.")
    if (userIDs.includes(id)) return setIssue("This member is already selected.")
    if (userIDs.length >= 100) return setIssue("Remove a member before adding another. The limit is 100.")
    update({ ...draft, userIDs: [...userIDs, id] })
    onPendingMemberChange?.(false)
    setText("")
    setIssue("")
    input.current?.focus()
  }

  function remove(id: string) {
    update({ ...draft, userIDs: userIDs.filter(item => item !== id) })
    setIssue("")
    input.current?.focus()
  }

  return (
    <div className="slack-members">
      <div className="slack-add">
        <Field>
          <FieldLabel htmlFor="slack-member">Slack member ID</FieldLabel>
          <Input id="slack-member" ref={input} value={text} placeholder="U0123ABC" disabled={disabled}
            autoComplete="off" autoCapitalize="none" spellCheck={false}
            aria-invalid={!!issue} aria-describedby={issue ? "slack-member-tip slack-member-error" : "slack-member-tip"}
            onChange={event => {
              setText(event.target.value)
              onPendingMemberChange?.(!!event.target.value.trim())
              setIssue("")
            }}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault()
                add()
              }
            }} />
        </Field>
        <Button type="button" size="sm" variant="outline" isDisabled={disabled} onPress={add}>Add member</Button>
      </div>
      <FieldDescription id="slack-member-tip">
        Copy the member ID from a Slack profile. Press Enter to add it. Adding an ID doesn’t grant workspace access.
      </FieldDescription>
      {issue && <FieldError role="alert" id="slack-member-error">{issue}</FieldError>}
      <p role="status">{userIDs.length} of 100 members selected</p>
      <ul aria-label="Selected Slack members">
        {userIDs.map(id => (
          <li key={id}>
            <code>{id}</code>
            <Button type="button" size="sm" variant="ghost" aria-label={"Remove " + id}
              isDisabled={disabled} onPress={() => remove(id)}>Remove</Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function ChannelList({ view, draft, update, disabled, dm }: Props & { dm: boolean }) {
  const { channelIDs } = draft
  const options = view.channels.filter(item => item.dm === dm)
  if (!options.length) {
    return <p>{dm ? "No direct messages are linked to this agent." : "No Slack channels are linked to this agent."}</p>
  }
  function toggle(id: string, selected: boolean) {
    const ids = selected ? [...channelIDs, id] : channelIDs.filter(item => item !== id)
    update({ ...draft, channelIDs: ids })
  }
  return (
    <ul className="slack-channel-list" aria-label={dm ? "Linked direct messages" : "Linked Slack channels"}>
      {options.map(({ id, allowed }) => {
        const selected = channelIDs.includes(id)
        const restricted = !allowed || !view.teamAllowed
        const locked = !selected && (restricted || channelIDs.length >= 100)
        return (
          <li key={id}>
            <Checkbox aria-label={id} isSelected={selected} isDisabled={disabled || locked}
              onChange={next => toggle(id, next)}>
              <span><code>{id}</code>{restricted && <small>Blocked by operator</small>}</span>
            </Checkbox>
          </li>
        )
      })}
    </ul>
  )
}

function Conversations(props: Props) {
  const { view, draft, update, disabled } = props
  const dms = view.channels.filter(channel => channel.dm)
  function allowDMs(enabled: boolean) {
    const ids = draft.channelIDs.filter(id => !dms.some(channel => channel.id === id))
    update({ ...draft, allowDMs: enabled, channelIDs: enabled ? draft.channelIDs : ids })
  }
  return (
    <fieldset className="slack-conversations" disabled={disabled}>
      <legend>Where can they use the agent?</legend>
      <p>Choose linked conversations by Slack ID. Membership checks still apply.</p>
      <p role="status">{draft.channelIDs.length} of 100 conversations selected</p>
      <ChannelList {...props} dm={false} />
      <Checkbox isSelected={draft.allowDMs} isDisabled={disabled || !dms.length} onChange={allowDMs}
        aria-describedby="slack-dm-note">Allow direct messages</Checkbox>
      <p id="slack-dm-note">
        {dms.length ? "Choose each linked direct message separately. Turning this off clears those selections."
          : "No direct messages are linked to this agent."}
      </p>
      {draft.allowDMs && dms.length > 0 && <ChannelList {...props} dm />}
    </fieldset>
  )
}

export function SlackEditor(props: Props) {
  const { draft } = props
  return (
    <div className="slack-editor">
      <AccessMode {...props} />
      {draft.mode === "selected" && <Members {...props} />}
      {draft.mode !== "disabled" && <Conversations {...props} />}
    </div>
  )
}
