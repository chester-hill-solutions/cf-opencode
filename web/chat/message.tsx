import temml from "temml"
import { Check, Copy } from "lucide-react"
import { readTurn } from "../workspace/work-data"
import { memo, useEffect, useState, type ReactNode } from "react"
import { Bubble, Button, CodeBlock, Message, Spinner, Status, Typography } from "@aboiteau/ui"

type Code = { kind: "code"; language: string; text: string }
type Block = Code | { kind: "heading" | "paragraph" | "quote" | "ordered" | "bullets"; lines: string[] }

function lineType(line: string): Exclude<Block["kind"], "code"> {
  if (/^#{1,6} /.test(line)) return "heading"
  if (/^[-+*] /.test(line)) return "bullets"
  if (/^\d{1,5}\. /.test(line)) return "ordered"
  return line.startsWith("> ") ? "quote" : "paragraph"
}

function fenceEnd(lines: string[], start: number) {
  let cursor = start
  while (cursor < lines.length && lines[cursor]?.trim() !== "```") cursor++
  return cursor
}

function continues(line: string | undefined, kind: Block["kind"]) {
  return !!line?.trim() && !line.startsWith("```") && lineType(line) === kind
}

/** A small, inert Markdown subset. Never evaluate markup, URLs or embedded media. */
export function messageBlocks(text: string) {
  const blocks: Block[] = []
  const lines = text.replaceAll("\r\n", "\n").split("\n")
  for (let cursor = 0; cursor < lines.length;) {
    const line = lines[cursor++] ?? ""
    if (line.startsWith("```")) {
      const start = cursor
      cursor = fenceEnd(lines, cursor)
      blocks.push({ kind: "code", language: line.slice(3).trim().slice(0, 40), text: lines.slice(start, cursor++).join("\n") })
      continue
    }
    if (!line.trim()) continue
    const kind = lineType(line)
    const group = [line]
    while (kind !== "heading" && continues(lines[cursor], kind)) group.push(lines[cursor++] ?? "")
    blocks.push({ kind, lines: group })
  }
  return blocks
}

export function CopyReply({ text }: { text: string }) {
  const label = "Copy reply"
  const [message, setMessage] = useState("")
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setMessage("Copied")
    } catch {
      setMessage("Select and copy manually")
    }
  }
  return (
    <span className="chat-copy">
      <Button type="button" variant="ghost" size="xs" aria-label={label} onPress={() => void copy()}>
        {message === "Copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span role="status">{message || label}</span>
      </Button>
    </span>
  )
}

const Equation = memo(function Equation({ source }: { source: string }) {
  const displayMode = source.startsWith("\\[") || source.startsWith("$$")
  const edge = displayMode || source.startsWith("\\") ? 2 : 1
  return <span className={displayMode ? "chat-equation" : undefined} ref={node => {
    if (!node) return
    try {
      temml.render(source.slice(edge, -edge).trim(), node, {
        displayMode, trust: false, throwOnError: true, maxExpand: 200, maxSize: [20, 40],
      })
    } catch {
      node.textContent = source
    }
  }} />
})

function inline(text: string): ReactNode {
  const tokens = /(`[^`\n]{1,500}`|\*\*[^*\n]{1,500}\*\*|\\\([\s\S]{1,2000}?\\\)|\\\[[\s\S]{1,4000}?\\\]|\$\$[\s\S]{1,4000}?\$\$|(?<![\\$])\$(?![\s$])[^$\n]{1,500}(?<!\s)\$(?![\d$]))/g
  return text.split(tokens).map((part, index) => {
    if (index % 2 === 0) return part
    if (part.startsWith("`")) return <Typography as="code" variant="code" key={index}>{part.slice(1, -1)}</Typography>
    if (part.startsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>
    return <Equation key={index} source={part} />
  })
}

function BlockView({ block }: { block: Block }) {
  if (block.kind === "code") {
    const diff = /^(diff|patch)(?:\s|$)/i.test(block.language)
    return diff ? <CodeBlock variant="diff" title="Suggested diff" code={block.text} /> :
      <CodeBlock language={block.language || "Code"} code={block.text} />
  }
  if (block.kind === "heading") return <Typography as="h3" variant="heading">{inline((block.lines[0] ?? "").replace(/^#+ /, ""))}</Typography>
  if (block.kind === "quote") return <Typography as="blockquote" variant="quote">{inline(block.lines.map(line => line.slice(2)).join("\n"))}</Typography>
  if (block.kind === "paragraph") return <Typography>{inline(block.lines.join("\n"))}</Typography>
  const List = block.kind === "ordered" ? "ol" : "ul"
  return <List>{block.lines.map((line, i) => <li key={i}>{inline(line.slice(line.indexOf(" ") + 1))}</li>)}</List>
}

export function MessageBody({ text }: { text: string }) {
  const plain = text.length > 80_000 || text.split("\n", 1001).length > 1000
  return plain ? <Typography>{text}</Typography> : messageBlocks(text).map((block, i) => <BlockView key={i} block={block} />)
}

export function ChatMessage({ text, live = false }: { text: string; live?: boolean }) {
  return (
    <div className="chat-message">
      <MessageBody text={text} />
      {!live && <CopyReply text={text} />}
    </div>
  )
}

export function Prompt({ conversation, id, title, sent, token = "", author = "You" }: {
  conversation: string; id: string; title?(value: string): void; sent?: string; token?: string; author?: string
}) {
  const [result, setResult] = useState<string | null | undefined>(sent)
  const [revision, retry] = useState(0)
  /**
   * @effect Resolve an explicitly retained goal for the visible turn.
   * @effect-deps conversation, id, title, revision, sent, token
   * @effect-side-effects Abort the turn read when the message leaves view.
   * @effect-why-not-loader The user can reveal older messages within a conversation.
   */
  useEffect(() => {
    if (sent) return
    const controller = new AbortController()
    readTurn(token, conversation, id, controller.signal).then(({ turn }) => {
      if (controller.signal.aborted || turn.id !== id) return
      const goal = turn.workOrder?.goal
      if (goal) title?.(goal)
      setResult(goal ?? "")
    }).catch(() => {
      if (!controller.signal.aborted) setResult(null)
    })
    return () => controller.abort()
  }, [conversation, id, title, revision, sent, token])
  if (result === undefined) return <Loading text="Loading message…" />
  if (result === null) return <Button variant="ghost" size="xs" onPress={() => retry(value => value + 1)}>Load message</Button>
  if (!result) return <p className="chat-muted">Original message not retained.</p>
  return (
    <Message author={author} align="end">
      <Bubble variant="muted" align="end" className="chat-user">{result}</Bubble>
    </Message>
  )
}

export function Loading({ text }: { text: string }) {
  return <Status tone="busy" role="status"><Spinner aria-hidden="true" />{text}</Status>
}
