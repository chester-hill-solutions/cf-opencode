# First Slack stop after controller restart — 2026-11-23

`cf deploy` ran this checkout on the isolated qualification Worker at version
`c2f32990-9863-458e-81ee-9c48dbb0ca53`. The workspace bound to this repository's
public `main` at `b6e7d785cb4e0153895ec401cbf374220b5ec1ea`. The test used the
existing isolated container image and OpenCode connection. Signed test events
entered the isolated Slack handler directly. Slack API readback confirmed bot
delivery in the dedicated channel.

## Controller restart with waiting work

The original OpenCode turn `turn_1a64d22d-0268-41a9-b773-888c4e6e0b55` was
running with an open question and a dispatched `$0.10` hold. The second request
was already queued as `turn_c3cc0a51-2f26-4d55-a15b-43a93e6daade`, with queue
entry `3e4991c8-4827-4737-b5b9-ff2ef02b9a70`.

The authenticated test probe checked those preconditions before aborting the
controller. It moved the existing observation wake past the restart window so
the first stop would exercise reconnection. The abort returned HTTP 500 and the
controller's in-memory identity changed. The stop handler and observation job
used the product paths.

## First stop and queue preservation

One `!stop` recorded `waiting_for_runtime` at `2026-11-23T21:28:59.282Z` on the
original turn. Its queue entry, queued turn, session, and dispatched reservation
were identical to their pre-restart values. Slack acknowledged the pending stop
and explained that queued follow-ups would stay in place until usage settled.

The normal observation job reconnected and sent the pending stop. The original
turn reported verified interruption, `cancelled`, and `stop_settled` at
`2026-11-23T21:29:03.977Z`. The pre-queued turn then completed in the same
session. The CLI showed the original two turn IDs and no extra turn. Slack
returned exactly one follow-up answer at `21:29:20.270Z`. The isolated ledger
recorded `$0.00097832` across both turns and finished with zero outstanding holds.

Slack also posted partial text from the interrupted turn after settlement.
The attribution and subsequent fix have separate receipts.
[Slack reply after interruption](workspace-slack-final-reply-live-2026-11-23.md).

## Local checks

The 44 focused Bun tests and 36 focused Worker tests passed. The Worker
regression restarts the controller, verifies that the first stop records a
request before contacting the runtime, and drives observation twice to verify
that it sends a single interrupt. TypeScript projects and `bun run check:quality`
passed.

## Teardown

The test question's buttons were cleared and the runtime checkpointed and
stopped. The isolated budget returned to `$0.01` with zero outstanding holds.
`cf` removed the temporary Slack secrets, retired both test versions, and
confirmed that the original version `930994c0-f4f5-4a81-9e0e-00c2b3a4a416`
served 100% of traffic under deployment `fd61840e-e862-4731-9788-a3b8f1d592ce`.
