# Hosted Actionable Status — 2026-11-23

The isolated qualification Worker ran the current checkout against this
repository's public `main` at `b6e7d785cb4e0153895ec401cbf374220b5ec1ea`.
`cf` deployed the Worker and Work browser assets from the working tree based on
that commit. The final qualification version was
`03b0a760-cc1d-40b8-a545-33e5d030747d`. The Worker kept the existing isolated
container image. The candidate added an authenticated restart probe restricted
to the new test conversation.

## Controller restart

The synthetic task opened a question in an active, repository-bound OpenCode
turn. Work and the CLI showed **Turn started** at `2026-11-23T21:01:01.485Z`
with an active `$0.10` hold. The fixture tested retention of that recorded
milestone. It did not produce a persisted execution-step milestone before the
question.

An initial probe returned HTTP 409 while the active controller still ran the
preceding version during Cloudflare's deferred update window. Both the deferred
update and the subsequent explicit `DurableObjectState.abort()` changed the
controller's in-memory identity. The abort returned HTTP 500. Afterward, Work
and the CLI showed the same active turn, OpenCode session, repository binding,
and exact progress timestamp, with the hold still present. Slack returned the
same timestamp in its `!status` reply.
[Cloudflare code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/).

## Stop and follow-up

The first Slack `!stop` after abort replied that no runtime was running and
did not record a stop request. The turn and hold remained active. The runtime
was reachable through the questions API before a deliberate retry, and the
queue was empty. A later run qualified the fix with a follow-up already queued.
[First-stop qualification](workspace-stop-reconnect-live-2026-11-23.md).

| Observation | Receipt |
| --- | --- |
| Stop requested | `21:08:52.773Z`, original turn `turn_330cc33f-b1c5-4776-ac0a-862c14212610`, `stop_requested`, `$0.10` still held |
| Interruption verified | `21:08:55.176Z`, original turn's retained cancellation record |
| Accounting settled | `21:08:55.382Z`, original turn `cancelled`, `stop_settled`, `$0` reserved |
| Follow-up | Two deliveries of the same event accepted one distinct turn, `turn_65795c34-d1e6-4f41-9fab-06520bcdc4fe`, queued while the original turn settled and completed in the same session |
| Final Work and CLI | Both reported the follow-up completed at `21:09:16.582Z`. The conversation was idle, with exactly two turns and zero outstanding hold. |

The isolated ledger increased by `$0.00100226` across the two turns.

## Slack delivery and answer card

Slack API readback confirmed the timestamped status reply, the stop-request
acknowledgement, and exactly one follow-up answer, all in the dedicated thread.
The test used signed synthetic inbound events sent directly to the isolated
Worker. Slack button clicks continued to use the app's existing callback. The
isolated question remained pending after the operator clicked an answer. After
the stop, the qualification updated only its own test card and verified that
it contained zero actions. The normal handler's confirmed-answer update is
covered by the local tests. Live button-answer routing to this fixture remains
unverified.

The 28 focused Worker tests for Work progress, CLI conformance and Slack commands
passed. The 13 Slack interaction feedback tests also passed.

## Teardown

The test container checkpointed and stopped with the original `$0.01` daily
budget restored and zero held usage. `cf` restored 100% of traffic to version
`930994c0-f4f5-4a81-9e0e-00c2b3a4a416` under deployment
`473a0d8d-3508-4704-b332-a03cd1ad64b4`. It removed the temporary Slack bindings
and retired both versions that carried them. The restart probe returned HTTP 404
and the isolated Slack endpoint returned HTTP 503 after rollback. Production
Slack callbacks kept their existing deployment.
