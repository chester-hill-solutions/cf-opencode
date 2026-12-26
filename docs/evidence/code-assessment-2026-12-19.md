# December 19 findings reconciliation

This note reconciles the December 19 code-first evaluation with the
documentation and open issues on `origin/main` at `dcaaa978` (2026-12-19).
The initial evaluation ran against a local checkout of `main` at `167dc34`
(2026-12-12), which is 878 commits behind the December 19 baseline. Product
documentation was excluded from the initial pass; it was read only for this
reconciliation.

## Scope and measured results

- Initial evaluation revision: local `main` at `167dc34ff69aa09aef0677ca150150a8f5d2e8e0`
  on macOS arm64 with Bun 1.4.4, Node 26.3.1 and Vitest 4.1.12.
- Current-baseline recheck: source, tests, migrations and docs at
  `origin/main` `dcaaa97817a786e61875c0ae218b4f6df629b880`. Only pure-module
  probes for the findings below were run at that revision; the full suites
  were not rerun there.
- Local checks at `167dc34`: `bun run test` passed 1,429 + 50 runtime tests
  (0 failed, 110.6 s); `bun run test:workers` passed 1,171 tests (161 files,
  0 failed, 172.9 s); `bun run typecheck`, `check:config`, `check:quality`,
  `bun run lint` (0 errors, 903 baselined warnings), `bun run build:ui` and
  `check:client-bundle` passed. Coverage artifacts dated December 15 reported
  86.5% Worker V8 line coverage on `src/**` (17,995 / 20,794).
- Not run: Docker/container smoke, browser/Playwright flows, live Slack,
  GitHub or model-provider calls, deployment or migration commands. Live task
  effectiveness and cost remain unmeasured.

## Findings on `origin/main`

### Resolved or already documented — no new issue

**Shared operator/MCP bearer bypassed tenant scoping on `167dc34`.** The local
checkout accepted global `API_TOKEN`/`MCP_TOKEN` bearers before tenant
binding and skipped browser scoping for them. `origin/main` replaces this
with R1-6 per-tenant hashed API keys (`migrations/0004_api_keys.sql`,
`src/api-keys.ts`, `src/api-key-scope.ts`); `/mcp` requires an API key and
rejects the operator token (`src/mcp.ts:326-340`), and tenant bearer
resolution rejects the operator token (`src/auth-session.ts:530-575`). The
operator runbook records the hard cut and credential boundaries
([tenant API keys](../runbooks/api-keys.md)); the roadmap records R1-6 as
implemented/merged with deployed qualification owed and R1-4e as awaiting
external OAuth-scope/G1 qualification. Issue #134 records the
scoped-key contract; #805 tracks the broader enterprise identity lifecycle.
The local finding is closed on `origin/main` and is not filed again.

**Wrangler in scripts.** `package.json` scripts `dev`/`deploy` still invoke
Wrangler. `origin/main` documents this as an accepted exception until
`cf migrate` can move containers ([runbook](../runbook.md) §"Why the deploy
command is still wrangler", lines 425-433) and in roadmap §4.2 item 19. Not a
new product finding; no issue opened.

**Evaluated workflow and coverage facts.** The implemented workflows, market
context and local test/coverage measurements from `167dc34` are recorded above
and in the [December 10 assessment](code-assessment-2026-12-10.md); the findings
they cover map to #802 (spend ceilings), #803 (provider data-path
policy), #805 (enterprise identity), #807 (standalone operational assurance),
#629 (agent-scoped GitHub credential), #134 (delegated caller contract) and
the PORT/MEM tickets. No duplicate issue was opened for those.

### New findings and dispositions

| # | Finding | Evidence | Disposition |
|---|---|---|---|
| E30 | At `dcaaa978`: **Hosted Worker rate limits key only by client IP.** `clientKey` uses `cf-connecting-ip`, then `x-real-ip`, then the first `x-forwarded-for` entry, then `"unknown"`; every scope uses `${scope}:${clientKey}` (`src/rate-limit.ts:20-27,59`). Auth, message, branch-MCP, provider, objective and feedback callers share this scheme. Users behind a shared NAT/proxy share a bucket, there is no per-credential limit, and the fallback trusts client-supplied headers when `cf-connecting-ip` is absent. Existing tests assert IP keying and the fallback (`tests/rate-limit.test.ts:7-31`). Standalone acceptance already specifies a per-credential limit (`docs/clean-host-acceptance.md:904-972`) and the roadmap target says to key by authenticated principal and ignore untrusted forwarding headers (`docs/roadmap.md:2999`). | Probe at `dcaaa978`: a request with only `x-forwarded-for: 198.51.100.4, 10.0.0.1` keyed as `messages:198.51.100.4`. Source: [rate-limit.ts](../../src/rate-limit.ts). | **[#839](https://github.com/chester-hill-solutions/cf-opencode/issues/839) closed.** Resolved by [#902](https://github.com/chester-hill-solutions/cf-opencode/pull/902): authenticated principals have separate buckets; pre-auth uses the platform address or the shared unknown bucket. |
| E31 | At `dcaaa978`: **SSE frame parser misses CRLF and multi-line data and never flushes a trailing frame.** `createSseParser` splits only on `\n\n`, overwrites `data` on repeated fields, and drops the final buffer at EOF (`src/sse.ts:9-29`). Used by the session observation stream (`src/conversation/session-observation.ts:1,12`); polling/wake paths bound the impact to delayed or missed stream reactions. | Probe at `dcaaa978`: CRLF frame produced 0 messages; two `data:` lines produced only the second. Existing tests cover LF single-line frames only (`tests/sse.test.ts`). Source: [sse.ts](../../src/sse.ts). | **[#840](https://github.com/chester-hill-solutions/cf-opencode/issues/840) closed.** Resolved by [#885](https://github.com/chester-hill-solutions/cf-opencode/pull/885) and [#901](https://github.com/chester-hill-solutions/cf-opencode/pull/901): CRLF and repeated data fields are supported. Finite streams can flush a trailing frame explicitly. |
| E32 | At `dcaaa978`: **HTTP-date `Retry-After` falls back to one second.** `retryAfterSeconds` parses numeric seconds only (`src/backoff.ts:2-7`); Slack retry (`src/conversation/slack-adapter.ts:541`) and GitHub feedback retry (`src/harness-feedback-github.ts:104,118`) use it. | Probe at `dcaaa978`: `retryAfterSeconds("Wed, 21 Oct 2026 07:28:00 GMT")` returned `1`. The fallback is explicitly asserted by `tests/backoff.test.ts:13`, so it may be intentional. | **[#840](https://github.com/chester-hill-solutions/cf-opencode/issues/840) closed.** Resolved by [#885](https://github.com/chester-hill-solutions/cf-opencode/pull/885): HTTP dates and numeric delays share the retry cap and invalid-input fallback. |

## Limits

This reconciliation confirms only the listed findings against `dcaaa978` and records their subsequent fixes.
It does not replace a full assessment at `dcaaa978`: the large change set since
`167dc34` was inspected only around the findings and their related docs and
issues. Deployment-side behavior, live connectors, container/recovery
exercises and model-task outcomes were not rerun.
