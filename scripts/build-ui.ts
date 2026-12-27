import { copyFile, mkdir, readdir, rm } from "node:fs/promises"
import { resolve } from "node:path"
import { logoSvgMarkup } from "../packages/ui/src/brand"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { z } from "zod"
import { MarketingPage } from "../web/home"

const root = resolve(import.meta.dir, "..")
const output = resolve(root, "public")
const configuration = Bun.JSONC.parse(await Bun.file(resolve(root, "wrangler.jsonc")).text())
const { vars } = z.object({ vars: z.object({ APP_ORIGIN: z.httpUrl() }) }).parse(configuration)
const origin = new URL(vars.APP_ORIGIN).origin

/**
 * One document shell for every page.
 *
 * Page files hold only their body behind a `<!--head-->` marker; the head is
 * generated here so charset/viewport/theme/font/stylesheet lines have exactly
 * one source. Per-page differences are inputs to the table, never copies.
 */
type Page = {
  source: string
  output: string
  title: string
  entry: string
  description?: string
  robots?: boolean
  canonical?: string
  social?: { title: string; description: string; url: string; image?: string; imageAlt?: string }
  preloadFont?: boolean
  marketing?: boolean
}

const homeTitle = "Aboiteau · Accountable delegation for coding work"
const homeDescription = "Run a coding agent in your Cloudflare account. Set limits, return to the same work and review the exact change before you decide what to keep."

const pages: Page[] = [
  {
    source: "web/home.html",
    output: "index.html",
    title: homeTitle,
    description: homeDescription,
    entry: "home-auth",
    canonical: origin + "/",
    social: {
      title: homeTitle,
      description: homeDescription,
      url: origin + "/",
      image: origin + "/brand/ink-field.png",
      imageAlt: "Aboiteau ink field brand artwork",
    },
    preloadFont: true,
    marketing: true,
  },
  {
    source: "web/onboarding.html",
    output: "onboarding/index.html",
    title: "Aboiteau · Get started",
    description: "Connect a provider in Settings, pick your model and start a conversation with Aboiteau.",
    entry: "onboarding",
  },
  { source: "web/settings.html", output: "settings/index.html", title: "Aboiteau · Settings", entry: "settings", robots: true },
  { source: "web/chat.html", output: "chat/index.html", title: "Aboiteau · Chat", entry: "workspace", robots: true },
  { source: "web/workspace.html", output: "workspace/index.html", title: "Aboiteau · Work", entry: "workspace", robots: true },
  { source: "web/ui-kit.html", output: "ui-kit/index.html", title: "Aboiteau · Design system", entry: "ui-kit" },
  { source: "web/verify-email.html", output: "verify-email/index.html", title: "Aboiteau · Verify email", entry: "verify-email", robots: true },
  { source: "web/reset-password.html", output: "reset-password/index.html", title: "Aboiteau · Reset password", entry: "reset-password", robots: true },
]

function pageHead(page: Page): string {
  const lines = [
    "<!doctype html>",
    '<html lang="en" data-style="aboiteau">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '    <meta name="theme-color" content="#F6EEDD" />',
    `    <title>${page.title}</title>`,
  ]
  if (page.description) lines.push(`    <meta name="description" content="${page.description}" />`)
  if (page.entry === "verify-email" || page.entry === "reset-password") {
    lines.push('    <meta name="referrer" content="no-referrer" />')
  }
  if (page.robots) lines.push('    <meta name="robots" content="noindex" />')
  if (page.social) {
    const { title, description, url, image, imageAlt } = page.social
    lines.push(
      `    <meta property="og:title" content="${title}" />`,
      `    <meta property="og:description" content="${description}" />`,
      '    <meta property="og:type" content="website" />',
      `    <meta property="og:url" content="${url}" />`,
    )
    if (image) lines.push(`    <meta property="og:image" content="${image}" />`)
    if (imageAlt) lines.push(`    <meta property="og:image:alt" content="${imageAlt}" />`)
    lines.push(
      '    <meta name="twitter:card" content="summary_large_image" />',
      `    <meta name="twitter:title" content="${title}" />`,
      `    <meta name="twitter:description" content="${description}" />`,
    )
  }
  if (page.canonical) lines.push(`    <link rel="canonical" href="${page.canonical}" />`)
  lines.push('    <link rel="icon" href="/brand/logo.svg" type="image/svg+xml" />')
  if (page.preloadFont) {
    lines.push(
      '    <link rel="preload" href="/brand/dm-sans-latin-variable.woff2" as="font" type="font/woff2" crossorigin />',
    )
  }
  lines.push(
    '    <link rel="stylesheet" href="/assets/styles.css" />',
    `    <script type="module" src="/assets/${page.entry}.js"></script>`,
    "  </head>",
  )
  return lines.join("\n")
}

async function renderPage(page: Page): Promise<string> {
  const source = await Bun.file(resolve(root, page.source)).text()
  if (!source.includes("<!--head-->")) throw new Error(`${page.source}: missing <!--head--> marker`)
  const html = source.replace("<!--head-->", pageHead(page))
  return page.marketing
    ? html.replace("<!--marketing-->", renderToStaticMarkup(createElement(MarketingPage)))
    : html
}

// This directory is generated and ignored; do not upload stale hashed chunks.
await rm(resolve(output, "assets"), { recursive: true, force: true })
await mkdir(resolve(output, "assets"), { recursive: true })
await mkdir(resolve(output, "brand"), { recursive: true })
await mkdir(resolve(output, "onboarding"), { recursive: true })
await mkdir(resolve(output, "ui-kit"), { recursive: true })
await mkdir(resolve(output, "settings"), { recursive: true })
await mkdir(resolve(output, "chat"), { recursive: true })
await mkdir(resolve(output, "workspace"), { recursive: true })
await mkdir(resolve(output, "verify-email"), { recursive: true })
await mkdir(resolve(output, "reset-password"), { recursive: true })

const entries = [
  resolve(root, "web/settings.tsx"),
  resolve(root, "web/ui-kit.tsx"),
  resolve(root, "web/onboarding.tsx"),
  resolve(root, "web/workspace.tsx"),
  resolve(root, "web/verify-email.tsx"),
  resolve(root, "web/reset-password.tsx"),
  resolve(root, "web/home-auth.ts"),
]
// One bundle per page: a shared chunk would make the settings page download the
// gallery's chart, carousel and overlay dependencies.
const builds = await Promise.all(
  entries.map((entrypoint) =>
    Bun.build({
      entrypoints: [entrypoint],
      metafile: true,
      target: "browser",
      format: "esm",
      splitting: false,
      minify: true,
      publicPath: "/assets/",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    })
  )
)
const entriesToWrite = builds.map(build => {
  if (!build.success) throw new AggregateError(build.logs, "UI JavaScript build failed")
  if (!build.metafile) throw new Error("Missing UI dependency graph")
  const backend = Object.keys(build.metafile.inputs).find(path => /(?:^|\/)blood\/|\.wasm$/i.test(path))
  if (backend) throw new Error("Server-only UI dependency: " + backend)
  const [entry] = build.outputs
  if (build.outputs.length !== 1 || entry?.kind !== "entry-point") {
    throw new Error("Unexpected UI assets: " + build.outputs.map(asset => asset.path).join(", "))
  }
  return entry
})

// Keep all outputs in memory until every page passes the dependency check.
await Promise.all(entriesToWrite.map(entry => Bun.write(resolve(output, "assets", entry.path), entry)))

const css = Bun.spawnSync(
  [
    process.execPath,
    resolve(root, "node_modules/@tailwindcss/cli/dist/index.mjs"),
    "-i",
    resolve(root, "web/styles.css"),
    "-o",
    resolve(output, "assets/styles.css"),
    "--minify",
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" }
)
if (css.exitCode !== 0) throw new Error("UI CSS build failed")

await Promise.all([
  ...pages.map(async (page) => Bun.write(resolve(output, page.output), await renderPage(page))),
  copyFile(
    resolve(
      root,
      "node_modules/@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2"
    ),
    resolve(output, "brand/dm-sans-latin-variable.woff2")
  ),
  copyFile(
    resolve(root, "node_modules/@fontsource-variable/dm-sans/LICENSE"),
    resolve(output, "brand/DM-Sans-LICENSE.txt")
  ),
])
for (const file of await readdir(resolve(root, "packages/ui/assets"))) {
  if (file === "logo-approved-reference.png") continue
  await copyFile(resolve(root, "packages/ui/assets", file), resolve(output, "brand", file))
}
await Bun.write(resolve(output, "brand/logo.svg"), logoSvgMarkup())
const audit = Bun.spawnSync([process.execPath, resolve(root, "scripts/check-client-bundle.mjs")], {
  cwd: root, stdout: "inherit", stderr: "inherit",
})
if (audit.exitCode !== 0) throw new Error("UI asset audit failed")
console.log(
  "Built Aboiteau marketing, workspace, settings, onboarding, auth, design system and brand assets in public/."
)
