# Daily run and Codex live qualification — 2026-11-23

## Scheduling and restart

The isolated Worker ran candidate `f093c0b3-92d5-41db-9f47-a253a067dba5`
against the public `cf-opencode` repository at
`b6e7d785cb4e0153895ec401cbf374220b5ec1ea`. The qualification saved one
daily rule through the authenticated Workspace API. Application code persisted
the rule and the Conversation Lifecycle scheduler armed its Durable Object
alarm. The candidate used no Worker Cron Trigger.

The controller restarted before the first due time. The alarm admitted the
report at `23:13:00Z`, its scheduled time, without a manual run. The
`4c17ff16-2ea9-4380-8076-d35148458eb0` receipt linked to
`turn_3870901c-929c-470e-b8ea-659316ff7c7f`. The read-only report completed
with one usage reservation, `$0.00143974` settled cost, and no remaining hold.
A second controller restart and explicit wake replay left the receipt, turn,
reservation count, and settled cost unchanged.

## Retrieving the result

Chrome opened the live Work page, selected the only **Scheduled** entry in
**Daily runs**, and read the retained reply on the linked turn. A fresh session
using the Codex Desktop bundled CLI called MCP `status` and `read` with the
same conversation and turn. It confirmed `completed` and returned the same
reply with `ABOITEAU_CODEX_DAILY_OK` and SHA-256
`19dfd549f92fd4b6aa7e4017f9a3828c3e90f1afe8daf890f4f1350b6c866a47`.

The MCP qualification used a temporary credential with read-only access to
the fixture. The local Codex profile lists `aboiteau@aboiteau-local` version
`0.1.0` as installed and enabled. The plugin uses a separately configured MCP
connection. [Codex integration](../../integrations/codex/README.md).

## Teardown

The rule was paused, the test runtime stopped, and the prior `$0.01` budget
restored with zero held usage. `cf` removed the temporary MCP secret, retired
the candidate, and restored 100% of isolated traffic to version
`930994c0-f4f5-4a81-9e0e-00c2b3a4a416` under deployment
`ad132f4b-dc81-4efa-ac36-1c9fa98651b3`.
