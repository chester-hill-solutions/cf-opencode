import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const read = (name: string) => readFileSync(join(root, name), "utf8")
const home = read("public/index.html")
const guide = read("README.md")

test("the static homepage offers setup, self-hosting and a scoped harness without a session", () => {
  const main = home.match(/<main[^>]*>([\s\S]*)<\/main>/)?.[1] ?? ""
  expect(main.match(/<h1\b/g)).toHaveLength(1)
  expect(main).toContain('href="/onboarding/"')
  expect(main).toContain('href="/settings/"')
  expect(main).toContain('#deploy-workers-builds-no-local-docker"')
  expect(main).toContain('/integrations/harness/README.md"')
  for (const [, fragment] of main.matchAll(/href="#([^"]+)"/g)) expect(main).toContain(`id="${fragment}"`)
})

test("the static homepage distinguishes GitHub metadata from an agent's code and publish access", () => {
  const controls = home.match(/<dt>Keep publication separate<\/dt>\s*<dd>([^<]+)<\/dd>/)?.[1] ?? ""
  expect(controls).toContain("Connecting GitHub for metadata in Settings doesn’t grant code access.")
  expect(controls).toContain("separate code and publish connection for that agent")
  expect(controls).toContain("You can review a patch without publishing it.")
})

test("homepage sharing and canonical links point to the configured deployment", () => {
  const configured = read("wrangler.jsonc").match(/"APP_ORIGIN"\s*:\s*"([^"]+)"/)
  if (!configured?.[1]) throw new Error("Missing APP_ORIGIN")
  const { origin } = new URL(configured[1])
  expect(home).toContain(`<link rel="canonical" href="${origin}/"`)
  expect(home).toContain(`property="og:url" content="${origin}/"`)
  expect(home).toContain(`property="og:image" content="${origin}/brand/ink-field.png"`)
  expect(home).toMatch(/name="description" content="[^"]+"/)
  expect(home).not.toContain("noindex")
})

test("branch client instructions use the scoped MCP command and a secret reference", () => {
  const harness = read("integrations/harness/README.md")
  const command = harness.match(/^codex mcp add .+$/m)?.[0] ?? ""
  expect(command).toContain("/mcp/branches")
  expect(command).toContain("--bearer-token-env-var ABOITEAU_BRANCH_TOKEN")
  for (const source of [home, guide]) {
    expect(source.replace(/\\\n\s*/g, "")).toContain(command)
  }
})

test("one task leads the homepage, sharing metadata and first run", () => {
  const hero = home.match(/<section class="marketing-hero"[\s\S]*?<\/section>/)?.[0] ?? ""
  const workflow = home.match(/<section id="how-it-works"[\s\S]*?<\/section>/)?.[0] ?? ""
  const descriptions = [...home.matchAll(/(?:name="(?:twitter:)?description"|property="og:description") content="([^"]+)"/g)]
  expect(descriptions).toHaveLength(3)
  expect(new Set(descriptions.map(match => match[1])).size).toBe(1)
  const titles = [...home.matchAll(/(?:name="twitter:title"|property="og:title") content="([^"]+)"/g)]
  expect(titles).toHaveLength(2)
  for (const title of titles) expect(home).toContain(`<title>${title[1]}</title>`)
  expect(hero).toContain('href="/onboarding/"')
  expect(hero).toContain('href="#how-it-works"')
  expect(hero).toContain("client.test.ts")
  expect(workflow).toContain("without a repository")
  expect(workflow).toContain("Download patch")
  expect(workflow).toMatch(/Settings.*Save branch.*Add work order details.*Send request.*Review workspace/s)
  expect(home).toMatch(/verified creator.*Request response.*Once the cost settles.*current reply/s)
  const first = guide.split("## Connect a branch client")[0] ?? ""
  expect(first).toMatch(/one agent/i)
  expect(first).toContain("Reopen the same conversation")
  const homepage = [hero, workflow, ...descriptions.map(match => match[1] ?? "")]
  for (const text of [first, ...homepage]) {
    expect(text).not.toMatch(/parallel|two\s+branches|worker\s+to|#harness"/i)
  }
  for (const text of homepage) expect(text).not.toMatch(/delegate/i)

  // A person can delegate one task. The first run must not pitch agents delegating to each other.
  const intro = first.replace(/\s+/g, " ")
  expect(intro).not.toMatch(/\b(?:multi[- ]?agents?|sub[- ]?agents?|agent[- ]to[- ]agent|another agent|(?:two|multiple|other|several) agents)\b/i)
  expect(intro).not.toMatch(/\bagents? (?:(?:can|will|to) )?delegat/i)
  expect(home).toContain('<details id="harness"')
  expect(home).toContain("Optional branch access over MCP")
  expect(guide).toContain("[Connect a branch client](#connect-a-branch-client)")
})
