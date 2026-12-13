import { Check, Copy } from "lucide-react"
import { useState, type ReactNode } from "react"
import { Button, CodeBlock, Typography } from "@aboiteau/ui"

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

function CopyText({ text, label }: { text: string; label: string }) {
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

function inline(text: string): ReactNode {
  return text.split(/(`[^`\n]{1,500}`|\*\*[^*\n]{1,500}\*\*)/g).map((part, index) => {
    if (index % 2 === 0) return part
    return part.startsWith("`") ? <Typography as="code" variant="code" key={index}>{part.slice(1, -1)}</Typography> : <strong key={index}>{part.slice(2, -2)}</strong>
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

export function ChatMessage({ text, live = false }: { text: string; live?: boolean }) {
  const plain = text.length > 80_000 || text.split("\n", 1001).length > 1000
  return (
    <div className="chat-message">
      {plain ? <Typography>{text}</Typography> : messageBlocks(text).map((block, i) => <BlockView key={i} block={block} />)}
      {!live && <CopyText text={text} label="Copy reply" />}
    </div>
  )
}
