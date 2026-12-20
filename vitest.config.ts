import { execFileSync } from "node:child_process"
import { Response } from "miniflare"
import { defineConfig } from "vitest/config"
import { cloudflareTest } from "@cloudflare/vitest-plugin"

const image = process.env.WORK_CHECK_IMAGE
let collected = false

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        serviceBindings: image ? {
          async WORK_CHECK(request) {
            if (collected) throw new Error("Second check dispatch")
            collected = true
            const body = execFileSync("bun", ["--no-env-file", "--no-install", "bench/hybrid/standalone/work-check-receipt.ts"], {
              input: await request.text(), timeout: 90000, env: { PATH: process.env.PATH, WORK_CHECK_IMAGE: image, WORK_CHECK_CASE: process.env.WORK_CHECK_CASE },
            })
            return new Response(body.toString())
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
