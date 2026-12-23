# Blood backend

The pure decision logic of the Aboiteau backend is written in
[Blood](https://github.com/anomalyco/blood) and compiled to WebAssembly.
TypeScript modules under `src/` keep their public signatures and delegate to
the Blood instance through `src/blood/backend.ts`; the decisions themselves
(validation, matching, planning, formatting, authorization rules and error
messages) live in `blood/backend/`.

## Layout

| Path | Contents |
| --- | --- |
| `blood/backend/package.blood` | Blood package `aboiteau_backend`, entry `aboiteau.backend.main`, FFI symbol allowance for `@export` |
| `blood/backend/abi.blood` | Shared ABI helpers: copy text to an output slice, decode UTF-8/JSON inputs, UTF-16 length |
| `blood/backend/<domain>.blood` | Domain logic as plain Blood functions plus `@export("name")` ABI wrappers |
| `blood/backend/*_tests.blood` | Blood test suites pinning the ported behaviour |
| `blood/backend/aboiteau_backend.wasm` | Built cdylib, committed so typecheck/tests/deploys work without Blood installed |
| `scripts/build-blood.ts` | `bun run build:blood`: compiles the package and writes the committed wasm |
| `scripts/lib/inline-wasm.ts` | Inlines the emitted wasm asset as a `data:` URL for bundlers that embed one JS string (provider-egress probe, packaged workspace host) |
| `src/blood/backend.ts` | Typed portal: loads the wasm, owns the input/output buffers, exposes one method per Blood export |
| `src/blood/wasm-module.d.ts` | Ambient `*.wasm` module declaration for TypeScript |

## How the instance loads

The wasm has **zero imports**; it is a self-contained cdylib exporting
`memory`, `__wasm_call_ctors`, `blood_alloc`, `blood_free` and the named
ABI functions.

- **Cloudflare Workers / Vite worker tests**: `import wasmModule from
  "../../blood/backend/aboiteau_backend.wasm"` yields a precompiled
  `WebAssembly.Module` (Workers cannot compile wasm from an ArrayBuffer), so the
  loader uses `await WebAssembly.instantiate(wasmModule, {})`. Module init is
  top-level await; every public backend function stays synchronous afterwards.
- **Bun (unit tests, scripts) and the browser bundle**: the import yields a path
  or URL. `scripts/build-ui.ts` sets `publicPath: "/assets/"` so the UI bundle
  fetches the emitted wasm asset; Bun reads the `file://` path. The loader fetches
  the bytes and calls `WebAssembly.instantiate(bytes, {})`. Bundlers that embed
  one JS string instead of a directory (the provider-egress probe and the packaged
  workspace host) replace the emitted asset reference with a `data:` URL via
  `scripts/lib/inline-wasm.ts`; the loader fetches that URL the same way.

## ABI conventions

| Direction | Convention |
| --- | --- |
| Scalars | `i32` (booleans are `0`/`1`), `f64` for JavaScript numbers, `[u8]` slices as `(ptr, len)` |
| Text in | UTF-8 bytes from `TextEncoder`; malformed UTF-8 is refused, never decoded lossily |
| JSON in | Objects/arrays are `JSON.stringify`-encoded; non-finite numbers are replaced by a marker object so Blood can distinguish them from `null` |
| Text/JSON out | The caller passes a writable slice; Blood returns bytes written. `-1` means "grow the buffer and retry"; other negative codes are domain refusals mapped by the loader |
| Multiple inputs | Written into one contiguous scratch region so growing the input region can never invalidate an earlier pointer |
| Errors | Pure Blood returns an explicit result (detail struct, code or error text). Blood `@export` functions never panic for domain errors; `blood test` also covers trap-free edges |

`src/blood/backend.ts` re-reads `memory.buffer` after every call, so a wasm
`memory.grow` never leaves a stale view. `blood_alloc`/`blood_free` are only used
for the reusable input/output scratch regions.

## Ported modules

Every module below keeps its original TypeScript public API and test suite; the
listed decisions are resolved inside Blood.

| TypeScript module | Blood source | Decision logic in Blood | Stays in TypeScript |
| --- | --- | --- | --- |
| `src/agent-tool-config.ts` | `agent_tool_config.blood` | `https://host[:port]` origin pattern, status-key pattern, branch-key rule, conversation allowlist | token derivation (`node:crypto`) and result object assembly |
| `src/alerts.ts` | `alerts.blood` | counter table and labels, high-water marks, 80% budget threshold, message formatting, severities | types only |
| `src/archive-policy.ts` | `archive_policy.blood` | plaintext opt-out (`ALLOW_PLAINTEXT_ARCHIVES=1` and no master key), encryption requirement | environment field reads |
| `src/automation-cron.ts` | `automation_cron.blood` | five-field parser, names, ranges, lists, steps, weekday 7→0, traditional day OR, description, minute expansion, date matching | `Date.getUTC*` extraction |
| `src/backoff.ts` | `backoff.blood` | JavaScript-Number subset for Retry-After (incl. `0x`/`0o`/`0b`), fallback 1, non-finite/negative refusal, cap | `null` → `""` |
| `src/budget.ts` | `budget.blood` | disabled cap ≤ 0, non-finite handling, ceiling at `spent >= cap`, next UTC-midnight + one-minute slack with past guard | none |
| `src/control-auth.ts` | `control_auth.blood` | length-independent equality, bearer prefix check, lowercase hex encoding | SHA-256 via WebCrypto |
| `src/conversation-key.ts` | `conversation_key.blood` | `tenant:…:agent:…:branch:` rule, percent decoding with strict UTF-8 validation | `KEY_PATTERN` RegExp constant (consumed by web and routes) |
| `src/events.ts` | `events.blood` | slow-subscriber threshold, SSE frame construction (`id`, `event`, JSON `data`) with `JSON.stringify` parity | header-name constant and event types |
| `src/github-review-trigger.ts` | `github_review_trigger.blood` | payload normalisation and validation (repository, IDs, SHA, labels, reviewer exclusivity, state), deterministic match reasons, revalidation ordering, occurrence identity | HMAC signature verification via WebCrypto, typed result projection |
| `src/internet-policy.ts` | `internet_policy.blood` | hostname canonicalisation/refusal, pattern tokenizer and character classes, bounded DP matcher, policy parsing/error messages, combined allow check, settings policy list |
  | `openInternet` constant |
| `src/leases.ts` | `leases.blood` | active lease count, refresh precedence, cap floor of 1, earliest expiry, grant/refusal | discriminated-union projection |
| `src/messages.ts` | `messages.blood` | turn start (baseline vs last user), assistant reply assembly, last turn pair, settlement check, tool-activity timestamps, failure extraction and time scoping, failure key | message types |
| `src/models.ts` | `models.blood` | recommended/first selection, lookup by ref, provider grouping order | `MODEL_CATALOG` data |
| `src/printable.ts` | `printable.blood` | control-character predicate allowing tab and newline | none |
| `src/public-git-refs.ts` | `public_git_refs.blood` | pkt-line service header, packet sizes, ref/capabilities/sha grammar, target ref resolution, duplicate/zero ref refusal | HTTP request, response streaming and size cap |
| `src/queue.ts` | `queue.blood` | capacity bounds/default, retry delay, capacity-rejection text, exported constants | JavaScript `Number()` coercion and `Error` message extraction |
| `src/secret-read-policy.ts` | `secret_read_policy.blood` | key name length/type validation and readable-list membership | `READABLE_SECRET_KEYS` Set and key constants |
| `src/settlement.ts` | `settlement.blood` | paused/exhausted/closed-turn classification, backoff window, timestamp bounding, hold projection | `ConversationState` type and field extraction |
| `src/slack-auth.ts` | `slack_auth.blood` | opt-in deny-by-default list semantics, first-refusal order, channel allowlist, approval verdict ordering | `fetchChannelMembers` network paging |
| `src/sse.ts` | `sse.blood` | frame splitting on blank lines, comment skipping, `event`/`data`/`id` field decoding, frame filtering, remainder retention | callback and per-parser buffer |
| `src/tar.ts` | `tar.blood` | absolute/drive/ `..` member checks, relative-link checks, root containment | thrown `Error` wrapper |
| `src/turn-model.ts` | `turn_model.blood` | model reference grammar (provider/segments/optional fragment), bounds and trim rule | `TurnModelUnavailable` class |
| `src/usage.ts` | `usage.blood` | durable event identity/sequence/date validation, totals and priced-failed-step rules, error taxonomy, UTC date conversion, reconciliation by source identity with max-price merge | `UnknownUsagePriceError` class and outcome mapping |
| `src/work-order.ts` | `work_order.blood` | `retainGoal` detection, detail trimming and limits, goal limit, message delivery/control-field refusal, prompt section assembly | result object projection |
| `src/workspace-file-limits.ts` | `workspace_file_limits.blood` | UTF-16 surrogate pairing, UTF-8 byte counting, length limits, refusal codes | code-unit encoding and `TypeError` messages |
| `src/workspace-publication-contract.ts` | `publication_contract.blood` | receipt validation (schema version, UUID, commit, URL, integers, booleans), pattern validators, block guidance messages | `WorkspacePublicationError` class, RegExp constants, pattern-code mapping |

## What remains in TypeScript

- **Cloudflare runtime integration**: Durable Objects, alarms, D1, R2, KV,
  rate-limit bindings, request routing and SSE transport in `src/index.ts`,
  `src/conversation.ts`, `src/settings-do.ts` and `src/conversation/`.
- **Network and async I/O**: Slack/GitHub/OpenCode HTTP calls, stream paging,
  WebCrypto signing and hashing.
- **Schemas and route glue**: Zod request schemas, `Response` construction,
  storage transactions and state machines around durable objects.
- **Data tables beside their consumers**: `MODEL_COUNT`/`MODEL_CATALOG`,
  `KEY_PATTERN`, publication RegExp constants and secret key names stay where
  the web bundle and other modules already import them; Blood validates against
  or receives them explicitly.
- **Unicode-table-heavy helpers**: `agent-name` (NFC normalisation) and
  feedback control-category filters, which depend on full Unicode category data
  that this wasm build does not carry.
- **Container-side servers** (`control-server.ts`, `runtime/`): they run in the
  container image and keep using the same Worker modules where they share code.

## Build and test

Prerequisites: Blood 0.0.19 or newer (`https://github.com/anomalyco/blood`) and
Clang 16+ for the compiler's native tools. On this machine Blood is installed at
`~/.blood/bin/blood`.

```sh
export PATH="$HOME/.blood/bin:$PATH"
bun run build:blood     # blood build aboiteau.backend.main --target wasm32-unknown-unknown --emit cdylib
bun run test:blood      # blood test in blood/backend (Blood's own suite)
bun run check:blood     # blood check + blood lint in blood/backend
bun test tests          # unit suite through the TypeScript wrappers
bun run test:workers    # workerd integration suite through the TypeScript wrappers
```

`build:blood` accepts `BLOOD_BIN` to point at another compiler binary. The
generated `blood/backend/aboiteau_backend.wasm` is committed so the normal
`typecheck`, `test` and `test:workers` commands do not require Blood. Re-run
`build:blood` after editing any `.blood` file.

## Verification record

Recorded on 2026-12-22 on macOS arm64 (Blood 0.0.19):

- `bun run test:blood` — `ok listed=0 picked=52 executed=0 passed=52 failed=0 skipped=0 refused=0 cached=52` (exit 0)
- `bun run check:blood` — `ok: check` (exit 0); `blood lint` exits 0 with one advice finding (`bool_param_flag` on `turn_failure_value`)
- `bun test tests` — `1399 pass, 0 fail, 11917 expect() calls, 184 files` (exit 0)
- `bun run test:workers` — `161 test files passed, 1171 tests passed` (exit 0)
- `bun run typecheck` — exit 0 (both build-probe bundles, all six `tsc -p` projects and `runtime/opencode` typecheck)
- `bun run check:quality` — exit 0 (tenancy boundaries, lint ratchet, strict types, DRY, telemetry, file size)
- `bun run build:ui && bun run check:client-bundle` — exit 0 (`check:client-bundle passed: 7 assets`)

## Performance

Measured on 2026-12-22 with Bun 1.4.4 on macOS arm64 (Apple silicon),
comparing each Blood-backed module with the original TypeScript from `git show
HEAD:src/<module>.ts`, in the same process, after warm-up. `us/op` is
microseconds per call; smaller is faster. Ratios below `x1` mean Blood is faster.

| Operation | Original TS | Blood (via wasm) | Ratio |
| --- | ---: | ---: | ---: |
| `budgetExceeded(5.01, 5)` | 0.002 us | 0.011 us | 4.6x |
| `nextBudgetReset(now)` | 0.050 us | 0.007 us | 0.14x |
| `retryAfterSeconds("3600", 30)` | 0.020 us | 0.094 us | 4.6x |
| `decideContainerLease` | 0.085 us | 0.686 us | 8.1x |
| `queueCapacity("7")` | 0.008 us | 0.014 us | 1.7x |
| `isCapacityRejection` | 0.149 us | 0.273 us | 1.8x |
| `parseCron("*/15 9 * * 1-5")` | 2.547 us | 2.476 us | 0.97x |
| `parseCron(...).matches(date)` | 0.030 us | 1.258 us | 41.8x |
| `internetHostname("API.Example.COM.")` | 0.195 us | 0.277 us | 1.4x |
| `parseInternetPolicy(filtered)` | 0.496 us | 1.763 us | 3.6x |
| `allowsInternetHost` | 0.850 us | 1.810 us | 2.1x |
| `slackActorVerdict` | 0.057 us | 0.425 us | 7.5x |
| `approvalVerdict` | 0.047 us | 0.474 us | 10.0x |
| `evaluateAlerts` | 0.300 us | 2.289 us | 7.6x |
| `recommendModel` | 0.016 us | 6.217 us | 384x |
| `findModel` | 0.051 us | 8.186 us | 161x |
| `groupByProvider` | 0.099 us | 9.216 us | 94x |
| `parseWorkOrder` | 0.233 us | 0.930 us | 4.0x |
| `workOrderPrompt` | 0.139 us | 0.809 us | 5.8x |
| `isSlowSubscriber` | 0.003 us | 0.012 us | 3.7x |
| `formatSse` | 0.050 us | 1.064 us | 21x |
| `turnMessages` (40 messages) | 0.122 us | 52.3 us | 427x |
| `latestAssistantReply` (40 messages) | 0.651 us | 65.4 us | 101x |
| `lastTurnPair` (40 messages) | 0.306 us | 70.1 us | 229x |
| `isSettled` (40 messages) | 0.239 us | 80.3 us | 336x |
| `turnFailure` (40 messages) | 0.345 us | 77.5 us | 225x |
| `durableUsageEvent` | 0.235 us | 3.807 us | 16x |
| `reconcileUsageCost` | 1.726 us | 2.636 us | 1.5x |
| `parseGitHubReviewEvent` | 0.238 us | 8.913 us | 37x |
| `matchGitHubReview` | 0.099 us | 2.525 us | 26x |
| `safeArchiveMembers` | 0.221 us | 0.225 us | 1.0x |
| `linkStaysInside` | 0.007 us | 0.150 us | 21x |
| `settlementStatus` | 0.024 us | 1.872 us | 76x |
| `constantTimeEqual` | 0.011 us | 0.129 us | 12x |
| `checkedEditText` | 0.070 us | 0.240 us | 3.5x |
| `isTurnModel` | 0.014 us | 0.329 us | 24x |
| `printable` | 0.026 us | 0.092 us | 3.6x |
| `createSseParser` feed | 0.309 us | 1.030 us | 3.3x |

Scaling of the JSON-heavy message helpers (the most expensive path):

| Message count | `turnMessages` TS | `turnMessages` Blood | `isSettled` TS | `isSettled` Blood |
| ---: | ---: | ---: | ---: | ---: |
| 40 | 0.23 us | 45.8 us | 0.23 us | 78.4 us |
| 200 | 0.23 us | 188.9 us | 0.83 us | 245.2 us |
| 500 | 0.43 us | 466.4 us | 2.02 us | 605.5 us |

Startup and footprint:

- `blood/backend/aboiteau_backend.wasm`: 733,766 bytes raw, 250,647 bytes gzip.
- Fresh-process import + instantiation: about 8.4–15.7 ms warm (48.8 ms on the first
  cold run measured).
- Workers and the Vite worker test pool import the wasm as a precompiled
  `WebAssembly.Module`; Bun and the browser bundle fetch the bytes. Browser pages
  that execute a ported module fetch the wasm asset from `/assets/`.

What this means in absolute terms: the microsecond-scale decisions are
negligible; the JSON-heavy helpers are the measurable cost. With a 2 s poll
cadence, a 100-message conversation calling five message helpers per tick spends
roughly a quarter of a millisecond per poll (`< 0.02%` of one core). The cost grows
linearly with message history and shows up as relative regression on small calls,
because every cross-boundary call pays JSON encode/decode and WebAssembly DOM
allocation. If a deployment needs to shave that path, the options are to keep the
message helpers in TypeScript, add a cursor-based Blood API that avoids building
the DOM, or cache the parsed query per poll; none is done here.
