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
