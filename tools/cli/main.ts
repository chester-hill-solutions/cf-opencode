/**
 * Reference CLI for the public caller contract (R1-4c).
 *
 * Usage:
 *   cf-opencode submit --conversation <key> (--text <text> | --file <path> | --issue <url>) [--model <provider/model>] [--key <idempotency>] [--delivery queue|steer|interrupt]
 *   For a queued work order, add [--context <selected source and context>] [--constraints <text>] [--acceptance-criteria <text>].
 *   cf-opencode review --conversation <key>
 *   cf-opencode source-checkpoint --conversation <key>
 *   cf-opencode capture-source --conversation <key>
 *   cf-opencode recover-source --conversation <key> --output <new-file> [--sha256 <digest>]
 *   Source recovery: source-checkpoint reports the saved checkpoint and any blocked
 *   reconcile, capture-source refreshes it, and recover-source downloads it.
 *   cf-opencode revise --conversation <key> --key <idempotency> --text <feedback> --binding <id> --base <sha> --commit <sha> --tree <sha> --remote-head <sha|absent>
 *   cf-opencode turns --conversation <key>
 *   cf-opencode status  --conversation <key> --turn <id>
 *   cf-opencode link    --conversation <key> --turn <id>
 *   cf-opencode wait    --conversation <key> --turn <id> [--timeout 45]
 *   cf-opencode read    --conversation <key> --turn <id>
 *   cf-opencode cancel  --conversation <key> --turn <id>
 *   cf-opencode questions --conversation <key>
 *   cf-opencode answer  --conversation <key> --question <id> [--turn <id>] [--decision <decision>] [--answer JSON]
 *
 * Environment: CF_OPENCODE_URL and ABOITEAU_API_KEY (a tenant API key, never the
 * operator token). Conversation keys must be tenant-namespaced
 * (`tenant:<tenantID>:agent:<agentID>:<suffix>`). Output is JSON on stdout.
 */
import { readFile, writeFile } from "node:fs/promises"
import { client, CliError, type AnswerBody, type CliClient, type Delivery } from "./client"
import { issueAsText } from "./github-issue"
import { waitCanReturn, type WorkAttention } from "../../src/work-progress"
import { workTurnURL } from "../../src/work-turn-link"
import { parseMessageWorkOrder } from "../../src/work-order"
import { checkpointFailureDisplay, sourceCheckpointErrorLabel, sourceRestoreFailureDisplay,
  type SourceCheckpointStatus } from "../../src/workspace-source-checkpoint"

type Options = Record<string, string | true>

function parse(argv: string[]): { command: string; options: Options } {
  const [command, ...rest] = argv
  if (!command) throw new Error("a command is required")
  const options: Options = {}
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index] ?? ""
    if (!argument.startsWith("--")) throw new Error(`unexpected argument: ${argument}`)
    const name = argument.slice(2)
    const next = rest[index + 1]
    if (next === undefined || next.startsWith("--")) options[name] = true
    else {
      options[name] = next
      index++
    }
  }
  return { command, options }
}

function required(options: Options, name: string): string {
  const value = options[name]
  if (typeof value !== "string" || !value) throw new Error(`--${name} is required`)
  return value
}

function optional(options: Options, name: string): string | undefined {
  const value = options[name]
  return typeof value === "string" ? value : undefined
}

export interface RunOptions {
  env: { url?: string; token?: string }
}

/** Runs one command and returns the response payload; throws on failure. */
export async function run(argv: string[], options: RunOptions = { env: {} }): Promise<unknown> {
  const url = options.env.url
  const token = options.env.token
  if (!url || !token) throw new Error("CF_OPENCODE_URL and ABOITEAU_API_KEY are required")
  const { command, options: flags } = parse(argv)
  const api = client({ baseUrl: url, token })
  const conversation = required(flags, "conversation")
  if (command === "link") return linkCommand(api, url, conversation, required(flags, "turn"))
  return dispatch(api, command, conversation, { flags, argv })
}

async function linkCommand(api: CliClient, baseURL: string, conversation: string, turnID: string) {
  const deployment = new URL(baseURL)
  if (deployment.protocol !== "https:" && deployment.protocol !== "http:") throw new Error("A Work link requires an HTTP deployment URL.")
  const url = workTurnURL(deployment, conversation, turnID)
  if (!url) throw new Error("A valid conversation and turn ID are required for a Work link.")
  await api.status(conversation, turnID)
  return { conversation, turnID, url }
}

function submitKey(flags: Options, argv: string[]) {
  if (argv.some(arg => arg.startsWith("--key="))) throw new Error("Use --key <value> with a space.")
  if (argv.indexOf("--key") !== argv.lastIndexOf("--key")) throw new Error("Use --key <value> only once.")
  return flags.key === undefined ? undefined : required(flags, "key")
}

async function submitCommand(api: CliClient, conversation: string, flags: Options, argv: string[]): Promise<unknown> {
  const key = submitKey(flags, argv)
  const delivery = optional(flags, "delivery") as Delivery | undefined
  const model = flags.model === undefined ? undefined : required(flags, "model")
  const text = await submitText(flags)
  const workOrder = submitWorkOrder(text, flags, delivery)
  return api.submit(conversation, {
    text,
    ...(workOrder ? { workOrder } : {}),
    ...(key ? { idempotencyKey: key } : {}),
    ...(delivery ? { delivery } : {}),
    ...(model ? { model } : {}),
  })
}

function submitWorkOrder(text: string, flags: Options, delivery: Delivery | undefined) {
  const fields = { context: "context", constraints: "constraints", acceptanceCriteria: "acceptance-criteria" }
  const details = Object.fromEntries(Object.entries(fields).flatMap(([field, flag]) =>
    flags[flag] === undefined ? [] : [[field, required(flags, flag)]]))
  const { order, error } = parseMessageWorkOrder({ workOrder: details, delivery }, text)
  if (error) throw new Error(error)
  if (!order) return undefined
  const { goal: _goal, ...normalized } = order
  return normalized
}

async function submitText(flags: Options): Promise<string> {
  const provided = ["text", "file", "issue"].filter((name) => flags[name] !== undefined)
  if (provided.length !== 1) throw new Error("Use exactly one of --text, --file, or --issue.")
  if (flags.issue !== undefined) return issueAsText(required(flags, "issue"))
  if (flags.file === undefined) return required(flags, "text")
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(required(flags, "file")))
  if (!text.trim()) throw new Error("The work order file is empty.")
  return text
}

/** Replace raw failure enums with the same labels Work shows, keeping the rest of the status. */
function sourceCheckpointOutput(value: unknown): unknown {
  const status = value as SourceCheckpointStatus
  const { sourceRestoreFailure: reason, sourceRestoreFailureRecord: record, sourceFailure, workspaceFailure, ...rest } = status
  const recovery = sourceRestoreFailureDisplay(record ?? reason)
  return {
    ...rest,
    sourceRecovery: recovery ? { status: "blocked", ...recovery } : null,
    sourceFailure: checkpointFailureDisplay(sourceFailure),
    workspaceFailure: checkpointFailureDisplay(workspaceFailure),
  }
}

/** A bounded source route error becomes its label; anything else keeps its detail. */
function sourceRecoveryError(cause: unknown): unknown {
  if (cause instanceof CliError) {
    const label = sourceCheckpointErrorLabel(cause.code)
    if (label) return new Error(`${label} (HTTP ${cause.status})`)
  }
  return cause
}

async function sourceRecoveryOutput<T>(work: Promise<T>, project: (value: T) => unknown = value => value): Promise<unknown> {
  try {
    return project(await work)
  } catch (cause) {
    throw sourceRecoveryError(cause)
  }
}

function workspaceCommand(api: CliClient, command: string, conversation: string, flags: Options): Promise<unknown> {
  if (command === "review") return api.review(conversation)
  if (command === "source-checkpoint") return sourceRecoveryOutput(api.sourceCheckpoint(conversation), sourceCheckpointOutput)
  if (command === "capture-source") return sourceRecoveryOutput(api.captureSource(conversation), sourceCheckpointOutput)
  if (command === "recover-source") return recoverSourceCommand(api, conversation, flags)
  if (command !== "revise") throw new Error(`unknown command: ${command}`)
  const remoteHead = required(flags, "remote-head")
  return api.revise(conversation, {
    text: required(flags, "text"), idempotencyKey: required(flags, "key"),
    revision: {
      bindingID: required(flags, "binding"), base: required(flags, "base"), commit: required(flags, "commit"),
      tree: required(flags, "tree"), remoteHead: remoteHead === "absent" ? null : remoteHead,
    },
  })
}

async function recoverSourceCommand(api: CliClient, conversation: string, flags: Options) {
  const output = required(flags, "output")
  try {
    const { bytes, sha256, revision } = await api.recoverSource(conversation, optional(flags, "sha256"))
    await writeFile(output, bytes, { flag: "wx", mode: 0o600 })
    return { output, sha256, bytes: bytes.byteLength, ...revision }
  } catch (cause) {
    throw sourceRecoveryError(cause)
  }
}

function answerCommand(api: CliClient, conversation: string, flags: Options): Promise<unknown> {
  const decision = optional(flags, "decision")
  const answer = optional(flags, "answer")
  if (!decision && !answer) throw new Error("--decision or --answer is required")
  const body: AnswerBody = decision
    ? { decision: decision as AnswerBody["decision"] }
    : { answer: JSON.parse(answer ?? "{}") as AnswerBody["answer"] }
  return api.answer(conversation, required(flags, "question"), { ...body, turnID: optional(flags, "turn") })
}

async function waitCommand(api: CliClient, conversation: string, flags: Options): Promise<unknown> {
  const turnID = required(flags, "turn")
  const timeout = Number(optional(flags, "timeout") ?? "45")
  const deadline = Date.now() + Math.min(Math.max(timeout, 1), 45) * 1000
  for (;;) {
    const status = await api.status(conversation, turnID) as { turn?: { state?: string; attention?: WorkAttention | null } }
    if (waitCanReturn(status.turn)) return { ...status, timedOut: false }
    if (Date.now() >= deadline) return { ...status, timedOut: true }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

function dispatch(api: CliClient, command: string, conversation: string, { flags, argv }: { flags: Options; argv: string[] }): Promise<unknown> {
  switch (command) {
    case "submit": return submitCommand(api, conversation, flags, argv)
    case "turns": return api.turns(conversation)
    case "status": return api.status(conversation, required(flags, "turn"))
    case "read": return api.reply(conversation, required(flags, "turn"))
    case "cancel": return api.cancel(conversation, required(flags, "turn"))
    case "questions": return api.questions(conversation)
    case "answer": return answerCommand(api, conversation, flags)
    case "wait": return waitCommand(api, conversation, flags)
    default: return workspaceCommand(api, command, conversation, flags)
  }
}

if (import.meta.main) {
  try {
    const payload = await run(process.argv.slice(2), {
      env: { url: process.env.CF_OPENCODE_URL, token: process.env.ABOITEAU_API_KEY },
    })
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  } catch (error) {
    const message = error instanceof CliError
      ? `${error.status} ${error.code}${error.retryAfter ? ` retry-after=${error.retryAfter}` : ""}`
      : error instanceof Error ? error.message : String(error)
    process.stderr.write(`cf-opencode: ${message}\n`)
    process.exitCode = 1
  }
}
