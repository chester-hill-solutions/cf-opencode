/**
 * Shadow turn-shape classifier.
 *
 * The harness should not start a Linux container for a turn that only needs
 * conversation. Today every prompt does, because the model loop lives in the
 * container. This classifier does not change dispatch: it records what a
 * harness-only path would have handled, so the split is measured before it is
 * built (roadmap PORT-7a).
 *
 * Conservative by construction: anything that looks like files, shell, git,
 * checks or an external call is execution, and only an otherwise plain
 * question or prose request is a harness candidate.
 */

import { logEvent } from "./log"

export type TurnShapeKind = "harness" | "execution"

export interface TurnShapeInput {
  text: string
  source: "slack" | "http"
  hasAttachments?: boolean
}

export interface TurnShape {
  kind: TurnShapeKind
  reason: string
  signals: string[]
}

const EXECUTION_SIGNALS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "code-block", pattern: /```/ },
  { name: "path", pattern: /(?:^|\s)(?:\.{0,2}\/|~\/)[\w./-]+/ },
  { name: "filename", pattern: /\b[\w-]+\.(?:ts|tsx|js|jsx|json|md|py|sh|sql|csv|yml|yaml|toml|env)\b/i },
  { name: "shell", pattern: /\b(?:run|rerun|execute|build|compile|lint|install|deploy|commit|push|pull|rebase|merge|checkout|clone|shell|bash|script|command)\b/i },
  { name: "files", pattern: /\b(?:file|files|folder|directory|repo|repository|workspace|branch|diff|patch|codebase|checkout)\b/i },
  { name: "external", pattern: /\b(?:api|endpoint|fetch|curl|http|https|url|query|database|sql|export|download|upload|screenshot)\b/i },
  { name: "tests", pattern: /\b(?:test|tests|typecheck|check|checks)\b/i },
]

const HARNESS_OPENERS = /^(?:what|why|how|who|when|where|which|can|could|should|would|is|are|do|does|did|summari[sz]e|explain|draft|rewrite|rephrase|outline|compare|translate|help me think|plan)\b/i

function executionSignal(text: string): string | undefined {
  return EXECUTION_SIGNALS.find((signal) => signal.pattern.test(text))?.name
}

export function classifyTurn(input: TurnShapeInput): TurnShape {
  const text = input.text.trim()
  if (input.hasAttachments) return { kind: "execution", reason: "attachment", signals: [] }
  if (!text) return { kind: "execution", reason: "empty", signals: [] }
  const signal = executionSignal(text)
  if (signal) return { kind: "execution", reason: `execution-signal:${signal}`, signals: [signal] }
  const harness = text.endsWith("?") || HARNESS_OPENERS.test(text)
  return harness
    ? { kind: "harness", reason: "plain-question-or-prose", signals: [] }
    : { kind: "execution", reason: "default", signals: [] }
}

/** Record the shadow classification and return the text unchanged. */
export function recordTurnShape(text: string, source: "slack" | "http", hasAttachments = false): string {
  // Commands are already cold-safe; counting them would distort the split.
  if (text.trimStart().startsWith("!")) return text
  const shape = classifyTurn({ text, source, hasAttachments })
  logEvent("turn.shape", { source, kind: shape.kind, reason: shape.reason, chars: text.length })
  return text
}
