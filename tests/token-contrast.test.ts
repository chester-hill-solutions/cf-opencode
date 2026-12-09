import { test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

/**
 * WCAG contrast ratchet for the Aboiteau design tokens.
 *
 * The tokens live in CSS, so this test parses the real stylesheet instead of a
 * copy: web/styles.css imports the package theme and every local @import is
 * followed. A colour pair implied by the theme but missing from PAIRS fails, as
 * does a pair that drops below its recorded minimum. Known misses are recorded
 * exceptions with a reason and a floor, so they can never quietly get worse and
 * must be removed once the pair passes.
 */

const entry = resolve(import.meta.dir, "..", "web/styles.css")

interface Rule {
  selectors: string[]
  declarations: Map<string, string>
}

function readCss(file: string, seen = new Set<string>()): string {
  const path = resolve(file)
  if (seen.has(path)) return ""
  seen.add(path)
  const source = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
  return source.replace(/@import\s+(?:url\()?\s*["']([^"']+)["']\s*\)?\s*;/g,
    (_, spec: string) => spec.startsWith(".") ? readCss(resolve(dirname(path), spec), seen) : "")
}

function splitSelectors(header: string): string[] {
  const selectors: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < header.length; index++) {
    const char = header[index]
    if (char === "(" || char === "[") depth++
    else if (char === ")" || char === "]") depth--
    else if (char === "," && depth === 0) {
      selectors.push(header.slice(start, index).trim())
      start = index + 1
    }
  }
  selectors.push(header.slice(start).trim())
  return selectors.filter(Boolean)
}

function parseDeclarations(body: string): Map<string, string> {
  const declarations = new Map<string, string>()
  for (const statement of body.split(";")) {
    const colon = statement.indexOf(":")
    if (colon < 0) continue
    const name = statement.slice(0, colon).trim()
    if (name.startsWith("--")) declarations.set(name, statement.slice(colon + 1).trim())
  }
  return declarations
}

function parseRules(css: string): Rule[] {
  const rules: Rule[] = []
  const stack: string[] = []
  let body = ""
  for (const char of css) {
    if (char === "{") {
      stack.push(body.trim())
      body = ""
    } else if (char === "}") {
      const header = stack.pop() ?? ""
      const declarations = header.startsWith("@") ? new Map<string, string>() : parseDeclarations(body)
      if (declarations.size) rules.push({ selectors: splitSelectors(header), declarations })
      body = ""
    } else body += char
  }
  return rules
}

const rules = parseRules(readCss(entry))

function scope(matches: (selectors: string[]) => boolean): Map<string, string> {
  const values = new Map<string, string>()
  for (const rule of rules) {
    if (!matches(rule.selectors)) continue
    for (const [name, value] of rule.declarations) values.set(name, value)
  }
  return values
}

/** The Aboiteau light theme: :root as the workspace declares it, plus its named scope. */
function isRoot(selectors: string[]): boolean {
  return selectors.includes(":root") || selectors.includes('[data-style="aboiteau"]')
}

function resolveToken(values: Map<string, string>, name: string, seen = new Set<string>()): string {
  if (seen.has(name)) throw new Error(`Token ${name} resolves through a cycle`)
  seen.add(name)
  const raw = values.get(name)
  if (raw === undefined) throw new Error(`Token ${name} is not declared in this scope`)
  const reference = /^var\(\s*(--[A-Za-z0-9-]+)\s*(?:,\s*(.+))?\)$/.exec(raw.trim())
  if (!reference) return raw.trim()
  const referenced = reference[1]
  if (referenced === undefined) throw new Error(`Malformed token reference: ${raw}`)
  if (values.has(referenced)) return resolveToken(values, referenced, seen)
  const fallback = reference[2]
  if (fallback !== undefined) return fallback.trim()
  throw new Error(`Token ${referenced} is not declared`)
}

interface Rgb { r: number; g: number; b: number }

function color(value: string, label: string): Rgb {
  const digits = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)?.[1]
  if (!digits) {
    throw new Error(`${label} is not a hex colour: ${value}. Extend the parser before changing the token format.`)
  }
  const hex = digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits
  return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) }
}

function luminance({ r, g, b }: Rgb): number {
  const channel = (value: number) => {
    const c = value / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrastRatio(first: Rgb, second: Rgb): number {
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

type ScopeName = "root" | `accent:${string}`

interface Pair {
  scope: ScopeName
  foreground: string
  background: string
  kind: "text" | "non-text"
  min: number
  rationale: string
  /** The value recorded at review time; contrast may not drop below it. */
  measured?: number
  /** A recorded WCAG miss: the standard still applies, the floor pins today's value. */
  exception?: { reason: string; floor: number }
}

const AA_TEXT = 4.5
const AA_NON_TEXT = 3

const PAIRS: Pair[] = [
  // Foreground tokens against the surface they are named for.
  { scope: "root", foreground: "--foreground", background: "--background", kind: "text", min: AA_TEXT, rationale: "Body text on the page." },
  { scope: "root", foreground: "--card-foreground", background: "--card", kind: "text", min: AA_TEXT, rationale: "Body text on cards." },
  { scope: "root", foreground: "--popover-foreground", background: "--popover", kind: "text", min: AA_TEXT, rationale: "Text in popovers." },
  { scope: "root", foreground: "--primary-foreground", background: "--primary", kind: "text", min: AA_TEXT, rationale: "Text on primary controls." },
  { scope: "root", foreground: "--secondary-foreground", background: "--secondary", kind: "text", min: AA_TEXT, rationale: "Text on secondary controls." },
  { scope: "root", foreground: "--muted-foreground", background: "--muted", kind: "text", min: AA_TEXT, rationale: "Muted text on muted surfaces." },
  { scope: "root", foreground: "--accent-foreground", background: "--accent", kind: "text", min: AA_TEXT, rationale: "Text on accent surfaces." },
  { scope: "root", foreground: "--destructive-foreground", background: "--destructive", kind: "text", min: AA_TEXT, rationale: "Text on destructive controls." },
  { scope: "root", foreground: "--success-foreground", background: "--success", kind: "text", min: AA_TEXT, rationale: "Text on success controls." },
  { scope: "root", foreground: "--info-foreground", background: "--info", kind: "text", min: AA_TEXT, rationale: "Text on info controls." },
  { scope: "root", foreground: "--sidebar-foreground", background: "--sidebar", kind: "text", min: AA_TEXT, rationale: "Sidebar text." },
  { scope: "root", foreground: "--sidebar-primary-foreground", background: "--sidebar-primary", kind: "text", min: AA_TEXT, rationale: "Sidebar primary text." },
  { scope: "root", foreground: "--sidebar-accent-foreground", background: "--sidebar-accent", kind: "text", min: AA_TEXT, rationale: "Sidebar accent text." },
  {
    scope: "root", foreground: "--warning-foreground", background: "--warning", kind: "text", min: AA_TEXT,
    rationale: "Text on warning-filled controls.",
    exception: {
      reason: "Warning chips paint --abo-ink on --abo-yellow (10.50); --warning is used as text on cards (6.30), not as a fill behind --warning-foreground. Revisit if a warning-filled control adopts this pair.",
      floor: 2.377, // measured 2.3777 (reported 2.38)
    },
  },

  // Accent scopes: [data-accent] sets both the strong fill and its ink.
  { scope: "accent:default", foreground: "--abo-accent-ink", background: "--abo-accent-strong", kind: "text", min: AA_TEXT, rationale: "Default accent ink on the strong accent." },
  { scope: "accent:ultramarine", foreground: "--abo-accent-ink", background: "--abo-accent-strong", kind: "text", min: AA_TEXT, rationale: "Ultramarine accent ink on the strong accent." },
  { scope: "accent:vermilion", measured: 4.78, foreground: "--abo-accent-ink", background: "--abo-accent-strong", kind: "text", min: AA_TEXT, rationale: "Vermilion accent ink on the strong accent (measured 4.78)." },
  { scope: "accent:yellow", foreground: "--abo-accent-ink", background: "--abo-accent-strong", kind: "text", min: AA_TEXT, rationale: "Yellow accent ink on the strong accent." },
  { scope: "accent:pink", measured: 4.66, foreground: "--abo-accent-ink", background: "--abo-accent-strong", kind: "text", min: AA_TEXT, rationale: "Pink accent ink on the strong accent (measured 4.66)." },
  { scope: "accent:paper", foreground: "--abo-accent-ink", background: "--abo-accent-strong", kind: "text", min: AA_TEXT, rationale: "Paper accent ink on the strong accent." },
  { scope: "accent:ink", foreground: "--abo-accent-ink", background: "--abo-accent-strong", kind: "text", min: AA_TEXT, rationale: "Ink accent ink on the strong accent." },

  // Text surfaces used outside the -foreground naming convention.
  { scope: "root", foreground: "--muted-foreground", background: "--abo-paper", measured: 5.07, kind: "text", min: AA_TEXT, rationale: "Muted text on the paper brand surface (measured 5.07)." },
  { scope: "root", foreground: "--muted-foreground", background: "--card", kind: "text", min: AA_TEXT, rationale: "Muted text on cards." },
  { scope: "root", foreground: "--muted-foreground", background: "--background", kind: "text", min: AA_TEXT, rationale: "Muted text on the page." },

  // Non-text boundaries (WCAG 1.4.11).
  { scope: "root", foreground: "--input", background: "--card", measured: 3.48, kind: "non-text", min: AA_NON_TEXT, rationale: "Control boundary on cards (measured 3.48)." },
  { scope: "root", foreground: "--ring", background: "--background", kind: "non-text", min: AA_NON_TEXT, rationale: "Focus indicator against the page." },
  {
    scope: "root", foreground: "--border", background: "--background", kind: "non-text", min: AA_NON_TEXT,
    rationale: "Decorative separators and card edges.",
    exception: {
      reason: "The border is a decorative separator, not the only indicator of a control: interactive boundaries use --input (3.48 on card) and --ring (6.76 on page).",
      floor: 1.339, // measured 1.3396 (reported 1.34)
    },
  },
  {
    scope: "root", foreground: "--card", background: "--background", kind: "non-text", min: AA_NON_TEXT,
    rationale: "Adjacent surfaces.",
    exception: {
      reason: "Card and page are intentionally near-identical tints; content is separated by spacing and the border, and controls use --input. Revisit if a card must be identifiable by fill alone.",
      floor: 1.079, // measured 1.0791 (reported 1.08)
    },
  },
]

function pairKey({ scope, foreground, background }: Pick<Pair, "scope" | "foreground" | "background">): string {
  return `${scope}: ${foreground} on ${background}`
}

function accentScopes(): Map<string, Map<string, string>> {
  const root = scope(isRoot)
  const scopes = new Map<string, Map<string, string>>([
    ["root", root],
    ["accent:default", root],
  ])
  for (const rule of rules) {
    for (const selector of rule.selectors) {
      const accent = /^\[data-accent="([^"]+)"\]$/.exec(selector)?.[1]
      if (!accent) continue
      const values = new Map(root)
      for (const [name, value] of rule.declarations) values.set(name, value)
      scopes.set(`accent:${accent}`, values)
    }
  }
  return scopes
}

/** Pairs the theme implies by convention; each one must have an explicit entry above. */
function impliedPairs(): string[] {
  const keys = new Set<string>()
  const root = scope(isRoot)
  if (root.has("--foreground") && root.has("--background")) {
    keys.add(pairKey({ scope: "root", foreground: "--foreground", background: "--background" }))
  }
  for (const name of root.keys()) {
    if (!name.endsWith("-foreground")) continue
    const surface = name.slice(0, -"-foreground".length)
    if (root.has(surface)) keys.add(pairKey({ scope: "root", foreground: name, background: surface }))
  }
  for (const [name, values] of accentScopes()) {
    if (!name.startsWith("accent:")) continue
    if (!values.has("--abo-accent-strong") || !values.has("--abo-accent-ink")) continue
    keys.add(pairKey({ scope: name as ScopeName, foreground: "--abo-accent-ink", background: "--abo-accent-strong" }))
  }
  return [...keys].sort()
}

test("every colour pair implied by the theme has an explicit contrast entry", () => {
  const declared = new Set(PAIRS.map(pairKey))
  const missing = impliedPairs().filter((key) => !declared.has(key))
  if (missing.length) throw new Error(`Missing contrast entries (add them to PAIRS with a threshold and rationale):\n${missing.join("\n")}`)
})

test("the contrast table has no duplicate entries", () => {
  const keys = PAIRS.map(pairKey)
  const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index)
  if (duplicates.length) throw new Error(`Duplicate contrast entries: ${[...new Set(duplicates)].join(", ")}`)
})

function assertPair(ratio: number, pair: Pair): void {
  const key = pairKey(pair)
  if (pair.exception) {
    const { floor, reason } = pair.exception
    if (ratio < floor) throw new Error(`${key}: contrast ${ratio.toFixed(3)} fell below its recorded floor ${floor}. ${reason}`)
    if (ratio >= pair.min) throw new Error(`${key}: contrast ${ratio.toFixed(3)} now meets ${pair.min}; remove the recorded exception. ${reason}`)
    return
  }
  if (ratio < pair.min) throw new Error(`${key}: contrast ${ratio.toFixed(3)} is below ${pair.min}. ${pair.rationale}`)
  const floor = pair.measured === undefined ? undefined : pair.measured - 0.005
  if (floor !== undefined && ratio < floor) {
    throw new Error(`${key}: contrast ${ratio.toFixed(3)} dropped below the recorded ${pair.measured}. Update the table only after reviewing the change.`)
  }
}

test("every declared pair meets its recorded WCAG minimum", () => {
  const scopes = accentScopes()
  for (const pair of PAIRS) {
    const values = scopes.get(pair.scope)
    if (!values) throw new Error(`Unknown scope ${pair.scope} for ${pairKey(pair)}`)
    const ratio = contrastRatio(
      color(resolveToken(values, pair.foreground), pair.foreground),
      color(resolveToken(values, pair.background), pair.background),
    )
    assertPair(ratio, pair)
  }
})
