import { mrkdwnEscape } from "./adapters/slack"
import {
  formatSessionList,
  parseSlackCommand,
  type ModelSummary,
  type SessionSummary,
} from "./slack-command-format"
import type { Form, FormAnswer } from "./slack-forms"
import type { MemoryEntry, MemoryScope, MemorySelection } from "./memory"
import type { TurnObservation } from "./turn-observation"
import type { WorkExtension } from "./questions"
import type { SettlementStatus, TurnRetryStatus, WorkAttention, WorkProgress } from "./work-progress"
import { handleSlackWorkspaceCommand, readSlackWorkspaceProfile, type SlackWorkspaceCommandServices } from "./slack-workspace-commands"
import { slackWorkspaceReview } from "./slack-workspace-review"
import type { CheckpointFailure, SourceRestoreFailureValue } from "./workspace-source-checkpoint"
import { slackCommandsBackend } from "./blood/api-slack-commands"
import { policyBackend } from "./blood/api-policy"

export interface SlackTurnObservation extends TurnObservation {
  extension?: Pick<WorkExtension, "minutes" | "status">
  waitingFor?: "question" | "approval"
  stopVerified?: boolean
}

export interface SlackCommandServices {
  getState(): Promise<{
    sessionID?: string
    phase?: string
    modelOverride?: string
    lastTurnError?: string
    settlementError?: string
    workspaceRepository?: unknown
    queue?: Array<{ id?: string; text: string; enqueuedAt?: number }>
    turnObservation?: SlackTurnObservation
    lastProgress?: WorkProgress | null
    attention?: WorkAttention | null
    settlement?: SettlementStatus | null
    retry?: TurnRetryStatus | null
    sourceCheckpoint?: { capturedAt: number; base: string; bytes?: number } | null
    sourceRestoreFailure?: SourceRestoreFailureValue
    sourceCheckpointFailure?: CheckpointFailure | null
    workspaceCheckpointFailure?: CheckpointFailure | null
    checkpointPending?: boolean
  }>
  /**
   * Whether a code runtime is already warm. Commands must read this rather than
   * call a runtime-backed service to find out: asking is free, starting is not.
   */
  runtime(): { warm: boolean }
  getDefaultModel(): Promise<string>
  getModels(): Promise<ModelSummary[]>
  getSession(id: string): Promise<SessionSummary & { parentID?: string; location?: { directory?: string } }>
  listSessions(): Promise<Array<SessionSummary & { parentID?: string; location?: { directory?: string } }>>
  switchModel(ref: string): Promise<void>
  selectSession(id: string): Promise<void>
  newSession(): Promise<void>
  steer(text: string): Promise<string>
  stop(followUp?: string): Promise<string | undefined>
  leave(): Promise<string>
  listForms(sessionID: string): Promise<Form[]>
  answerForm(sessionID: string, formID: string, answer: FormAnswer): Promise<void>
  cancelForm(sessionID: string, formID: string): Promise<void>
  usageText(): Promise<string>
  /** Team and user memory; absent when the harness has no store wired. */
  memory?: {
    /** Only a one-to-one DM with an identified sender permits personal notes. */
    personal?: boolean
    context(): Promise<{ team: MemoryEntry[]; user: MemoryEntry[] }>
    remember(scope: MemoryScope, text: string): Promise<MemoryResult>
    forget(selection: MemorySelection): Promise<MemoryResult>
  }
  reply(text: string): Promise<void>
  setupUrl: string
  workspace?: SlackWorkspaceCommandServices
}

type Reply = (message: string) => Promise<void>
type ConversationState = Awaited<ReturnType<SlackCommandServices["getState"]>>
type MemoryResult = { ok: true; entry: MemoryEntry } | { ok: false; error: string }
type SessionDetail = Awaited<ReturnType<SlackCommandServices["getSession"]>>
type SessionRow = SessionSummary & { parentID?: string; location?: { directory?: string } }

const SESSION_LIMIT = 10

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function savedModel(services: SlackCommandServices): Promise<string | undefined> {
  return services.getDefaultModel().catch(() => undefined)
}

async function activeModel(state: ConversationState, services: SlackCommandServices): Promise<string | undefined> {
  let session: SessionDetail | undefined
  if (state.sessionID) session = await services.getSession(state.sessionID).catch(() => undefined)
  const plan = slackCommandsBackend.slackCommandActiveModel({
    sessionID: state.sessionID ?? null,
    session: session ?? null,
    modelOverride: state.modelOverride ?? null,
  })
  if (plan.source === "session" || plan.source === "override") return plan.model
  return savedModel(services)
}

async function replyModel(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const state = await services.getState()
  const warm = services.runtime().warm
  if (!warm) {
    const preference = slackCommandsBackend.slackCommandPreferredModel(state.modelOverride ?? null)
    const current = preference.useDefault ? await savedModel(services) : preference.model
    await reply(slackCommandsBackend.slackCommandModelColdReply(current ?? null))
    return
  }
  let models: unknown = []
  let failed = false
  try {
    models = await services.getModels()
  } catch {
    failed = true
  }
  const catalogue = slackCommandsBackend.slackCommandModelsPlan({ failed, models })
  if (!catalogue.ok) {
    await reply(catalogue.reply)
    return
  }
  const current = await activeModel(state, services)
  const view = slackCommandsBackend.slackCommandModelView({ models: catalogue.models, args, current: current ?? null })
  if (view.action === "switch") {
    await services.switchModel(view.ref)
    await reply(view.reply)
    return
  }
  await reply(view.reply)
}

async function selectSession(
  args: string,
  allSessions: SessionRow[],
  services: SlackCommandServices,
  reply: Reply,
): Promise<void> {
  const arg = slackCommandsBackend.slackCommandSessionArg(args)
  const choice = policyBackend.slackResolveSessionChoice(allSessions.slice(0, SESSION_LIMIT), arg)
  const target = slackCommandsBackend.slackCommandSessionTarget({
    arg,
    choiceKind: choice.kind,
    choiceIndex: choice.kind === "session" ? choice.index : -1,
    choiceMessage: choice.kind === "error" ? choice.message : "",
    sessions: allSessions,
  })
  if (target.action === "reply") {
    await reply(target.reply)
    return
  }
  let targetID = target.targetID
  if (target.action === "exact") {
    const detail = await services.getSession(target.lookupID).catch(() => undefined)
    const check = slackCommandsBackend.slackCommandSessionRecheck({
      arg: target.arg,
      targetID: target.lookupID,
      session: detail ?? null,
    })
    if (!check.ok) {
      await reply(check.reply)
      return
    }
    targetID = check.selectedID
  }
  // Recheck even list-provided entries before passing a selection to the lifecycle callback.
  const detail = await services.getSession(targetID)
  const check = slackCommandsBackend.slackCommandSessionRecheck({ arg: target.arg, targetID, session: detail })
  if (!check.ok) {
    await reply(check.reply)
    return
  }
  await services.selectSession(check.selectedID)
  await reply(check.reply)
}

async function replySessions(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const gate = slackCommandsBackend.slackCommandSessionsGate({ warm: services.runtime().warm, args })
  if (gate.action === "reply") {
    await reply(gate.reply)
    return
  }
  // Supply host collation for ties before Blood applies its stable recency sort.
  const rawSessions = [...await services.listSessions()].sort((a, b) => a.id.localeCompare(b.id))
  const allSessions = slackCommandsBackend.slackCommandSessionsPrepare(rawSessions) as SessionRow[]
  if (!args) {
    const current = (await services.getState()).sessionID
    await reply(formatSessionList(allSessions, { limit: SESSION_LIMIT, current }))
    return
  }
  await selectSession(args, allSessions, services, reply)
}

async function readRetention(workspace: NonNullable<SlackWorkspaceCommandServices["workspace"]>) {
  try {
    return { available: true, ok: true, profile: await readSlackWorkspaceProfile(workspace) }
  } catch {
    return { available: true, ok: false, profile: null }
  }
}

function deadlineDuration(ms: number): string {
  if (ms > 0 && ms < 1_000) return "under 1s"
  const totalSeconds = Math.max(0, Math.round(ms / 1_000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes >= 60) {
    const duration = `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    return seconds ? `${duration} ${seconds}s` : duration
  }
  if (minutes > 0) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`
  return `${seconds}s`
}

type DeadlinePreview = NonNullable<TurnObservation["deadlinePreview"]>

function deadlineStatus(preview: DeadlinePreview): string {
  if (preview.due === "warn") return "warning threshold due"
  if (preview.due === "steer") return "steering threshold due"
  if (preview.due !== "stop") return "within configured deadlines"
  return `stop deadline due (${preview.stopReason === "wall" ? "wall clock" : "active time"} limit)`
}

function deadlineWindow(kind: "active" | "wall", elapsedMs: number, remainingMs: number): string {
  if (remainingMs === 0) return `${kind} deadline reached (${deadlineDuration(elapsedMs)} elapsed, 0s remaining)`
  return `effective ${kind} ${deadlineDuration(elapsedMs + remainingMs)} (${deadlineDuration(elapsedMs)} elapsed, ${deadlineDuration(remainingMs)} remaining)`
}

function deadlinePreviewLines(observation: SlackTurnObservation | undefined): string[] {
  if (observation?.stopVerified !== undefined) return [observation.stopVerified ? "Turn stop verified." : "Stop requested; termination has not been verified."]
  const preview = observation?.deadlinePreview
  if (!preview) return []
  const active = deadlineWindow("active", preview.activeElapsedMs, preview.remainingActiveMs)
  const wall = deadlineWindow("wall", preview.wallElapsedMs, preview.remainingWallMs)
  const canShowPaused = preview.remainingMs > 0 && preview.wallElapsedMs > preview.activeElapsedMs
  const paused = canShowPaused
    ? `, ${deadlineDuration(Math.max(0, preview.wallElapsedMs - preview.activeElapsedMs))} paused`
    : ""
  const wait = observation.waitingFor ? " Active time paused for " + (observation.waitingFor === "approval" ? "approval." : "a question.") : ""
  return [`Deadline preview (read-only; execution is not automatically stopped): ${deadlineStatus(preview)}; ${active}, ${wall}${paused}.${wait}`, ...extensionLines(observation.extension)]
}

function extensionLines(extension: SlackTurnObservation["extension"]) {
  if (!extension) return []
  const labels = {
    pending: "pending; no time added",
    granted: "granted; included in the active limit",
    declined: "declined; no time added",
    unavailable: "unavailable; no time added",
  }
  return [`Time extension: ${extension.minutes} min ${labels[extension.status]}.`]
}

// Blood renders the common status panel. Keep new clock and delivery states
// out of the legacy next-attempt and source-capture branches.
function statusPanelInput(state: ConversationState) {
  const lines = deadlinePreviewLines(state.turnObservation)
  if (state.checkpointPending) lines.push("Full workspace checkpoint pending.")
  let retry = state.retry
  if (retry && !retry.prompted && retry.delivery === "unknown") {
    lines.push(`Automatic retry ${retry.attempts}/${retry.limit} (continuation outcome unknown; not resending): ${retry.reason}`)
    retry = null
  }
  return { lines, panelState: { ...state, checkpointPending: false, retry } }
}

async function replyStatus(services: SlackCommandServices, reply: Reply): Promise<void> {
  const state = await services.getState()
  const warm = services.runtime().warm
  const preference = slackCommandsBackend.slackCommandPreferredModel(state.modelOverride ?? null)
  const model = preference.useDefault ? await savedModel(services) : preference.model
  const { lines, panelState } = statusPanelInput(state)
  const input = { state: panelState, warm, model: model ?? null }
  const workspace = services.workspace?.workspace
  let panel = slackCommandsBackend.slackCommandStatusPanel({ ...input, retention: { pending: !!workspace } })
  // Realize the engine's native RangeError before any profile or session I/O.
  if (panel.action === "invalidDate") new Date(NaN).toISOString()
  if (panel.action === "retention" && workspace) {
    panel = slackCommandsBackend.slackCommandStatusPanel({ ...input, retention: await readRetention(workspace) })
  }
  if (panel.action === "reply") {
    await reply([panel.text, ...lines].join("\n"))
    return
  }
  const [session, forms] = await Promise.all([
    services.getSession(panel.sessionID).catch(() => undefined),
    services.listForms(panel.sessionID).catch(() => []),
  ])
  await reply(slackCommandsBackend.slackCommandStatusDescribe({
    lines: [...panel.lines, ...lines],
    sessionID: panel.sessionID,
    session: session ?? null,
    forms,
  }))
}

const PERSONAL_DM = "Use a one-to-one DM for personal notes."

async function requireMemory(services: SlackCommandServices, reply: Reply, scope: MemoryScope) {
  const memory = services.memory
  if (!memory) await reply(slackCommandsBackend.slackCommandMemoryUnavailable())
  else if (scope === "user" && !memory.personal) {
    await reply(PERSONAL_DM)
    return
  }
  return memory
}

async function replyRemember(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const plan = slackCommandsBackend.slackCommandRememberPlan(args)
  const memory = await requireMemory(services, reply, plan.scope as MemoryScope)
  if (!memory) return
  if (plan.action === "reply") {
    await reply(plan.reply)
    return
  }
  const result = await memory.remember(plan.scope as MemoryScope, plan.text)
  await reply(slackCommandsBackend.slackCommandRememberResult({
    scope: plan.scope,
    ok: result.ok,
    entryText: result.ok ? result.entry.text : null,
    error: result.ok ? "" : result.error,
  }))
}

async function replyMemory(services: SlackCommandServices, reply: Reply): Promise<void> {
  const memory = await requireMemory(services, reply, "team")
  if (!memory) return
  const { team, user } = await memory.context()
  if (!memory.personal) {
    await reply([memorySection("Team", team) || "No team notes yet.",
      "`!remember team <text>` adds a team note; `!forget team <n>` previews removal.", PERSONAL_DM].join("\n"))
    return
  }
  const lines = ["*Memory*"]
  if (!team.length && !user.length) lines.push("Nothing is remembered yet.")
  lines.push(memorySection("Team", team), memorySection("You", user))
  lines.push("`!remember <text>` adds a note; `!remember team <text>` shares it. `!forget [team] <n>` previews removal.")
  await reply(lines.filter((line) => line.length > 0).join("\n"))
}

function memorySection(title: string, entries: MemoryEntry[]): string {
  if (!entries.length) return ""
  return [`\n*${title}*`, ...entries.map((entry, index) => `${index + 1}. ${entry.text}`)].join("\n")
}

async function replyForget(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const target = forgetTarget(args)
  const memory = await requireMemory(services, reply, target ? target.scope : "user")
  if (!memory) return
  if (!target) {
    await reply("Run `!memory` to refresh. Preview with `!forget [team] <n>`, where n is the number shown, then copy the full confirmation command.")
    return
  }
  const { scope, index, expectedId } = target
  if (!expectedId) {
    const entry = (await memory.context())[scope][index - 1]
    if (!entry) return reply("No note at that position. Run `!memory` to refresh.")
    const command = `!forget ${scope === "team" ? "team " : ""}${index} confirm ${entry.id}`
    return reply(`Remove this ${scope === "team" ? "team" : "personal"} note? ${mrkdwnEscape(entry.text)}\nTo confirm, send \`${command}\`.`)
  }
  const result = await memory.forget({ scope, index, expectedId })
  await reply(slackCommandsBackend.slackCommandForgetResult({
    ok: result.ok,
    entryText: result.ok ? result.entry.text : null,
    error: result.ok ? "" : result.error,
  }))
}

function forgetTarget(args: string) {
  const match = /^(?:(team)\s+)?(\d{1,3})(?:\s+confirm\s+([a-z0-9_-]+))?$/i.exec(args.trim())
  const index = Number(match?.[2])
  if (!match || index < 1) return undefined
  const scope: MemoryScope = match[1] ? "team" : "user"
  return { scope, index, expectedId: match[3] }
}

async function replyForm(
  name: string,
  args: string,
  services: SlackCommandServices,
  reply: Reply,
): Promise<void> {
  const state = await services.getState()
  const precheck = slackCommandsBackend.slackCommandFormPrecheck({
    sessionID: state.sessionID ?? null,
    warm: services.runtime().warm,
  })
  if (precheck.action === "reply") {
    await reply(precheck.reply)
    return
  }
  const sessionID = state.sessionID ?? ""
  const forms = await services.listForms(sessionID)
  const plan = slackCommandsBackend.slackCommandFormPlan({ name, args, forms })
  if (plan.action === "reply") {
    await reply(plan.reply)
    return
  }
  if (plan.action === "cancel") {
    await services.cancelForm(sessionID, plan.formID)
    await reply(plan.reply)
    return
  }
  await services.answerForm(sessionID, plan.formID, plan.answer as FormAnswer)
  await reply(plan.reply)
}

async function replyWorkspace(
  name: string,
  args: string,
  services: SlackCommandServices,
  reply: Reply,
): Promise<void> {
  try {
    const result = await handleSlackWorkspaceCommand(name, args, services.workspace)
    await reply(slackCommandsBackend.slackCommandWorkspaceReply({ failed: false, reply: result ?? null }))
  } catch {
    await reply(slackCommandsBackend.slackCommandWorkspaceReply({ failed: true, reply: null }))
  }
}

type CommandAction = (name: string, args: string, services: SlackCommandServices, reply: Reply) => Promise<void>

async function commandNew(services: SlackCommandServices, reply: Reply): Promise<void> {
  const state = await services.getState()
  const plan = slackCommandsBackend.slackCommandNewPlan({ sessionID: state.sessionID ?? null, warm: services.runtime().warm })
  if (plan.action === "new") await services.newSession()
  await reply(plan.reply)
}

async function commandSteer(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const plan = slackCommandsBackend.slackCommandSteerPlan({ args, warm: services.runtime().warm })
  if (plan.action === "steer") await reply(await services.steer(plan.guidance))
  else await reply(plan.reply)
}

async function commandStop(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const plan = slackCommandsBackend.slackCommandStopPlan(args)
  const message = await (plan.hasFollowUp ? services.stop(plan.followUp) : services.stop())
  if (message) await reply(message)
}

const HELP = [
  "*OpenCode commands*",
  "• Mention me to start a session; mention me in a thread to engage it before its follow-up replies. DMs are one continuous session.",
  "• `!help` — show commands",
  "• `!status` — show this conversation's session and pending work",
  "• Messages without a command queue while a turn is active.",
  "• `!model` — list enabled models; `!model provider/model#variant` switches this conversation",
  "• `!sessions` — list recent sessions; `!session 2` or an id switches to one",
  "• `!answer` — show the waiting question; `!answer <value>` answers it",
  "• `!cancel` — dismiss the waiting question",
  "• `!steer <text>` — add guidance to the active turn",
  "• `!stop` — interrupt the active turn and keep queued follow-ups. When idle, clear the queue",
  "• `!stop <text>` — interrupt and use the text as the follow-up message",
  "• `!new` — start a fresh session",
  "• `!leave` — detach this thread; in DMs, use `!new` for a fresh session",
  "• `!usage` — show usage information",
  "• `!remember <text>` — keep a personal note in a DM; `!remember team <text>` keeps it for everyone",
  "• `!memory` — list notes; `!forget [team] <n>` previews a note and gives a confirmation command",
  "• Workspace first — durable projects, scripts, analysis, documents and prototypes may start blank and remain repository-free permanently. Keeping work requires no git initialization, commit or remote.",
  "• `!workspace` — show retention and name; persistent is the default",
  "• `!workspace persistent [name]` / `!workspace disposable [name]` — name or change retention in place; files and session are preserved",
  "• `!workspace discard` — explicitly discard a disposable workspace. Disposable work keeps recovery checkpoints until then; finish/idle never auto-discards it.",
  "• A repository is optional. If requested, use a public checkout in a new subfolder and carry over chosen files, preserving originals and checking conflicts.",
  "• `!repo [GitHub URL base working]` — inspect this workspace, or register an optional root repository before work starts",
  "• `!check` / `!check [\"bun\",\"test\",...]` — request isolated checks on a registered root's committed snapshot; nested agent checkouts are not eligible",
  "• `!check --base` — request an isolated check on the recorded base commit in the configured check channel. An optional JSON argv can follow `--base`.",
  "• `!checks` — inspect this thread's check requests and results",
  "• `!review` — summarize the exact repository revision, checks and retained publication in this thread",
  "• `!publish` — see how to publish a reviewed revision as a draft pull request or resume a pending request",
  "• `!setup` / `!connect` — open account setup",
  "• Images — one PNG or JPEG up to 5 MiB; the selected model must support images. If the bot is busy, resend when it is ready.",
].join("\n")

const replyHelp: CommandAction = (_name, _args, _services, reply) => reply(HELP)
const replySetup: CommandAction = (_name, _args, services, reply) => reply(slackCommandsBackend.slackCommandSetupReply(services.setupUrl))
const sessions: CommandAction = (_name, args, services, reply) => replySessions(args, services, reply)

// Keep every public spelling visible to the workflow inventory.
const COMMANDS: Record<string, CommandAction> = {
  help: replyHelp,
  setup: replySetup,
  connect: replySetup,
  usage: async (_name, _args, services, reply) => { await reply(await services.usageText()) },
  new: async (_name, _args, services, reply) => { await commandNew(services, reply) },
  leave: async (_name, _args, services, reply) => { await reply(await services.leave()) },
  steer: async (_name, args, services, reply) => { await commandSteer(args, services, reply) },
  stop: async (_name, args, services, reply) => { await commandStop(args, services, reply) },
  model: async (_name, args, services, reply) => { await replyModel(args, services, reply) },
  sessions: sessions,
  session: sessions,
  status: async (_name, _args, services, reply) => { await replyStatus(services, reply) },
  answer: async (name, args, services, reply) => { await replyForm(name, args, services, reply) },
  cancel: async (name, args, services, reply) => { await replyForm(name, args, services, reply) },
  remember: async (_name, args, services, reply) => { await replyRemember(args, services, reply) },
  memory: async (_name, _args, services, reply) => { await replyMemory(services, reply) },
  forget: async (_name, args, services, reply) => { await replyForget(args, services, reply) },
  workspace: replyWorkspace,
  repo: replyWorkspace,
  check: replyWorkspace,
  checks: replyWorkspace,
  publish: replyWorkspace,
  review: async (_name, args, services, reply) => { await reply(await slackWorkspaceReview(args, services.workspace?.review)) },
}

/** Handle a leading Slack command. All bang tokens are consumed, including unknown ones. */
export async function handleSlackCommand(text: string, services: SlackCommandServices): Promise<boolean> {
  const command = parseSlackCommand(text)
  if (!command) return false
  const reply: Reply = (message) => services.reply(message)
  const route = slackCommandsBackend.slackCommandRoute(command.name)
  try {
    const handler = route.handler && COMMANDS[command.name]
    if (handler) await handler(command.name, command.args, services, reply)
    else await reply(route.reply)
  } catch (error) {
    await reply(slackCommandsBackend.slackCommandErrorReply(command.name, errorMessage(error)))
  }
  return true
}
