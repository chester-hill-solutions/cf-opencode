import { copyFile, mkdir, readdir, rm } from "node:fs/promises"
import { resolve } from "node:path"
import { logoSvgMarkup } from "../packages/ui/src/brand"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MarketingPage } from "../web/home"

const root = resolve(import.meta.dir, "..")
const output = resolve(root, "public")
// This directory is generated and ignored; do not upload stale hashed chunks.
await rm(resolve(output, "assets"), { recursive: true, force: true })
await mkdir(resolve(output, "assets"), { recursive: true })
await mkdir(resolve(output, "brand"), { recursive: true })
await mkdir(resolve(output, "onboarding"), { recursive: true })
await mkdir(resolve(output, "ui-kit"), { recursive: true })
await mkdir(resolve(output, "settings"), { recursive: true })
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
      outdir: resolve(output, "assets"),
      target: "browser",
      format: "esm",
      splitting: false,
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    })
  )
)
for (const build of builds) {
  if (!build.success) throw new AggregateError(build.logs, "UI JavaScript build failed")
}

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
  Bun.write(
    resolve(output, "index.html"),
    (await Bun.file(resolve(root, "web/home.html")).text()).replace(
      "<!--marketing-->",
      renderToStaticMarkup(createElement(MarketingPage))
    )
  ),
  copyFile(resolve(root, "web/settings.html"), resolve(output, "settings/index.html")),
  copyFile(resolve(root, "web/workspace.html"), resolve(output, "workspace/index.html")),
  copyFile(resolve(root, "web/ui-kit.html"), resolve(output, "ui-kit/index.html")),
  copyFile(resolve(root, "web/onboarding.html"), resolve(output, "onboarding/index.html")),
  copyFile(resolve(root, "web/verify-email.html"), resolve(output, "verify-email/index.html")),
  copyFile(resolve(root, "web/reset-password.html"), resolve(output, "reset-password/index.html")),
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
console.log(
  "Built Aboiteau marketing, workspace, settings, onboarding, auth, design system and brand assets in public/."
)
