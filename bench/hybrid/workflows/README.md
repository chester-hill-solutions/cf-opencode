# Workflow coverage and gaps (#482)

From the repo root with development dependencies installed, run

```sh
bun bench/hybrid/workflows/check.ts
bun bench/hybrid/workflows/check.ts --json
bun test tests/portable-workflows.test.ts
bun bench/hybrid/workflows/check.ts --qualify
```

The first two commands validate the inventory. The third mutates actual registration sources and evidence in memory. The last **must fail today**. It reports blocked counts and an example on stderr. Combine it with `--json` for the complete inventory on stdout. Structural success cannot qualify a host or change the [roadmap gates](../../../docs/roadmap.md#hybrid-execution).

## Investigate a path

Find the registration by exact ID. Its file and line locate the discriminator, and its `workflow` joins to the outcome, accountable team, conditions, actors, required negative result and recovery step. A workflow describes the family of actions. A read within a family does not necessarily exercise its write effects. Actor fields describe roles required for a trustworthy result, not proof of a specific identity. `record` is the trusted source required for review. Preserve unknown or legacy attribution. Never infer the director, authority, executor or reviewer from a tenant, conversation or turn ID.

Follow `current`, `denial` (additional current negative case) or `candidate` to the corresponding evidence key. Run that command and inspect the named test and assertion. The inventory checks their presence in source without executing them. Each witness is limited to the stated synthetic scope. It gives no credit to sibling registrations or another host. A missing link means evidence was not established here, even if a test exists elsewhere.

**Can I safely resume?** With the original request details, current Work supports replay-only receipt lookup. Preserve the key and intent. Verify authorization and exact turn. Changed intent must fail without dispatch. After a lost response, a pending or unknown result is not permission to start a second effect. Preserve any unresolved hold. Current composer recovery still uses the original draft (see `web/workspace/work-composer.tsx`). A fresh client's “Check original request” without re-entering the draft remains proposed. The local restart smoke covers a second scoped client, one prompt and one approval in a synthetic runtime. It does not demonstrate revoked access, durable role attribution or every cost outcome.

## What blocks promotion

- Both profiles require complete path and negative evidence (#482 under #481). All rows are required. Missing current tests, partial fixtures, unknown policy or deadlines and unverified registration families stay open. Standalone also requires independent recovery evidence (#456), even when a local SQLite fixture passes.
- The per-profile `blockers` arrays add the issues specific to each journey. Check deadlines (#439), Slack context retrieval (#440), authoritative records (#442), sign-in replay (#449), standalone wakes (#458) and settlement (#459). Receipt cleanup (#450) is closed. The Slack image checks exercise caption dedupe and refusing unsupported models. They do not qualify web Chat or Context media (#470).
- Delegation (#134), browser handover (#194), web media and draft-free lookup are proposed. Branch MCP and pinned starts are disabled by default. The endpoint returns 404 without `WORKSPACE_PINNED_STARTS=true`. Tenant rollout policy may further narrow starts and name suggestions. These labels describe source defaults only.
- For #502, require distinct director, authorizer, executor and accepting reviewer across request, scoped handoff, authorized action, result, check and review. Recover that chain from trusted records after a later steer, unrelated activity, restart and receipt rollover. The signed Slack draft fixture covers part of this chain. The cross-role episode is outstanding. Steering, approval, automation, publication, review, cancellation and reconciliation retain their own negative oracles.

## Scope of discovery

`discover.ts` walks selected TypeScript source files and supported registration forms. Method IDs are guard evidence. `entry:` leaves methods unresolved, `prefix:` and `forward:` identify delegated families, `boundary:` and `browser:` describe scope checks, `web:` records build outputs, and `delivery:` denotes HTTP or MCP input choices. `admission:` records rate-limit discriminators, including the messages prefix covering replay. These do not establish reachability or successful execution.

Documentation reconciliation covers explicit method and API path pairs in the root README and the two workspace rollout bindings in the runbook. A browser allowlist or delegated prefix match is weaker than a concrete handler. The inventory does not enumerate every delegated leaf, middleware branch, dynamic expression, feature setting, unscanned file or documentation example. Review changes to registration style and extend discovery with a failing mutation before assigning a new path. Never give an unknown path an existing proof by prefix.

## Relation to the hybrid benchmark

The [acceptance protocol](../acceptance.json) compares all-native and hybrid routing for light, mixed and native episodes. Its status is `not-measured` and `executionEligible` is false. This inventory compares evidence available on current and standalone hosts. Its state-only (`state`), scoped, mixed and native labels describe capability needed by a workflow. A scoped file action may occur in a light or mixed episode. A native check may occur in a mixed or native episode. No evidence here substitutes for the protocol's matched inputs, repetitions, correctness, recovery, cost or startup gates.
