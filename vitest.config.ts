import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { once } from "node:events"
import { Response } from "miniflare"
import { defineConfig } from "vitest/config"
import { cloudflareTest } from "@cloudflare/vitest-plugin"

const image = process.env.WORK_CHECK_IMAGE
// Keep the live cgroup witness in the same collector across both messages.
function workCheck(image: string) {
  const child = spawn("bun", ["--no-env-file", "--no-install", "bench/hybrid/standalone/work-check-receipt.ts"], {
    timeout: 90000, stdio: ["pipe", "pipe", "inherit"],
    env: { PATH: process.env.PATH, WORK_CHECK_IMAGE: image, WORK_CHECK_CASE: process.env.WORK_CHECK_CASE },
  })
  const closed = once(child, "close")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return async (body: string, final: boolean) => {
    child.stdin.write(body + "\n")
    if (final) child.stdin.end()
    const line = await lines.next()
    if (line.done) throw new Error("Missing check response")
    if (final && (!(await lines.next()).done || (await closed)[0] !== 0)) throw new Error("Collector failed")
    return new Response(line.value)
  }
}

let collector: ReturnType<typeof workCheck> | undefined
let phase = "/collect"

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        serviceBindings: image ? {
          async WORK_CHECK(request) {
            if (new URL(request.url).pathname !== phase || !phase) throw new Error("Unexpected check dispatch")
            const hold = phase === "/collect" && ["ambiguous-stop", "collector-loss"].includes(process.env.WORK_CHECK_CASE ?? "")
            phase = ""
            collector ??= workCheck(image)
            const response = await collector(await request.text(), !hold)
            if (hold) phase = "/cleanup"
            return response
          },
        } : {},
        bindings: {
          WORK_CHECK_IMAGE: image ?? "",
          WORK_CHECK_CASE: process.env.WORK_CHECK_CASE ?? "",
          WORKSPACE_PINNED_STARTS: "true",
          OPERATOR_TOKEN: "test-token",
          GITHUB_APP_ID: "12345",
          GITHUB_APP_SLUG: "fixture-app",
          GITHUB_APP_CLIENT_ID: "Iv1.test_123",
          GITHUB_APP_CLIENT_SECRET: "test-only-github-client",
          GITHUB_REVIEW_WEBHOOK_KEY: "synthetic-github-review-webhook-key-32-bytes-minimum",
          GITHUB_REVIEW_PROVIDER: JSON.stringify({ model: "fixture-model", inputUSDPerMillion: 0.02, outputUSDPerMillion: 0.04 }),
          HARNESS_FEEDBACK_REPOSITORY: "example/feedback-fixture",
          HARNESS_FEEDBACK_GITHUB_TOKEN: "synthetic-issues-token",
          HARNESS_FEEDBACK_REPORT_TOKEN: "synthetic-report-token-at-least-32-characters",
          HARNESS_FEEDBACK_WEBHOOK_SECRET: "synthetic-feedback-webhook-secret-at-least-32-characters",
          SLACK_SIGNING_SECRET: "test-secret",
          SLACK_BOT_TOKEN: "xoxb-test",
          SLACK_BOT_USER_ID: "UBOT",
          SLACK_FINAL_REPLY_FORMAT: "markdown",
          WORKSPACE_STATUS_CONNECTIONS: JSON.stringify([{ workspace: "outreach-team", label: "Outreach Team", url: "https://metrics.example.test/workspaces/outreach-team/status" }]),
          WORKSPACE_STATUS_PROVIDERS: JSON.stringify([{ id: "metrics", label: "Metrics", origin: "https://metrics.example.test", workspacePath: "/workspaces/", statusPath: "/workspaces/{workspace}/status" }]),
          VAULT_MASTER_KEY: "aa".repeat(32),
        },
      },
    }),
  ],
  test: {
    provide: { coldPatchFixture: process.env.COLD_PATCH_FIXTURE },
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/helpers/tenancy-setup.ts"],
  },
})
