export const MAX_SLACK_REPLY_BYTES = 256 * 1024
export const MAX_SLACK_REPLY_SEGMENT_CHARS = 3900
export const MAX_SLACK_REPLY_SEGMENTS = 96
export const MAX_SLACK_REPLY_SEGMENT_BYTES = 512 * 1024
export const SLACK_REPLY_TOO_LARGE_FALLBACK = "The full reply is too large for Slack. Open this turn in Work to read the retained reply."

interface CodeFence {
  delimiter: string
  openingLine: string
  newline: "\n" | "\r\n"
}

/** Prepare bounded Slack-native Markdown segments without changing Work's retained reply. */
export function prepareSlackReplySegments(text: string): { segments: string[]; text: string } {
  const encoder = new TextEncoder()
  if (encoder.encode(text).byteLength > MAX_SLACK_REPLY_BYTES) return fallback()
  if (text.length === 0) return { segments: [], text }

  const segments = new MarkdownSegmentBuilder().build(text)
  if (!segments || segments.length > MAX_SLACK_REPLY_SEGMENTS ||
    segments.some(segment => segment.length > MAX_SLACK_REPLY_SEGMENT_CHARS) ||
    segments.some(segment => segment.trim().length === 0) ||
    segments.reduce((total, segment) => total + encoder.encode(segment).byteLength, 0) > MAX_SLACK_REPLY_SEGMENT_BYTES) {
    return fallback()
  }
  return { segments, text }
}

function fallback(): { segments: string[]; text: string } {
  return { segments: [SLACK_REPLY_TOO_LARGE_FALLBACK], text: SLACK_REPLY_TOO_LARGE_FALLBACK }
}

class MarkdownSegmentBuilder {
  private readonly segments: string[] = []
  private current = ""
  private hasSource = false
  private fence: CodeFence | undefined

  build(text: string): string[] | undefined {
    for (const line of sourceLines(text)) if (!this.appendLine(line)) return undefined
    if (this.hasSource && !this.flush(false)) return undefined
    return this.segments
  }

  private appendLine(line: string): boolean {
    const newline = line.endsWith("\r\n") ? "\r\n" : "\n"
    const content = line.replace(/\r?\n$/, "")
    const opening = this.fence ? undefined : openFence(content, newline)
    const closing = this.fence ? closesFence(content, this.fence) : false
    if (opening || closing) return this.appendControlLine(line, opening, closing)
    return this.appendText(this.fence ? line : neutralizeSlackNotifications(line))
  }

  private appendText(source: string): boolean {
    let remaining = source
    while (remaining.length > 0) {
      const available = this.availableCharacters()
      if (this.shouldStartFreshLine(remaining, available)) {
        if (!this.flush(true)) return false
        continue
      }
      if (available <= 0) {
        if (!this.flush(true)) return false
        continue
      }
      if (remaining.length <= available) {
        this.current += remaining
        this.hasSource = true
        return true
      }
      const preferred = preferredCut(remaining, available)
      const cut = safeContinuationCut(remaining, preferred, this.fence)
      if (cut < 1) {
        if (!this.flush(true)) return false
        continue
      }
      this.current += remaining.slice(0, cut)
      this.hasSource = true
      if (!this.flush(true)) return false
      remaining = remaining.slice(cut)
    }
    return true
  }

  private appendControlLine(line: string, opening?: CodeFence, closing = false): boolean {
    if (!this.controlLineFits(line, opening, closing) && this.hasSource && !this.flush(true)) return false
    if (!this.controlLineFits(line, opening, closing)) return false
    this.current += line
    this.hasSource = true
    if (opening) this.fence = opening
    if (closing) this.fence = undefined
    return true
  }

  private controlLineFits(line: string, opening?: CodeFence, closing = false): boolean {
    const nextFence = closing ? undefined : opening ?? this.fence
    const nextContent = this.current + line
    return nextContent.length + this.worstSuffix(nextFence) <= MAX_SLACK_REPLY_SEGMENT_CHARS
  }

  private availableCharacters(): number {
    return MAX_SLACK_REPLY_SEGMENT_CHARS - this.current.length - this.worstSuffix(this.fence)
  }

  private shouldStartFreshLine(remaining: string, available: number): boolean {
    return this.hasSource && remaining.length > available && remaining.length <= this.freshCapacity()
  }

  private freshCapacity(): number {
    const start = this.prefix(this.fence)
    const reservedClose = this.worstSuffix(this.fence)
    return MAX_SLACK_REPLY_SEGMENT_CHARS - start.length - reservedClose
  }

  private prefix(active: CodeFence | undefined): string {
    return active ? `${active.openingLine}${active.newline}` : ""
  }

  private worstSuffix(active: CodeFence | undefined): number {
    return active ? active.delimiter.length + active.newline.length : 0
  }

  private flush(reopen: boolean): boolean {
    if (!this.hasSource) return false
    const closed = this.current + this.suffixText(this.current, this.fence)
    if (closed.length > MAX_SLACK_REPLY_SEGMENT_CHARS || this.segments.length >= MAX_SLACK_REPLY_SEGMENTS) return false
    this.segments.push(closed)
    this.current = reopen ? this.prefix(this.fence) : ""
    this.hasSource = false
    return this.current.length <= MAX_SLACK_REPLY_SEGMENT_CHARS
  }

  private suffixText(value: string, active: CodeFence | undefined): string {
    if (!active) return ""
    return `${value.endsWith("\n") ? "" : active.newline}${active.delimiter}`
  }

}

function sourceLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function openFence(line: string, newline: "\n" | "\r\n"): CodeFence | undefined {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
  if (!match || !match[1]) return undefined
  if (match[1][0] === "`" && match[2]?.includes("`")) return undefined
  return { delimiter: match[1], openingLine: line, newline }
}

function closesFence(line: string, active: CodeFence): boolean {
  return Boolean(closingFenceMatch(line, active))
}

function closingFenceMatch(line: string, active: CodeFence): RegExpMatchArray | null {
  const match = line.match(/^ {0,3}(`+|~+)[ \t]*$/)
  if (!match?.[1] || match[1][0] !== active.delimiter[0] || match[1].length < active.delimiter.length) return null
  return match
}

function preferredCut(text: string, maximum: number): number {
  const lowerBound = Math.floor(maximum / 2)
  const lineBreak = text.lastIndexOf("\n", maximum - 1) + 1
  if (lineBreak >= lowerBound) return safeCut(text, lineBreak)
  const space = text.lastIndexOf(" ", maximum - 1) + 1
  if (space >= lowerBound) return safeCut(text, space)
  return safeCut(text, maximum)
}

function safeContinuationCut(text: string, cut: number, fence: CodeFence | undefined): number {
  if (!fence || cut < 1) return cut
  const continuation = sourceLines(text.slice(cut))[0]
  const firstLine = continuation?.replace(/\r?\n$/, "") ?? ""
  const closing = closingFenceMatch(firstLine, fence)
  if (!closing) return cut
  const adjusted = safeCut(text, cut - closing[0].length)
  if (adjusted < 1) return 0
  const adjustedLine = sourceLines(text.slice(adjusted))[0]?.replace(/\r?\n$/, "") ?? ""
  return closingFenceMatch(adjustedLine, fence) ? 0 : adjusted
}

function safeCut(text: string, cut: number): number {
  if (cut > 0 && cut < text.length && text.charCodeAt(cut - 1) === 0x0d && text.charCodeAt(cut) === 0x0a) return cut - 1
  if (cut > 0 && cut < text.length && isHighSurrogate(text.charCodeAt(cut - 1)) && isLowSurrogate(text.charCodeAt(cut))) return cut - 1
  return cut
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff
}

function neutralizeSlackNotifications(text: string): string {
  return text.replace(/<(?=[@!][^<>\r\n]*>)/g, "&lt;")
}
