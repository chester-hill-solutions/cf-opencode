/**
 * Pure formatters for the `!model` and `!sessions` commands.
 *
 * Kept out of the entrypoint so the output shape and the index-or-id
 * resolution can be unit-tested without booting Slack or OpenCode. Every
 * formatter and parser delegates to blood/backend/slack_command_format.blood.
 */
import { backend } from "./blood/backend.js"

export interface ModelSummary {
  providerID: string
  id: string
  name?: string
  status?: string
  enabled?: boolean
  type?: string
}

export interface SessionSummary {
  id: string
  title?: string
  time?: { updated?: number }
  model?: { providerID: string; id: string; variant?: string }
}

/** `provider/model`, optionally with `#variant`. */
export function modelRef(model: { providerID: string; id: string; variant?: string }): string {
  return backend.slackModelRef(model)
}

/**
 * Strip the quoting people paste around ids and refs — the bot prints them as
 * `` `ses_…` ``, so they come back with backticks, and mobile keyboards add
 * quotes or a trailing period.
 */
export function cleanArg(raw: string): string {
  return backend.slackCleanArg(raw)
}

/**
 * Close matches for a model ref that does not exist, so `!model` can say
 * "did you mean" instead of surfacing a provider 404.
 */
export function modelSuggestions(models: ModelSummary[], ref: string, limit = 3): string[] {
  return backend.slackModelSuggestions(models, ref, limit)
}

/** "just now", "5m ago", "3h ago", "2d ago", or "" when the time is unknown. */
export function relativeTime(timestamp: number | undefined, now: number): string {
  return backend.slackRelativeTime(timestamp, now)
}

/**
 * Render the model switcher.
 *
 * Lists enabled models only, with the current one marked, and says how many
 * were left out rather than dumping a hundred lines into a thread.
 */
export function formatModelList(
  models: ModelSummary[],
  options: { current?: string; limit?: number } = {},
): string {
  return backend.slackFormatModelList(models, options)
}

export interface SlackCommand {
  name: string
  args: string
}

/** Parse a leading bang command; unknown names are retained for safe rejection. */
export function parseSlackCommand(text: string): SlackCommand | undefined {
  const command = backend.slackParseCommand(text)
  return command.valid ? { name: command.name, args: command.args } : undefined
}

/** Render the session switcher. Numbering matches what {@link resolveSessionChoice} accepts. */
export function formatSessionList(
  sessions: SessionSummary[],
  options: { now?: number; limit?: number; current?: string } = {},
): string {
  return backend.slackFormatSessionList(sessions, options)
}

export type SessionChoice =
  | { kind: "session"; session: SessionSummary }
  | { kind: "error"; message: string }

/** Accept a 1-based number from the rendered list, a full id, or an unambiguous id prefix. */
export function resolveSessionChoice(sessions: SessionSummary[], arg: string): SessionChoice {
  const choice = backend.slackResolveSessionChoice(sessions, arg)
  if (choice.kind === "session") {
    const session = sessions[choice.index]
    if (session !== undefined) return { kind: "session", session }
  }
  return { kind: "error", message: choice.message }
}
