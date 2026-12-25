import {
  formatSessionList,
  parseSlackCommand,
  type ModelSummary,
  type SessionSummary,
} from "./slack-command-format"
import type { Form, FormAnswer } from "./slack-forms"
import type { MemoryEntry, MemoryScope } from "./memory"
import type { TurnObservation } from "./turn-observation"
import type { SettlementStatus, TurnRetryStatus, WorkAttention, WorkProgress } from "./work-progress"
import { handleSlackWorkspaceCommand, readSlackWorkspaceProfile, type SlackWorkspaceCommandServices } from "./slack-workspace-commands"
import { slackWorkspaceReview } from "./slack-workspace-review"
import type { CheckpointFailure, SourceRestoreFailureValue } from "./workspace-source-checkpoint"
import { backend } from "./blood/backend"

export interface SlackCommandServices {
  getState(): Promise<{
    sessionID?: string
    phase?: string
    modelOverride?: string
    lastTurnError?: string
    settlementError?: string
    workspaceRepository?: unknown
    queue?: Array<{ id?: string; text: string; enqueuedAt?: number }>
    turnObservation?: TurnObservation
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
    context(): Promise<{ team: MemoryEntry[]; user: MemoryEntry[] }>
    remember(scope: MemoryScope, text: string): Promise<MemoryResult>
    forget(scope: MemoryScope, index: number): Promise<MemoryResult>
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
  const plan = backend.slackCommandActiveModel({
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
    const preference = backend.slackCommandPreferredModel(state.modelOverride ?? null)
    const current = preference.useDefault ? await savedModel(services) : preference.model
    await reply(backend.slackCommandModelColdReply(current ?? null))
    return
  }
  let models: unknown = []
  let failed = false
  try {
    models = await services.getModels()
  } catch {
    failed = true
  }
  const catalogue = backend.slackCommandModelsPlan({ failed, models })
  if (!catalogue.ok) {
    await reply(catalogue.reply)
    return
  }
  const current = await activeModel(state, services)
  const view = backend.slackCommandModelView({ models: catalogue.models, args, current: current ?? null })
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
  const arg = backend.slackCommandSessionArg(args)
  const choice = backend.slackResolveSessionChoice(allSessions.slice(0, SESSION_LIMIT), arg)
  const target = backend.slackCommandSessionTarget({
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
    const check = backend.slackCommandSessionRecheck({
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
  const check = backend.slackCommandSessionRecheck({ arg: target.arg, targetID, session: detail })
  if (!check.ok) {
    await reply(check.reply)
    return
  }
  await services.selectSession(check.selectedID)
  await reply(check.reply)
}

async function replySessions(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const gate = backend.slackCommandSessionsGate({ warm: services.runtime().warm, args })
  if (gate.action === "reply") {
    await reply(gate.reply)
    return
  }
  // Supply host collation for ties before Blood applies its stable recency sort.
  const rawSessions = [...await services.listSessions()].sort((a, b) => a.id.localeCompare(b.id))
  const allSessions = backend.slackCommandSessionsPrepare(rawSessions) as SessionRow[]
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

async function replyStatus(services: SlackCommandServices, reply: Reply): Promise<void> {
  const state = await services.getState()
  const warm = services.runtime().warm
  const preference = backend.slackCommandPreferredModel(state.modelOverride ?? null)
  const model = preference.useDefault ? await savedModel(services) : preference.model
  const input = { state, warm, model: model ?? null }
  const workspace = services.workspace?.workspace
  let panel = backend.slackCommandStatusPanel({ ...input, retention: { pending: !!workspace } })
  // Realize the engine's native RangeError before any profile or session I/O.
  if (panel.action === "invalidDate") new Date(NaN).toISOString()
  if (panel.action === "retention" && workspace) {
    panel = backend.slackCommandStatusPanel({ ...input, retention: await readRetention(workspace) })
  }
  if (panel.action === "reply") {
    await reply(panel.text)
    return
  }
  const [session, forms] = await Promise.all([
    services.getSession(panel.sessionID).catch(() => undefined),
    services.listForms(panel.sessionID).catch(() => []),
  ])
  await reply(backend.slackCommandStatusDescribe({
    lines: panel.lines,
    sessionID: panel.sessionID,
    session: session ?? null,
    forms,
  }))
}

async function requireMemory(
  services: SlackCommandServices,
  reply: Reply,
): Promise<NonNullable<SlackCommandServices["memory"]> | undefined> {
  const memory = services.memory
  if (!memory) await reply(backend.slackCommandMemoryUnavailable())
  return memory
}

async function replyRemember(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const memory = await requireMemory(services, reply)
  if (!memory) return
  const plan = backend.slackCommandRememberPlan(args)
  if (plan.action === "reply") {
    await reply(plan.reply)
    return
  }
  const result = await memory.remember(plan.scope as MemoryScope, plan.text)
  await reply(backend.slackCommandRememberResult({
    scope: plan.scope,
    ok: result.ok,
    entryText: result.ok ? result.entry.text : null,
    error: result.ok ? "" : result.error,
  }))
}

async function replyMemory(services: SlackCommandServices, reply: Reply): Promise<void> {
  const memory = await requireMemory(services, reply)
  if (!memory) return
  const { team, user } = await memory.context()
  await reply(backend.slackCommandMemoryRender({ team, user }))
}

async function replyForget(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const memory = await requireMemory(services, reply)
  if (!memory) return
  const target = backend.slackCommandForgetPlan(args)
  if (!target.valid) {
    await reply(target.reply)
    return
  }
  const result = await memory.forget(target.scope as MemoryScope, target.index)
  await reply(backend.slackCommandForgetResult({
    ok: result.ok,
    entryText: result.ok ? result.entry.text : null,
    error: result.ok ? "" : result.error,
  }))
}

async function replyForm(
  name: string,
  args: string,
  services: SlackCommandServices,
  reply: Reply,
): Promise<void> {
  const state = await services.getState()
  const precheck = backend.slackCommandFormPrecheck({
    sessionID: state.sessionID ?? null,
    warm: services.runtime().warm,
  })
  if (precheck.action === "reply") {
    await reply(precheck.reply)
    return
  }
  const sessionID = state.sessionID ?? ""
  const forms = await services.listForms(sessionID)
  const plan = backend.slackCommandFormPlan({ name, args, forms })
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
    await reply(backend.slackCommandWorkspaceReply({ failed: false, reply: result ?? null }))
  } catch {
    await reply(backend.slackCommandWorkspaceReply({ failed: true, reply: null }))
  }
}

type CommandAction = (name: string, args: string, services: SlackCommandServices, reply: Reply) => Promise<void>

async function commandNew(services: SlackCommandServices, reply: Reply): Promise<void> {
  const state = await services.getState()
  const plan = backend.slackCommandNewPlan({ sessionID: state.sessionID ?? null, warm: services.runtime().warm })
  if (plan.action === "new") await services.newSession()
  await reply(plan.reply)
}

async function commandSteer(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const plan = backend.slackCommandSteerPlan({ args, warm: services.runtime().warm })
  if (plan.action === "steer") await reply(await services.steer(plan.guidance))
  else await reply(plan.reply)
}

async function commandStop(args: string, services: SlackCommandServices, reply: Reply): Promise<void> {
  const plan = backend.slackCommandStopPlan(args)
  const message = await (plan.hasFollowUp ? services.stop(plan.followUp) : services.stop())
  if (message) await reply(message)
}

const HANDLERS: Record<string, CommandAction> = {
  help: async (_name, _args, _services, reply) => { await reply(backend.slackCommandHelp()) },
  setup: async (_name, _args, services, reply) => { await reply(backend.slackCommandSetupReply(services.setupUrl)) },
  usage: async (_name, _args, services, reply) => { await reply(await services.usageText()) },
  new: async (_name, _args, services, reply) => { await commandNew(services, reply) },
  leave: async (_name, _args, services, reply) => { await reply(await services.leave()) },
  steer: async (_name, args, services, reply) => { await commandSteer(args, services, reply) },
  stop: async (_name, args, services, reply) => { await commandStop(args, services, reply) },
  model: async (_name, args, services, reply) => { await replyModel(args, services, reply) },
  sessions: async (_name, args, services, reply) => { await replySessions(args, services, reply) },
  status: async (_name, _args, services, reply) => { await replyStatus(services, reply) },
  answer: async (name, args, services, reply) => { await replyForm(name, args, services, reply) },
  cancel: async (name, args, services, reply) => { await replyForm(name, args, services, reply) },
  remember: async (_name, args, services, reply) => { await replyRemember(args, services, reply) },
  memory: async (_name, _args, services, reply) => { await replyMemory(services, reply) },
  forget: async (_name, args, services, reply) => { await replyForget(args, services, reply) },
  workspace: async (name, args, services, reply) => { await replyWorkspace(name, args, services, reply) },
  review: async (_name, args, services, reply) => { await reply(await slackWorkspaceReview(args, services.workspace?.review)) },
}

/** Handle a leading Slack command. All bang tokens are consumed, including unknown ones. */
export async function handleSlackCommand(text: string, services: SlackCommandServices): Promise<boolean> {
  const command = parseSlackCommand(text)
  if (!command) return false
  const reply: Reply = (message) => services.reply(message)
  const route = backend.slackCommandRoute(command.name)
  try {
    const handler = HANDLERS[route.handler]
    if (handler) await handler(command.name, command.args, services, reply)
    else await reply(route.reply)
  } catch (error) {
    await reply(backend.slackCommandErrorReply(command.name, errorMessage(error)))
  }
  return true
}
