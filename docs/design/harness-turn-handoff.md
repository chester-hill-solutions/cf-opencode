# Harness turns and the execution handoff

> **Not a planning authority.** The single canonical plan is
> [docs/roadmap.md](../roadmap.md); this document is design input for PORT-7a.
> It does not schedule work or close a gate.

Status: proposed, 2026-11-19. Companion to the shadow classifier in
`src/turn-shape.ts` and the roadmap's harness-first split (§5.6).

## 1. The decision this note settles

A turn that only needs conversation should not start a Linux container. The
roadmap already commits to that: a box is an escalation, not the substrate, and
PORT-7a serves chat-only turns through a provider-neutral model port with the
same reservation, accounting and settlement as execution turns.

The expensive part is not the provider call. It is **where the conversation
lives**. OpenCode's SQLite is the current history, and it exists only while a
container does. This note fixes the history contract so the port can be built
without a second, drifting transcript.

## 2. Vocabulary

| Term | Meaning |
|---|---|
| **Harness turn** | Answered in the Durable Object by a model port. No container, no tools, no workspace. |
| **Execution turn** | Runs in the container under OpenCode, with files, shell, git and checks. |
| **Canonical transcript** | The DO's ordered record of user and assistant text. The only history the product treats as authoritative. |
| **Execution session** | OpenCode's own session and message store. Derived, disposable, never read back as history. |
| **Handoff** | A bounded summary injected into the first execution prompt after harness turns. |

## 3. Decisions

### D1 — The DO transcript is canonical

Every accepted turn appends one entry:

```ts
type TranscriptEntry = {
  seq: number                 // monotonic per conversation
  at: number
  role: "user" | "assistant"
  text: string                // delivered text only; no tool output
  turnID: string
  shape: "harness" | "execution"
  escalatedFrom?: string      // harness turn that handed off
}
```

Bounded like the caller contract: newest 50 turns or 72 hours, whichever ends
last. Tool output, command lines and provider payloads are not stored here; they
remain execution-local.

### D2 — Execution history is derived, not merged

An execution turn starts from the handoff, not from a replay of prior messages.
OpenCode's session is never read back into the canonical transcript, because its
format, retention and failure modes are not ours.

After an execution turn settles, the DO appends the user text and the delivered
assistant text. The next harness turn reads the same transcript. There is one
history, whichever side answered.

### D3 — The handoff is bounded and deterministic in shape

```ts
type Handoff = {
  recent: Array<{ role: "user" | "assistant"; text: string }>  // last 6 entries
  summary?: string                                             // older entries, <= 1200 chars
  task: string                                                 // the current user text
  decisions?: string[]                                         // explicit decisions from the thread
  openQuestions?: string[]
}
```

Rendered into the first execution prompt as a `<handoff>` block before the
message. Total cap 4,000 characters; truncation drops oldest recent entries
first, never `task`. The summary may be produced by the harness model when it
escalates; if that call fails, the handoff is recent-entries-only and says so.

### D4 — One escalation, no replay, no double charge

A harness turn escalates when the model asks for a tool, or when the port
reports it cannot answer (context too large, unsupported input).

1. The harness turn settles with its measured cost and a `shape: "harness"`,
   `outcome: "escalated"` record. No assistant text is delivered from it.
2. A new execution turn is admitted under its own reservation, carrying the same
   user text and the handoff.
3. The user sees one answer; the status line may say the workspace is being
   brought in.
4. An escalated execution turn cannot escalate again. A turn escalates at most
   once.

The two provider calls are separately accounted because both happened. The user
text is not charged twice; each call is charged once.

### D5 — The model port is provider-neutral

```ts
interface ModelPort {
  complete(input: {
    model: string
    messages: Array<{ role: "system" | "user" | "assistant"; text: string }>
    stream?: boolean
  }): Promise<{
    text: string
    usage: { input: number; output: number; costUSD?: number }
    toolCalls?: Array<{ name: string; arguments: unknown }>
  }>
}
```

- Base URL, auth style and request/response mapping are configuration.
  OpenAI-compatible is one adapter; a synthetic adapter is the test fixture.
- No provider host is hardcoded in `src/conversation*` or `src/provider-egress.ts`.
- Credentials are read through the vault by a mediated call; the sandbox never
  sees them. This is the same boundary R1-7 needs, not a second one.
- Streaming uses the existing SSE frames and Slack delivery. Token deltas are
  not required for the first slice; the current snapshot semantics are enough.

### D6 — Classification is advisory, execution is the default

`classifyTurn` (already shipped as a shadow) proposes `harness` or `execution`.
The dispatcher may only choose `harness` when the classifier says so **and** the
turn has no attachments and no workspace repository expectation. Anything else
starts execution.

A wrong `harness` answer is recoverable through D4. A wrong `execution` choice
only costs a container start, which is the current behaviour; that asymmetry is
why the default stays execution.

### D7 — Harness turns answer from state, not tools

The harness may include: the transcript, team and user memory, the conversation
key's agent, usage/status facts, and the user's message. It may not read
`/workspace`, call a service, or run a command. If the answer needs any of those,
it escalates.

This is also the instruction the harness model receives: say that the workspace
is not loaded, and offer to continue there, rather than inventing file contents.

## 4. Flow

```
message ──► classify ──► harness? ──► reserve ──► ModelPort ──► settle ──► transcript
                              │                         │
                              │                         └─ tool call / cannot answer
                              │                                     │
                              └────────────── no ───────────────────┤
                                                                    ▼
                                              settle harness (cost) ──► admit execution
                                                                          with handoff
```

## 5. Failure modes

| Failure | Behaviour |
|---|---|
| Provider error on a harness turn | Turn fails; no container starts. The reservation settles with the measured or unknown cost. |
| Port returns a tool call | Escalate once (D4). Never execute the tool in the harness. |
| Handoff summary call fails | Recent entries only; mark the handoff `summary: "unavailable"`. |
| Transcript over cap | Drop oldest entries first; `task` is never dropped. |
| Harness answer invents workspace content | Prompt contract forbids it; the turn is still `harness` and the user can ask for execution. No silent container start after delivery. |
| Misclassified as execution | Current behaviour: container starts, answer is correct, cost is higher. Acceptable. |

## 6. Acceptance checks

- Two adapters (OpenAI-compatible and synthetic) pass the same turn fixtures.
- A harness turn and an execution turn settle through the same reservation,
  settlement and receipt path.
- A misclassified turn escalates once, delivers one answer, and produces two
  measured provider costs with no duplicate charge for the user text.
- No container starts for a harness turn; `/status` and metrics show it.
- A conversation that alternates harness and execution keeps one transcript;
  the execution prompt contains the handoff and the current task.
- No provider host string in `src/conversation*` or `src/provider-egress.ts`.
- The shadow classifier's `turn.shape` counts match the delivered split within
  one turn per escalation.

## 7. Open questions

1. Is the handoff summary generated by the harness model (extra call, extra
   cost) or deterministically from the transcript? Recommendation: model, but
   only when recent entries exceed the cap.
2. Does a harness turn get a provider-visible system prompt identical to
   execution? Recommendation: same soul and memory, a different capability
   paragraph; never claim tools it does not have.
3. Should read-only state answers (`!usage`, agent access) be callable as
   harness tools? Recommendation: no in the first slice; they are commands and
   already cold-safe.
4. Retention: 50 turns / 72 hours matches the caller contract. Confirm before
   the transcript becomes the only history.
