# December 1 code assessment and plan reconciliation

This is a dated evidence and review record. The [master plan](../roadmap.md#current-product-sequence)
alone owns priorities, work status, dependencies and gate closure. The initial
assessment excluded product documentation; the subsequent user-requested
reconciliation read the existing plans and their recorded decisions.

## Plan validation summary

**Adjust.** The implemented remote-agent workflow fits the existing master
plan. The assessment adds two locally reproduced permission findings and a
current quality-gate blocker. It does not replace the recorded timeout/budget
decisions, invalidate prior artifact-specific hosted results, or redirect the
user-selected standalone Linux replacement track.

The inspected tree was based on `28edaf3` with substantial existing tracked and
untracked edits. These results describe those bytes, not a clean `28edaf3`
release. Tests used a disposable source copy without credential files and
linked installed dependencies. Read-only quality ratchets later ran against
the working tree and its trusted HEAD baselines; fixed qualification-bundle
generation wrote ignored build inputs. No product source was changed by the
assessment. README files, product docs, ADRs, marketing and prior assessments
were excluded from initial discovery; manifest descriptions were incidentally
visible and excluded from judgment.

## What the plan already covers well

The master plan already separates local implementation, native image checks,
hosted workflow evidence, representative task outcomes and external adoption.
Existing work owns the findings; a second backlog or new approval engine would
duplicate it. R1-4 supplies neutral questions/answers and retained replies,
R1-7 supplies the execution boundary, and R0-2/3/23 owns task/cost/reuse evidence.

Checks ran on Darwin arm64, Bun 1.4.4 and Node 26.3.1. Vitest reported 4.1.12.
The initial restricted runs could not bind loopback test servers. The passing
runs below used local-server access with synthetic fixtures; they made no
deployment or live model request. Durations are one observation per suite,
with some checks running concurrently, not application latency benchmarks.

| Command/check | Result | Evidence scope |
|---|---|---|
| `bun --no-env-file run test` | 820 passed / 0 failed across 105 core/tooling/qualification test files, 66.45 s; then 16 passed / 0 failed across 3 runtime test files, 0.186 s | Local fixtures, including bounded local subprocess/server tests. |
| `bun --no-env-file run test:workers` | 695 passed across 104 files, 70.80 s | Local Workers/DO runtime with synthetic bindings and mocked external operations. |
| `bun --no-env-file run typecheck` | Passed | All configured TypeScript projects after restoring nested dependency links in the disposable copy. |
| `bun --no-env-file run check:config` | Passed | Production/test configuration boundary. |
| `bun --no-env-file run build:ui` and `check:client-bundle` | Passed; 4 JavaScript assets checked | Build and known forbidden marker/import scan, not a complete secret or browser security audit. |
| `node_modules/.bin/eslint . --no-cache` | 0 errors, 994 warnings | Repository lint scope includes tests and bundled UI. |
| `bun --no-env-file run check:quality` | **Failed at `check:lint-ratchet`** | Added complexity identities in `assertAccountingPolicy` (20 → 21) and `durableUsageEvent` (32 → 38), another explicit `any` identity in the usage-ledger test, and stale allowances. No baseline growth was reported. |
| Separately run `check:strict-types`, `check:dry`, `check:file-size` | Passed | 209 accepted extra compiler diagnostics; duplication at existing ceilings; 4 scanned files over 800 lines with no growth. These passes do not make the aggregate green. |
| Separately run `check:telemetry` | Passed as advisory | The scanner does not establish application trace coverage. |

Representative coding effectiveness, comparative operating advantage and cost
per accepted task were **unmeasured in this assessment**. The earlier four-cell
smoke and narrow hosted receipts remain evidence for their recorded artifacts;
they do not supply the outstanding representative matrix.

## Gaps, conflicts, or redundancies to fix

| Finding | Reproduction / reconciliation | Canonical disposition |
|---|---|---|
| **E19: cross-tool secret-file guardrail** | Construct rules with `buildPermissionRules(defaultSettings({}).permissions)`. Use the installed `@opencode/core` shell parser and permission evaluator on the strings below. All 3 protected-file shell probes resolve to `allow`; direct `read` on `/workspace/.env` resolves to `deny`. No command was executed and no credential file was read. | Extends the known **E1 / R1-7a/R1-7** boundary. Repair and regress the guardrail; keep OS/egress enforcement and arbitrary repository-code probes mandatory for G1. |
| **E20: browser decision parity** | Project one active-turn repository-inspection request and one shell request with `projectQuestions`; render `QuestionCard` with React's `renderToStaticMarkup`. Both render only Allow once / Always allow / Reject. Inspection advertises `once, allow_repository_inspection, reject`; shell also advertises `use_repository_tools`. | **R1-4b/c, #142.** Render supported advertised options and use the existing answer/grant service. No new server route or approval persistence. |
| **E21: current candidate quality gate** | Run the checked-in quality aggregate against the working tree and trusted HEAD baselines. Lint identities fail despite ordinary lint exiting successfully. | **R0-1 prerequisite.** Repair new debt, tighten stale allowances, rerun the combined gate; retain earlier green receipts as historical. |
| Timeout / budget interpretation | The same observation-only timeout and $0.10 budget / $5 actual-usage case are already **E8/R0-22** and **E9/R0-3**. | Preserve the chosen policies. Finish hosted proof, accurate wording and exposure measurement. Do not infer authorization for automatic stop or a hard spend cap. |
| Prior hosted evidence | The blind assessment did not inspect the earlier E18, E16, dispatch, daily-run, reply-reconnect or provider-proxy receipts. | Keep those artifact-specific passes; requalify changed artifacts and remaining scenarios. G0/G1/G1-C remain open. |
| Target architecture and release scope | The current code runs on Cloudflare; the plan also includes user-directed **PORT**, scoped identity and gated external pilots. | Retain PORT and its separate cutover gate. Internal shared-token use does not qualify external access. Publication and positive hosted feedback filing remain on hold. |

The policy probe cases were deliberately selected to compare three default
shell readers with direct file reading and two controls. They measure policy
consistency, not general exploit frequency or model accuracy:

```text
cat /workspace/.env                                  -> allow
head -c 32 /workspace/.env.production                 -> allow
rg --hidden --no-ignore . /workspace/.env              -> allow
read action on /workspace/.env                        -> deny
cat /workspace/ordinary.txt                           -> allow
cat /var/lib/aboiteau/state/auth.json                  -> deny
cat /workspace/ordinary.txt && rm -rf /workspace/disposable -> deny
```

The two rendered approval cases establish an omitted browser capability and an
unadvertised choice. They do not establish that the omitted server grant fails,
or provide a full browser interaction/accessibility assessment.

## Existing code/product references to reuse or extend

- [Rules](../../src/permissions.ts), [defaults](../../src/settings.ts) and
  [permission regressions](../../tests/permissions.test.ts): immediate E19 guardrail.
  [Synthetic boundary probe](../../scripts/probe-credential-boundary.ts) and
  [provider qualification](../../scripts/provider-egress-qualification/preflight.ts):
  native enforcement; **KNOWN_OPEN_G1** is an exposure result, not a security pass.
- [Question projection](../../src/questions.ts), [answer control](../../src/conversation/control-plane.ts),
  [repository grants](../../src/conversation/repository-inspection.ts),
  [Work answer types](../../web/workspace/work-data.ts) and
  [approval card](../../web/workspace/question-card.tsx): one existing contract
  and grant store. Reuse [question](../../test/questions.test.ts),
  [inspection](../../test/repository-inspection.test.ts) and
  [Work](../../tests/ui-workspace.test.ts) fixtures.
- [Accounting policy](../../src/accounting-policy.ts), [usage parser](../../src/usage.ts)
  and [usage tests](../../test/usage-ledger.test.ts): E21 repair under existing
  strict, lint, duplication and size checks.
- [Benchmark protocol](../../bench/comparison/protocol.ts) and
  [results accounting](../../bench/comparison/results.ts): existing 10 authored
  tasks, 5 fault scenarios, oracles, cold/warm repetitions and explicit unknowns.
  `runEligible: false` is retained; this document does not authorize execution.
- [Reply qualification](../../scripts/work-reply-qualification/rehearse.ts),
  [submit browser fixture](../../scripts/smoke-work-submit.ts),
  [publication browser fixture](../../scripts/smoke-work-publish.ts) and
  [DO-abort regression](../../test/work-reply-restart.test.ts): existing
  restart/reconnect/handoff verification assets.

## API impact and validation notes

**No public API change is needed for E19, E20 or E21.**
`GET /api/conversations/:key/questions` already returns advertised options;
`POST /api/conversations/:key/questions/:id` and MCP `answer` already accept the
two scoped decisions. Extend the Work client type and presentation without
changing those shapes. Preserve turn identity, first-answer-wins, denial feedback,
binding/session ownership, expiry and the audit. Unknown options cannot be
silently mapped to `always` or `once`.

Strict tenant-scoped authentication and structured delegation remain material
contract work under R1-5/6 and R1-4f/g. Keep the existing coupled-client/hard-cut
policy and named retained-data requirements. Historical preset and transcript
proposals are design input; they do not become new endpoints needed by this fix.

## Final adjusted plan, summarized

The [canonical current sequence](../roadmap.md#current-product-sequence) now owns:
local gate and permission repairs; matching native candidate qualification;
targeted hosted delivery/recovery; conditional repository publication; portable
caller/reply flows; useful actions/automation; actual task/cost/recovery measurement;
and gated identity/pilot expansion. PORT, credential enforcement and foundation
recovery continue under their own dependencies. No gate or existing hold changed.

## Handover items for engineering, enumerated

These are evidence mappings to the [immediate work packets](../roadmap.md#immediate-work-packets),
not a second execution queue.

1. **E21 / core:** preserve policy/event semantics while reducing the named
   complexity and replacing the added test type escape; tighten stale allowances
   and produce one passing combined `ci:local` receipt.
2. **E19 / security:** use synthetic files and the installed parser/evaluator to
   prove cross-tool guardrail consistency; keep credential/egress enforcement
   and repository-code exposure as separate native acceptance.
3. **E20 / callers:** render exact supported advertised choices; verify retained
   grants, denied/unknown choices, stale/foreign/binding cases, limits and restart
   using the existing API and fixtures.
4. **Qualification / operator:** prepare exact candidate/resource/budget/cleanup
   packets for remaining hosted cases; retain publication/feedback holds and
   representative-benchmark restrictions until separately authorized.

The assessment's buyer comparison used official Codex, Claude Code and GitHub
Copilot workflow/pricing pages retrieved December 1. Its subjective rating was
not task-success, demand or cost evidence. C0 keeps the equivalent Linux/OpenCode
baseline; G0 keeps representative task acceptance; G3 keeps demand evidence.
