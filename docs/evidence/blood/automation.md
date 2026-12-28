# Alerts, commands, automation and Slack intake

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](transfer.md) · [Next](agents.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 5447–5990.
Results and references to “current” apply to the revisions described below.

- [scheduled alert decisions](#wave-added-on-2026-12-25-scheduled-alert-decisions)
- [alert-delivery decisions](#wave-added-on-2026-12-25-alert-delivery-decisions)
- [Slack command decisions](#wave-added-on-2026-12-25-slack-command-decisions)
- [automation timing decisions](#wave-added-on-2026-12-25-automation-timing-decisions)
- [Slack command compatibility and workspace review selection](#slack-command-compatibility-and-workspace-review-selection)
- [Automation webhook route](#automation-webhook-route)
- [Slack intake mailbox (2026-12-25)](#slack-intake-mailbox-2026-12-25)
- [GitHub ticket intake](#wave-added-on-2026-12-25-github-ticket-intake)
- [Slack workspace context](#wave-added-on-2026-12-25-slack-workspace-context)
- [Slack notice rendering and GitHub review URLs](#slack-notice-rendering-and-github-review-urls)
- [Slack workspace review](#slack-workspace-review)
- [Slack message receipts](#slack-message-receipts)
- [Slack interactivity](#slack-interactivity)
- [Slack canary routing](#slack-canary-routing)

## Migration notes

### Wave added on 2026-12-25 (scheduled alert decisions)

An 18-scenario differential run compared the archived `git archive HEAD`
`src/alert-scheduling.ts` with the Blood-backed wrapper in the same Bun process
using mocked source-collection, Settings DO and Slack posting seams. Scenario
effects (ordered Settings requests and bodies, threshold and escalation posts,
JSON response bodies, parsed log events/fields) matched exactly (0 diffs):
healthy checks with threshold alerts, empty aggregates, lease response variants
(missing fields, null cap, string cap, non-array active, invalid JSON), single
and multiple source failures with reported-metrics absent/zero/equal/higher/
lower/string/boolean/non-finite values, plural/unicode/escaped escalation
messages, caught Error and non-Error post failures, reservation failures,
threshold post failures and invalid metrics JSON fallback. Explicit null JSON
response bodies are refused at the Blood boundary (both paths reject; the
refusal class replaces the previous accidental property-access TypeError rather
than silently proceeding).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `alertSchedulingConstants` | 1.850 us | `alertSchedulingSourceLogs` (empty) | 2.671 us |
| `alertSchedulingSourceLogs` (failure) | 7.291 us | `alertSchedulingCheckRequest` | 5.296 us |
| `alertSchedulingEscalationPlan` (post) | 6.122 us | `alertSchedulingEscalationPlan` (suppressed) | 3.390 us |
| `alertSchedulingEscalationFailureLog` | 1.594 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, 2000 iterations, mocked seams):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `checkAlerts` (healthy, two threshold alerts) | 1.736 us | 10.669 us | 6.15x |
| `checkAlerts` (one failure, escalates) | 3.207 us | 25.188 us | 7.85x |
| `checkAlerts` (one failure, suppressed) | 2.882 us | 21.853 us | 7.58x |

Metric/event/path constants, ordered source-failure/partial logging descriptors,
the check request plan (metrics key order and leases cap/active normalization),
the source-failure escalation high-water gate, reservation/alert payload
formatting and the failed-post log descriptor now run in
`alert_scheduling.blood`. TypeScript retains source collection, Settings DO
transport, Slack posting, clocks, error-string coercion, logging I/O, Response
construction and async orchestration. Reused instead of duplicating:
`conversation_admissions.blood` `ca_empty_object`/`ca_set`/`ca_opt_field`/
`ca_field_string`/`ca_field_number`/`ca_input_object`, `provider_catalog_cache.blood`
`provider_catalog_number_value`, `slack_forms.blood` `js_number`/
`js_number_to_string` (plus `ca_str_json` in the Blood tests) and `abi.blood`
JSON/text helpers.

Verification for this wave: `bun run build:blood` produced 17,253,920 bytes
(sha256 `9874d9058bac41204c49ed69aeedbd8c2144de4a6588782b658c452dd722bf11`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,362 tests (13 new in
`alert_scheduling_tests.blood`); targeted `bunx vitest run
test/scheduled-alerts.test.ts` passed 5 tests and `bun test tests/alerts.test.ts`
passed 8 tests; `bun test tests` passed 1,426 tests / 189 files; `bun run
typecheck`, `bun run check:quality` (tenancy 507 files / 17 allowlisted legacy
sites / 0 violations; lint ratchet 1,314 files / 741 existing identities, no new
debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40 and
29/262 at 50; telemetry; file size 4 existing no growth) and `bun run
check:config` exited 0; `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (alert-delivery decisions)

A 6,849-case differential run compared the archived `git archive HEAD`
`src/alert-delivery.ts` with the Blood-backed wrapper in the same Bun process
using fresh env/alert objects and a mocked global `fetch`. It covered severity
exactness, escalation-vs-notice routing, nullish escalation fallback including
empty-string precedence, token/channel truthiness and JS coercion, message
special-character escaping, ordered body bytes, fetch success/rejection/non-OK
swallowing, and getter-based env/alert access order (including throwing channel,
token and message getters); outcomes and property access matched exactly
(0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `alertDeliveryConstants` | 1.354 us | `alertDeliveryEscalates` | 0.571 us |
| `alertDeliveryRoute` (post) | 1.586 us | `alertDeliveryRoute` (skip) | 0.850 us |
| `alertDeliveryPayload` | 1.958 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, mocked fetch):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `postAlert` (escalation) | 0.211 us | 4.362 us | 20.63x |
| `postAlert` (notice) | 0.218 us | 4.249 us | 19.53x |
| `postAlert` (skip, no token) | 0.090 us | 1.412 us | 15.60x |
| `postAlert` (fetch throws) | 0.753 us | 4.833 us | 6.42x |

Alert severity classification, escalation-channel routing with nullish-only
fallback, token/channel delivery gate, Slack request descriptor, emoji prefix,
authorization header value and ordered JSON body now run in
`alert_delivery.blood`. TypeScript retains env field reads (preserving original
access order and the second `SLACK_BOT_TOKEN` read inside the best-effort try),
`fetch` I/O, error swallowing and async orchestration. Reused instead of
duplicating: `workspace_check_registration.blood` Slack post URL/method/
content-type constants, `conversation_admissions.blood` ordered-object and
optional-field helpers, `control_plane.blood` `ctrlp_js_string` and `abi.blood`
JSON helpers.

Verification for this wave: `bun run build:blood` produced 17,234,549 bytes
(sha256 `a96fdc27d5f595b3c173a2063522c9a5e93c526e3bce303b742a4ef785f2e24a`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,353 tests (4 new in
`alert_delivery_tests.blood`); `bun test tests/alerts.test.ts` passed 8 tests;
`bunx vitest run test/scheduled-alerts.test.ts` passed 5 tests; `bun test tests`
passed 1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`
(tenancy 507 files / 17 allowlisted legacy sites / 0 violations; lint ratchet
741 existing identities, no new debt; strict types 165 existing diagnostics, no
new debt; DRY 43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no
growth) and `bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (Slack command decisions)

A 294-check differential run compared the archived HEAD snapshot
(`git show HEAD:src/slack-commands.ts`) with the Blood-backed wrapper in the
same Bun process using fresh mocked `SlackCommandServices` and recorded reply
text, callback calls and thrown-error mappings. Coverage included all 60 command
strings in warm/cold modes; model catalogue variants (empty, failing, deprecated,
unavailable, embedding, non-chat, custom nested ids, suggestions); session list
filtering/sorting/ties, child and wrong-directory exclusion, page/prefix/exact/
invalid-id selection and recheck failures; 19 status state fixtures across
warm/cold (general/valid/invalid workspace bindings, source recovery/checkpoint/
failure lines, progress/attention/settlement/retry combinations, overdue
observation, queue bounding/escaping/non-string fields, errors), four workspace
profile seams; form empty/multiple/throwing/answer/cancel paths; memory scopes,
forget parsing, refusals and missing store; 20 setup URL forms (absolute,
default/custom port, dot segments, query/hash removal, relative/empty/invalid
fallbacks, non-special schemes); 17 quota/error regex cases including newline
and 20-character window boundaries; and throwing callbacks, review/workspace/repo
paths. Replies, effects, callback ordering and error text matched exactly
(0 diffs). The original `src/slack-commands.ts` was 655 lines; the wrapper is
369 lines and no baselines were raised or changed.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `slackCommandHelp` | 1.378 us | `slackCommandRoute` | 0.582 us |
| `slackCommandErrorReply` | 0.705 us | `slackCommandSetupReply` | 1.931 us |
| `slackCommandModelsPlan` | 4.855 us | `slackCommandModelView` | 5.878 us |
| `slackCommandSessionsPrepare` | 12.703 us | `slackCommandSessionTarget` | 7.272 us |
| `slackCommandStatusPanel` | 21.487 us | `slackCommandFormPlan` | 10.738 us |
| `slackCommandMemoryRender` | 2.115 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, 2000 iterations,
median of 7 rounds, mocked services, microseconds per command):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `!help` | 0.804 us | 2.903 us | 3.61x |
| `!status` | 3.941 us | 20.408 us | 5.18x |
| `!model` | 3.580 us | 12.040 us | 3.36x |
| `!model opencode/deepseek-v4.1-flash#high` | 1.760 us | 11.434 us | 6.50x |
| `!sessions` | 5.414 us | 14.272 us | 2.64x |
| `!answer 2` | 13.935 us | 13.628 us | 0.98x |
| `!unknown x` | 0.491 us | 1.259 us | 2.56x |

Command routing, setup URL redaction, runtime/error/argument plans, model
catalogue/active/view/suggestion selection, session filtering/sorting/selection,
status/queue/source/question rendering, memory parsing/rendering and form
precheck/plan/answer decisions now run in `slack_commands.blood`. TypeScript
retains storage and workspace-profile reads, Slack/OpenCode callback I/O,
clocks, Error/String extraction, Promise orchestration and effect ordering.
Reused instead of duplicating: `slack_command_format.blood` (model refs, clean
args, model list/suggestions, session choice), `slack_forms.blood` (form cards,
hints, answer parsing and confirmation text), `adapters_slack.blood` (mrkdwn
escaping and bounded UTF-16 prefix), `work_progress.blood` (progress/attention
labels), `workspace_source_checkpoint.blood` (restore-failure/checkpoint failure
display and short commit), `workspace_repository.blood` (binding validation),
`workspace_review_summary.blood` (ISO instant formatting),
and `abi.blood`
(JSON, UTF-16 and JS trim helpers).

Verification for this wave: `bun run build:blood` produced 17,670,008 bytes
(sha256 `eb5068abc2f96ac857a93bb9594b02c0bd20c30e7b4afad3ad079babded69c6a`);
`blood check && blood lint` exited 0 (`ok: check` / `ok: 0 lint findings`);
`bun run test:blood` passed 1,355 tests (6 new in `slack_commands_tests.blood`);
targeted `bun test` for the Slack command/format/form/workspace-command suites
passed 84 tests / 4 files; `bun test tests` passed 1,426 tests / 189 files;
`bun run typecheck`, `bun run check:quality` (tenancy 507 files / 17 allowlisted
legacy sites / 0 violations; lint ratchet 1314 files / 741 existing identities,
no new debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at
40 and 29/262 at 50; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (automation timing decisions)

A 2,348-scenario differential run compared the archived `git archive HEAD`
`src/automation-timing.ts` (imports rewritten to this checkout's modules) with
the Blood-backed wrapper in the same Bun process using a deterministic UUID
stub. Schema `safeParse` outcomes and issue lists/messages matched exactly
across valid/invalid timing, cron normalization, strict-key, count, revision,
UUID, enum and length cases; `savedRule` outputs/rules/errors matched across 14
inputs × 8 prior shapes × 5 clocks × 2 destination URLs (unchanged/revision/
effectiveAt/ruleID/default-policy/cadence/v2 schedule/cron failures); and
`previewRuns` outputs/errors matched across daily and cron inputs × 5 zones ×
6 clocks × 4 processed cursors, including DST gaps/folds, invalid/empty cron,
missing future occurrence, counts and all error strings. A separate Unicode
cron-normalization check matched `toUpperCase` for `é ß ﬁ` (`É SS FI`).
Returned JSON, errors and issue structures matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `automationTimingNormalizeCron` | 0.996 us | `automationTimingCadence` | 1.033 us |
| `automationTimingSameSchedule` | 4.637 us | `automationTimingSavedRulePlan` | 8.748 us |
| `automationTimingPreviewPlan` | 3.588 us | `automationTimingPreviewProject` | 3.740 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, 2000 iterations, deterministic UUID stub, Intl planner included):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `savedRule` (unchanged) | 45.285 us | 57.208 us | 1.26x |
| `savedRule` (changed) | 45.103 us | 57.059 us | 1.27x |
| `previewRuns` (daily) | 387.439 us | 419.001 us | 1.08x |
| `previewRuns` (cron ×3) | 1433.195 us | 1460.106 us | 1.02x |

Cron normalization, cadence selection/key order, same-schedule comparison,
saved-rule plan/descriptors, preview rule/count plan, preview result field
order/description and error precedence now run in `automation_timing.blood`.
TypeScript retains the zod schema declarations (with the cron transform
delegated to Blood), Intl schedule validation/planning and cursor computation,
`crypto.randomUUID`, planner loop orchestration, error throwing and storage
wiring. Reused instead of duplicating: `automation_cron.blood` `cron_parse`,
`conversation_admissions.blood` `ca_empty_object`/`ca_set`/`ca_opt_field`/
`ca_field_string`/`ca_field_number`/`ca_strict_option_eq`/
`ca_truthy_field`/`ca_js_string_option`, `provider_catalog_cache.blood`
`provider_catalog_number_value`, `slack_forms.blood` `js_number` and
`abi.blood` `trim_js`/JSON/text helpers.

Verification for this wave: `bun run build:blood` produced 17,512,931 bytes
(sha256 `482ab0e1a5121b1563b87614a66a2c3bc1b7a9ad671c6e695fa1e5a19dc219e6`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,393 tests (6 new in
`automation_timing_tests.blood`); targeted `bun test
tests/automation-schedule.test.ts tests/blood-backend.test.ts` passed 25 tests
/ 2 files and `bunx vitest run test/workspace-automation.test.ts` passed 8
tests / 1 file; `bun test tests` passed 1,426 tests / 189 files; `bun run
typecheck`, `bun run check:quality` (tenancy 515 files / 17 allowlisted legacy
sites / 0 violations; lint ratchet 1,322 files / 741 existing identities, no
new debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40
and 29/262 at 50; telemetry; file size 4 existing no growth) and `bun run
check:config` exited 0; `bun run build:ui && bun run check:client-bundle`
exited 0 (`7 assets`); `bun run test:workers` was left to parent integration.

### Slack command compatibility and workspace review selection

The Slack command adapter uses the host's WHATWG URL serialization and locale
collation. Blood removes queries and fragments from both absolute and relative
locations, filters sessions and orders them by recency while preserving the
host order for ties. It truncates fractional milliseconds for the ISO fallback
and signals invalid dates before profile or session reads. The adapter realizes
the native date error. Against the implementation before `e28d29e0`, 453 checks
matched: 320 setup links, 100 session lists and 33 timestamp cases. The tests
include Unicode domains, invalid ports, equal timestamps and date range limits.

`workspace-review-selection.ts` now shares the three `workspace_review.blood`
operations already used by `workspace-review.ts`. Both routes use one adapter.
All 141 comparisons matched the previous selection helper, including duplicate
query parameters, malformed receipts and stale heads. A warmed Bun benchmark
of a valid query, receipt and head together measured 10.18 µs before and
31.26 µs after (median of seven rounds of 2,000 iterations).

### Automation webhook route

`automation_webhook_route.blood` supplies route constants, HMAC domain messages,
credential paths, lowercase token decoding, proof and scope validation, ingress
and settings decisions, ordered forwarding plans and error responses. It reuses
the tenancy parser and prefix, `is_conversation_key`, `safe_decode_text`,
`parse_digits_number`, `hex_value_lower`, ordered JSON helpers, automation paths
and webhook skew and error constants. The public TypeScript exports are unchanged.
The route reads constants once at module initialization. The host handles
Request/Response, bindings, clock, bounded streams, codecs, WebCrypto, randomness,
and conversation stub I/O. Only presence and encoded length cross the boundary
for the master key. The host fills the reserved first payload field after
verification, avoiding a second JSON round trip for up to 64 KiB of signed text.
Settings JSON stays in the host; its truthiness is the only fact the plan needs.

A temporary Bun harness compared `git show 43acb69f:src/automation-webhook-route.ts`
with the migrated route: 408 comparisons matched, including status, response
headers and text, request body consumption, stub calls and serialized field order.
Cases included both credential issuers, scope and method precedence, query and
media types, skew and delivery boundaries, invalid UTF-8, BOMs, size limits,
opaque settings and forwarding failures. Local Bun 1.4.4 median microseconds per
request (HEAD → Blood, two warm-ups then seven alternating batches, stubbed DO):
GET rejection 1.2 → 3.7, settings GET 3.3 → 5.3 (1,000 each), signed `{}` 151.9
→ 155.0 (200), signed 64 KiB 187.7 → 203.6 (100). These include Request creation
and response consumption; they exclude network and real DO latency.

`bun run build:blood`: 17,519,438 bytes, zero imports, SHA-256
`12f090a7c6ab4f5bd0e20cccb4bdaedee522f3de9ebb01fe2585b9dc796f2d60`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,397 tests
(10 new). Targeted Bun tests (automation webhook route, automation delivery,
GitHub review webhook and Blood backend) passed 21 tests; the automation webhook
Workers suite passed 12, including its simulated receipt failure. Typecheck passed.
`bun run check:quality` passed without baseline changes.

### Slack intake mailbox (2026-12-25)

`blood/backend/slack_intake.blood` owns admission and normalized identity field
order, mailbox naming, duplicate/conflict and capacity decisions, receipt
retention, stable queue ordering, retry reservations, dispatch authorization
against current bindings, acknowledgement classification, completion and
pruning. The 18 `slack_intake_*` exports use the existing JSON ABI.
`src/slack-intake.ts` retains its four public exports and runs the planned
effects through the existing clock, Web Crypto, storage transaction, alarm,
access, fetch, timeout and logging interfaces. A claim reserves its wake before
fetch; completion checks sequence and attempt before applying writes.
The obsolete TypeScript legacy-mode allowance was removed.

The host passes row indices in place of pending event bodies during queue
decisions, then restores the selected input before writing the claim. This
keeps up to 32 large bodies out of the sort. Transport limits unknown JSON
nesting beyond the readable schema and reversibly encodes isolated UTF-16
units so normalized event bytes survive a Wasm round trip. The request byte
limit precedes JSON parsing.

Compared with `43acb69f` in Bun using fixed clocks and mock storage and fetch:
115 checks, zero differences in the compared paths, stub names, response
status/headers/body, ordered storage operations, alarms, stored JSON and
dispatch requests. Cases included capacity, retention boundaries, large and
malformed input, deep unknown fields, lone surrogates, tenancy, retries and
terminal outcomes. A local benchmark on macOS arm64, Bun 1.4.4, measured the
median of five warmed rounds of 200 requests including response consumption:

| Empty mailbox, µs/request | Previous TS | Blood via Wasm |
| --- | ---: | ---: |
| Accept synthetic mention | 40.99 | 85.66 |
| Read status | 2.98 | 8.99 |

These measurements include host serialization and mock storage. Production
Durable Object latency and CPU under load remain unmeasured.

`bun run check:blood`, `build:blood` and `test:blood` passed (1,400 tests,
13 Slack intake tests). The rebuilt Wasm has zero imports, 17,751,293 bytes,
SHA-256 `deb5b28e92d0eefce6b99b6dd9a107bd20cc3ab631ccb331535a91a9e913fe75`.
Targeted Bun suites (`blood-backend`, `slack-auth`, `slack-forms`) passed 30
tests; Workers (`slack-intake`, `slack-routing`) passed 21. Typecheck and
quality passed with unchanged baselines. Full integration gates run separately.

### Wave added on 2026-12-25 (GitHub ticket intake)

`ticket_intake_parse` distinguishes an opened delivery from a forwarded record
by the presence of `configured`. Deliveries accept absent or null bodies,
default missing labels to `[]` and keep the first 64 valid names. Records
require an explicit body and an array of valid label strings. Both use
`ti_valid_issue_number` from `ticket_intake_work.blood`, the GitHub review
source comparison against an ASCII target, and shared field, JS trim and
UTF-16 helpers. The host bounds wire nesting beyond the deepest label object
and round-trips lone surrogates through unused BMP units when needed.
`ticket_intake_render` uses `raw_field_or_null` to preserve JSON.stringify
escaping and number spelling in the ordered issue data and the prompt.
The other two exports normalize repository URLs and format receipt keys.
The rebuilt module has zero imports.

A same-process Bun differential against `git show 28d24101:src/ticket-intake.ts`
matched 4,599 cases, including absent/null fields, malformed labels, safe
integer bounds, Unicode case folding, controls, CRLF, UTF-16 boundaries,
lone surrogates, deep extra metadata and exact JSON and prompt strings.

Warmed Bun 1.4.4, macOS arm64, median of seven rounds of 3,000 calls
per wrapper (µs per call, short issue with one label):

| Operation | Original TS | Blood via wasm |
| --- | ---: | ---: |
| Repository normalization | 0.106 | 0.431 |
| Receipt key | 0.104 | 0.237 |
| Delivery parsing | 0.537 | 11.236 |
| Record parsing | 0.446 | 3.850 |
| Issue JSON | 1.687 | 5.169 |
| Triage prompt | 1.104 | 2.953 |

The wire conversion adds overhead on these small inputs. `bun run build:blood`
produced 18,040,968 bytes (SHA-256
`8b421ae2904a476527ccfc95540363d73548094acbb296abe06bbe303666237e`).
`bun run check:blood` passed with existing Slack command lint advice.
`bun run test:blood` passed 1,413 tests including five new ticket tests.
The targeted Bun suites passed 28 tests.
The ticket-intake Workers suite passed six tests. Typecheck and quality passed
without ratchet changes. Separate comparisons matched on 265 numeric boundary
cases and on a record with all text and label limits filled simultaneously.

### Wave added on 2026-12-25 (Slack workspace context)

`slack_workspace_context.blood` owns retry matching and retained workspace
recovery. `slack_workspace_retry` accepts UTF-8 text and returns a boolean.
`slack_workspace_context_plan` finds the first current turn, examines the
preceding 20 positions for the same session and five requester fields, and
returns those candidates newest first. It scans the last 30 user messages
in chronological order, including empty entries in the limit. Only authored
text goes through the shared provider and link parser in
`root_workspace_access.blood`. The host hashes the selected original prompts
with queue delivery and supplies the ordered digests to
`slack_workspace_context_result`. The last link for each digest wins.
A signed URL takes precedence on its own turn; an empty signed URL skips
that turn without falling back to its digest. The portal maps null to
undefined and retains the two existing TypeScript exports.

At base `9d821e07`, a temporary Bun differential against
`git show HEAD:src/conversation/slack-workspace-context.ts` matched 3,696
retry inputs and 1,656 history lookups. Median microseconds per call over
five warmed runs, before → after: retry (50,000/run) 0.02 → 0.96, signed
URL without messages (5,000/run) 0.53 → 9.91, one retained URL including
WebCrypto (1,000/run) 37.01 → 40.16. The history call serializes the
projected turns and message text before Blood applies the retention limits;
larger histories can cost more.

`build:blood` produced 18,149,069 bytes, zero imports, SHA-256
`23ea07bb35072f5cbdf12a8fabe76db4a11b5574a3f64d489dcea321d13c57b4`.
`check:blood` passed with 85 existing advisories in `slack_commands.blood`.
`test:blood` passed 1,416 tests. The Slack Bun suites passed 145 tests.
Workers workspace access, conversation Slack adapter and routing passed
35 tests. Another 180 differential cases matched both the result and the
ordered WebCrypto digest inputs. Typecheck and quality passed with unchanged
ratchets.

### Slack notice rendering and GitHub review URLs

`slack_notices.blood` builds the ordered fallback text and Block Kit payload
for generic notices, pending stop requests and stop outcomes. It reuses
`mrkdwn_escape` and `has_verified_stop`. The portal quotes lone UTF-16 units
for transport: plain text retains those units, while the mrkdwn renderer
retains the original UTF-8 replacement behavior. All 1,145 comparisons with
the prior wrapper matched, including literal escape tokens, Unicode, empty
context, queue presence and verified-stop precedence. A queued stop request
took 1.13 µs before and 2.99 µs after in Bun (median of seven warmed rounds
of 2,000 calls).

The preview adapter uses the platform URL parser to supply a pathname to
`github_review_preview.blood`, which removes its first character and handles
binding and repository selection. This removes the partial URL parser. All
360 URL checks matched: valid paths used `new URL(...).pathname.slice(1)`
as the reference, and malformed inputs matched the pre-port handler's error
name, message, code and input with mocked request and network boundaries.

Cron normalization now expands the multi-character uppercases omitted by
Blood's simple Unicode mapping. Comparing all 3,037 code points for which
Bun's uppercase and lowercase mappings differ from the source in at least
one direction found 94 mismatches before the change and zero after. The
75 expansion entries use the simple uppercase result as their key, so Greek
lowercase and titlecase forms share entries.

### Slack workspace review

`slack_review_gate` takes raw argument bytes and two flags (reader available,
read failed). An empty reply requests one read. TypeScript invokes the reader
and reports failure without forwarding diagnostics. `format_slack_workspace_review`
takes `SlackWorkspaceReview` JSON and returns UTF-8 text. Blood checks the observed
commit and tree, shows the first six current checks in input order, and verifies
publication and evidence links. Code spans use the evidence UTF-16 slicer before
Slack escaping. The 3,800-unit limit applies to the complete bound review.

Against `91a53c49`, 642 Bun comparisons matched, including split emoji, command
errors, invalid links and the 3,799/3,800/3,801-unit boundary. With pending, stale
and retained publications, warmed median time over five rounds of 200 calls rose
from 11.19 to 41.33 µs for one check and from 319.08 to 747.76 µs for 80 checks.

### Slack message receipts

`acknowledgeSlackReceipt` uses five scalar Slack ingress exports for target
eligibility, message presence, direct versus threaded routing, engagement (204)
and reaction success. Only flags and the engagement status cross into Wasm.
The host trims text after the target check, cancels the probe body before
reacting, posts `eyes` on the original timestamp, and logs failures. A parsed
Slack error includes HTTP status in the log; fetch and decode failures omit it.
`already_reacted` counts as success only on an HTTP success.

Against `git show a7f01101:src/slack-receipt.ts`, 2,304 stubbed cases matched
for requests, cancellation, logs and rejections. Bun 1.4.4 median µs/call
(before → after, two warm-ups and seven alternating batches): blank message
0.088 → 0.089 (50,000), unengaged thread 0.606 → 0.621 (2,000), successful
DM 5.51 → 4.62 (500). These small timings exclude network latency and vary
with local load.

Wasm: 18,057,715 bytes (+782), zero imports, SHA-256
`d76e6debfca509bef29a93eda482e5ec03a4180d1e50da5c5338c0ab0a5f189b`.
Blood check and lint passed, as did 1,427 Blood tests, 38 targeted Bun tests,
typecheck and quality checks with unchanged baselines.

### Slack interactivity

`slack_interactivity.blood` supplies the button routes, confirmation templates,
timeout, private feedback and exact rejection allowlist once at startup. It
reuses the control-plane decision and error constants. The per-request gate
receives only the existing Slack approval verdict and three booleans. Ownership
and actor checks still precede membership lookup; membership failures precede
form validation. The host retains credentials, opaque fields (including owned
`undefined` answer fields), native parsing, coercion and UTF-16 slices, Slack
escaping, HTTP, exceptions and telemetry. Only confirmed responses retire controls.

A temporary Bun 1.4.4 harness compared `git show a7f01101:src/slack-interactivity.ts`
against the migration with mocked ownership, access, fetch, dispatch and logging.
All 896 ordered traces matched, including native errors, malformed actions,
scoped decisions, missing fields, wrong channels, private rejection messages,
update failures and block truncation. Median microseconds per form interaction
(before → after, two warm-ups then seven alternating batches of 500, including
fixture creation): accepted 22.48 → 25.99, ownership denied 2.21 → 2.65, unknown
upstream error 16.72 → 26.18. These local timings exclude network latency.

`build:blood` produced 18,064,967 bytes with zero imports, SHA-256
`2a6b770b4ddd529c79808f16e9fcdb8f0d510e61a28107d1dca92c76515fdc71`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,429 tests
(five new). Seven targeted Bun suites passed 60 tests. Typecheck and
`check:quality` passed without baseline changes.

### Slack canary routing

`slack_canary_plan` in `blood/backend/slack_canary.blood` gates configuration
and UTF-8 size, selects event and button candidates, and decides what follows
each ownership call. It reuses the thread ownership validators, tenancy key
parser and prefix, and workspace access action. The host parses forms and JSON,
projects scalar facts, and owns the callbacks, responses and single 1,200 ms
deadline. As before, timing out does not cancel an in-flight ownership operation.

Only a valid root mention can claim after a negative lookup. Replies and buttons
only look up ownership. A positive lookup bypasses cutover validation. The
timestamp grammar requires 9–13 seconds digits without leading zeros and six
fraction digits, so comparing length and then equal-width strings preserves
every microsecond. A non-boolean lookup or unacknowledged claim returns 503.

Against `git show 0c0ac8f9:src/slack-canary.ts`, 8,156 cases matched on status,
headers, body and ordered ownership calls. Bun 1.4.4 median µs/probe before →
after (stubbed ownership, two warm-ups and seven alternating batches of 1,000):
ignored bot 0.76 → 4.13, owned reply 1.21 → 7.21, new claim 1.74 → 7.68,
owned button 1.68 → 7.63. These timings include JSON ABI overhead and exclude
network latency.

Wasm: 18,074,799 bytes (+17,084), zero imports, SHA-256
`f71f2012b1c5396988a2444b03b219918972312ad5501f787332e89c921e5935`.
