# Code assessment at 28edaf3

The November 24, 2026 assessment traced source, test assertions and local
execution. It excluded product docs and the package description. The
[master plan](../roadmap.md#current-product-sequence) owns the work that follows.

## Local checks

Tests ran on macOS 27.2 arm64 with Bun 1.4.4, Node 26.3.1 and Vitest 4.1.12.
The test checkout used synthetic bindings and loopback access. The browser
probe used Chrome 158.0.8127.88, the built Work UI and intercepted HTTP.

| Command or check | Result |
|---|---|
| `bun run test` | 792 repository and qualification tests across 103 files, plus 8 OpenCode runtime tests across 2 files. All passed. |
| `bun run test:workers --maxWorkers=3` | 675 passed across 101 files in 268 seconds. |
| `bun run typecheck`, `bun run check:config`, `bun run check:quality` | Passed. The ratchets reported 1,002 existing lint identities and 209 existing strict-compiler diagnostics. Telemetry coverage was advisory. |
| `bun run build:ui`, `bun run check:client-bundle` | Passed. |
| `bun scripts/provider-egress-qualification/preflight.ts` | Offline type generation and Wrangler dry-run bundle passed. |

Native Linux image, live integrations and representative model task outcomes
were outside this run. The earlier native and hosted receipts apply to their
recorded candidates. This assessment did not measure cost per accepted task.

## Reproductions

| Finding | Fixture and observation |
|---|---|
| E17 | Extend the [final-reply Worker fixture](../../test/turn-reply-delivery.test.ts#L15) with terminal usage and an ASCII answer. At 98,304 bytes one outbox row was written, four chunks were sent in the first delivery wake, the reservation cleared and the turn returned to idle. At 98,305 bytes the completion record was written, zero rows and zero Slack chunks were produced, and the conversation stayed in `settling` with the reservation held. [Outbox limit](../../src/conversation/final-replies.ts#L56) · [Settlement order](../../src/conversation/turn-execution.ts#L513) |
| E18 | Have a synthetic HTTP endpoint accept a Work submit and drop the response. Across four requests, the retry in the open panel reused the first key. After a second lost response, reload and reopen the same conversation, then reenter the same prompt. Work generated a new key and the fixture accepted a second receipt for that prompt. The Worker suite separately asserts replay, conflict and expiry for the server's key contract. [Composer](../../web/workspace/work-composer.tsx#L17) · [Worker regression](../../test/turns.test.ts#L70) |
| E13–E14 | The earlier assessment established the missing Slack command wiring and cold HTTP publication refusal. Source at `28edaf3` still has both gaps. Work shows Review, sync and patch export. Binding uses HTTP or the configured Slack `!repo` path. New publication uses HTTP. The prior live run proved draft creation, update and completed-receipt replay on its isolated HTTP fixture. [Prior probes](code-assessment-2026-11-23.md#reproductions) · [Work Review](../../web/workspace/work-review.tsx#L142) · [Private HTTP receipt](workspace-private-publication-live-2026-11-23.md) |

## Product comparison

The likely fit is a trusted engineering team operating its own OpenCode
deployment and using Slack for continuing work. Its candidate advantage is
workspace recovery and check evidence tied to a Git commit and tree. The
shared deployment bearer and the handoff between Work, the collector and
GitHub constrain broader use.

On November 24, Cursor's published offering covered Slack follow-ups, PR
handoff and self-hosted execution. GitHub Copilot covered the GitHub-native
task-to-PR workflow and repository automations. OpenHands Agent Canvas offered
self-hosted backends and OpenCode support. These are buyer-workflow comparisons.
The existing R0-23 protocol owns the matched technical comparison and cost
measurement. [Cursor Slack](https://cursor.com/docs/integrations/slack) ·
[Cursor self-hosted execution](https://cursor.com/changelog/self-hosted-machines) ·
[GitHub Copilot cloud agent](https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github) ·
[OpenHands Agent Canvas](https://github.com/OpenHands/OpenHands)
