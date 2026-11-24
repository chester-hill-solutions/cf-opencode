# Code assessment at 14a4229

Assessment of merge commit `14a4229` on November 23, 2026. The
[roadmap](../roadmap.md#current-gate-ledger) owns sequencing and gate status.
The assessment traced checked-in source, test assertions, and local execution.
It excluded product documentation and used synthetic data for external
dependencies.

## Local checks

macOS arm64, Bun 1.4.4, Node 26.3.1, Vitest 4.1.12, Docker 24.0.6, and
Chrome 157.0.8103.79. Docker ran Linux amd64 under emulation.

| Command or check | Result |
|---|---|
| `bun run test` | 773 tests passed across 100 files, plus six OpenCode runtime option tests in one file. |
| `bun run test:workers` | 656 tests passed across 98 files in the local Cloudflare test runtime. |
| `bun run typecheck`, `bun run check:config`, `bun run check:quality` | Passed. The quality gate recorded 1,010 existing lint identities and 213 existing strict compiler diagnostics. |
| `bun run build:ui` and `bun run check:client-bundle` | Passed. |
| `bun scripts/provider-egress-qualification/preflight.ts` | Offline type generation and Wrangler dry-run bundle passed. |
| Chrome via Playwright with intercepted API responses | One flow connected with a fixture token, submitted with a generated idempotency key, read the reply, and reopened it after reload. |
| `bash scripts/smoke-container.sh` | Built image measured 605,075,643 bytes and failed the default 600,000,000-byte cap before runtime startup. |
| `IMAGE_MAX_BYTES=700000000 bash scripts/smoke-container.sh` | Passed with the diagnostic cap. Covered OpenCode and Stow startup, workspace and state archives, lifecycle races, separate account seeding, and restoring workspace identity and S3 data into a fresh local container. |

The local suites needed loopback access. The browser and external service
fixtures measured local handling. Native amd64 release qualification,
end-to-end Slack and GitHub publication, model output quality, and cost per
completed task were outside this run.

## Reproductions

The probes used disposable fixtures, with GitHub fetch, container control,
Slack delivery and storage replaced where appropriate.

| Finding | Trigger and observation |
|---|---|
| E13 | Call `ConversationSlackAdapter.handleControl("!publish", …)` with workspace commands enabled and a recording publish callback. The reply reports an unknown command and the callback count stays at zero. The [command map](../../src/slack-commands.ts#L559) omits the entry. The [adapter](../../src/conversation/slack-adapter.ts#L119) also omits the callback from the services it forwards. |
| E14 | Call the [publish route](../../src/conversation/workspace-publish.ts#L42) with an idle bound fixture and no warm runtime. Expect the observed `409 WORKSPACE_NOT_RUNNING` and zero push calls. With a warm checkout whose head has moved from B to C, including `expectedCommit: B` returns `400 INVALID_PUBLICATION`. The supported request with only a request ID calls push once and stores a receipt for C. If push succeeds and GitHub lookup returns 503, the route returns `502 GITHUB_UNAVAILABLE` with zero receipt writes. |
| E15 | Call [Slack ingress](../../src/slack-ingress.ts#L140) with a locally signed app mention and a fake Conversation Durable Object that returns 503. The initial response is 200. Draining the background tasks observes the successful registry write and the one failed dispatch, with zero redispatch calls. |
| E16 | Run both smoke invocations above against the same checked-in Dockerfile. The default size gate fails. Raising only its test threshold allows all runtime assertions to complete. |

The earlier [isolated private-draft run](workspace-private-publication-live-2026-11-23.md)
verified HTTP publication and replay in its own fixture. Its observed revision
match and recorded cost apply to that run.
