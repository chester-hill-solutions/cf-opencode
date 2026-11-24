# Slack reply after interruption — 2026-11-23

## Attribution

The earlier [stop-after-restart qualification](workspace-stop-reconnect-live-2026-11-23.md)
retained separate assistant replies for its two turns. Reading each turn's
`GET /turns/:id/reply` and matching the text against Slack established which
turn produced each message.

| Turn | Retained reply | Slack timestamp |
| --- | --- | --- |
| Interrupted `turn_1a64d22d-0268-41a9-b773-888c4e6e0b55` | `I'll read the README first, then ask.` | `1795469345.008459` |
| Queued `turn_c3cc0a51-2f26-4d55-a15b-43a93e6daade` | `ABOITEAU_STOP_RECONNECT_OK` | `1795469360.270059` |

Settlement queued accumulated assistant text before releasing accounting
ownership, even when the execution log had verified interruption. The final
reply outbox posted that text once the hold cleared. The fix keeps it in turn
history and suppresses Slack final text after a verified stop. It also retires
pending outbox rows owned by a verified stopped turn. Older rows resolve their
owner by matching reservation and session. A completed answer remains eligible
when a stop request loses the race to normal completion.

## Local regression

The focused Worker suite covers a verified interruption with partial text and
retained history, a requested stop that loses to natural completion, and a
legacy pending row surviving outbox recreation. Existing tests exercised normal
acknowledgement, transient Slack failures, frozen reply targets and chunk retry.
All 38 focused Worker tests, TypeScript checks and `bun run check:quality`
passed.

## Isolated `cf` verification

`cf deploy` ran candidate `2de09ba1-9c76-4537-8945-78f3c2d1a769` against this
repository's public `main` at `b6e7d785cb4e0153895ec401cbf374220b5ec1ea`.
The dedicated fixture produced `ABOITEAU_INTERRUPTED_DRAFT` and waited for a
question answer. A follow-up was queued before the authenticated test probe
aborted the controller. One signed synthetic Slack `!stop` preserved the
queue entry and dispatched hold. The original turn settled as a verified
cancellation at `21:41:29.318Z`.

| Observation | Result |
| --- | --- |
| Stopped turn `turn_9c0a3190-74c0-40db-aa93-923f0efe21ee` | Retained reply still contained `ABOITEAU_INTERRUPTED_DRAFT`. Slack had zero copies of it. The outbox had no row for that turn. |
| Pre-queued `turn_8c88f5b7-26c4-4d07-9c0f-4385b268f789` | Completed in the same OpenCode session. Slack delivered `ABOITEAU_SLACK_FINAL_REPLY_OK` once at `1795470114.840779`. Its outbox row was acknowledged as delivered. |
| Accounting | Two scoped turns recorded `$0.00093733`. The isolated ledger finished with zero held usage. |

The probe exposed scoped outbox metadata only. Slack commands used signed
synthetic inputs and the bot delivered replies to the live test thread.

## Teardown

The fixture card's buttons were removed, the test runtime checkpointed and
stopped, and its budget returned to `$0.01` with zero held usage. `cf` removed
the temporary Slack bindings, retired the candidate, and restored 100% of
isolated traffic to version `930994c0-f4f5-4a81-9e0e-00c2b3a4a416` under
deployment `58a80845-bfae-4294-8f97-6522647c16d6`.
