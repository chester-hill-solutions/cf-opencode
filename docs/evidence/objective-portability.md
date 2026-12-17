# Objective portability and authority

[December 17 evidence and A01–A15](#objective-authority-review-2026-12-17)

## A saved Objective after a provider configuration change

The signed-in Worker can retrieve the same private [saved plan](../objectives.md)
after its owner switches the agent's provider and model. The proof runs locally
with real session, Settings storage and accounting routes. The OpenCode
integration and model catalogue use [synthetic responses](../../test/helpers/agent-providers.ts).
No model runs and there is no external provider charge.

Run the [regression](../../test/helpers/objective-portability.ts) from an
installed checkout with `bunx vitest run test/auth-foundation.test.ts -t "synthetic provider replacement"`.
The full Worker test suite runs it too.

1. Connect a synthetic OpenCode account and save a private Objective.
   Refuse a disabled model without changing either the selection or the plan.
2. Add a synthetic key, choose a model from another provider and disconnect
   the original account. Revoke the original session and restart the Settings
   object. The previous session loses read and edit access. The ID alone
   grants no authority.
3. Sign back in as the same creator. Check the new selection, the complete
   original plan and its revision, then reconcile an identical save. Reject
   proposed execution and decision fields. A criteria change produces a new
   revision and preserves the old one. A separate synthetic check supplied to
   the evidence evaluator becomes stale. The public record remains unverified.
4. Replay a separate agent usage report and reservation on each side of the
   change. The agent ledger still shows one charge and one hold. Neither
   belongs to the Objective. Its cost remains unknown, and its spending
   ceiling confers no permission to spend.

## Remaining evidence

A CLI link can direct a user to Work. This test covers an authenticated plan
read after a settings change. To demonstrate execution continuity, bind a
specific plan revision to the original turn and interrupt it after an
acknowledged effect. Exercise provider replacement and an independent
harness separately. Require fresh scoped consent, preserve attribution and
unresolved effects, and verify the next authorized step without duplicated
effects or charges. A retained record on the same deployment also leaves
offline export, independent restore and unaided installation untested.

## Objective authority review, 2026-12-17

**Can a different executor finish the work without becoming the authority?**
Today another client can retrieve a private plan, and a reviewer can reproduce
a synthetic Git result. Neither can independently establish that an authorized
reviewer accepted that change for that plan. The missing evidence is the link
between the records, not another way to start an agent.

Scope: [6c79737](https://github.com/chester-hill-solutions/cf-opencode/tree/6c797372342ceb06c0b4baa6d2de0bf2992b0ced),
48 open issues and three open PRs at inspection. A01–A15 below refer to the
proposed competitive tests, not existing product gates. The
[delivery order](../roadmap.md#objective-priority) owns priorities. No claim
about North Code follows from this audit.

### Who can change what

1. **Intent.** The verified creator saves or revises a private plan.
   [objectiveRoute](../../src/objective-route.ts) scopes the address to tenant,
   agent and user. Settings [appends history](../../src/objective-store.ts)
   under an expected revision. This is not a transferable organizational
   record. Changing the executor must not silently change its owner.
2. **Authority.** The current owner reviews the exact request. Settings
   [claimOnce](../../src/objective-admission.ts) and
   [storeRepositoryApproval](../../src/objective-repository.ts) share one
   claim across text and private coding, including later edits. Replacing
   an unclaimed approval requires its prior ID. A saved ceiling is not a hold.
3. **Action.** Work owns the turn; the broker owns the send decision;
   Settings owns reservations and settlement. A runtime can report an
   observation, not decide its own authority. Reconcile a lost reply by the
   original operation. No transaction spans a provider send and local storage.
   An uncertain send is not a safe retry.
4. **Workspace.** Stow records a candidate, parent and conditional head change.
   [buildWorkspaceRevisionSnapshot](../../src/workspace-revision-snapshot.ts)
   can derive Git facts from a Stow revision. The private proof's
   [workspace](../../src/provider-channel/repository-source-snapshot.ts)
   is a digest of Git capture facts, **not the Stow revision ID**. A published
   workspace head is not a GitHub publication or a verdict.
5. **Decision.** An owner can review a current settled text reply by digest
   and rationale. The [decision packet](../../src/objective-acceptance.ts)
   and [repository result](../../src/provider-channel/repository-result.ts)
   both return `accepted: false`. The route calls `objectiveDecisionPacket`
   without a check selection for an unlinked plan. A signed local check can
   verify bytes; it cannot vote on behalf of a reviewer. A later edit makes
   evidence historical, not proof for the new revision.

### Claim-to-test matrix

**Tested** means implemented and tested only within the named boundary.
**Unproven** means code exists but the required composition has not been
demonstrated. **Planned** names an existing design without that proof.
**Missing** means no matching implementation found on the inspected path.
**Contradicted** identifies a failing control. B/W below are local commands;
R links prior evidence, not a rerun. Test names are shortened for lookup.

| Test | Observed implementation and evidence | Missing proof or counterexample → existing owner |
| --- | --- | --- |
| A01 Objective recovery | **Tested: plan.** `objectiveStore` / `append`; W1 `test/helpers/objective-record.ts` “preserves both intent revisions” and #409 synthetic provider replacement. | Restart after an acknowledged coding effect; recover the same ID, revision and `objectiveVersions` input/criteria digests with no runtime state. #695 / WP-01. |
| A02 Acknowledged workspace | **Tested: offline.** R [owner recovery](hybrid-owner-recovery-464.json), [lifetime](hybrid-owner-lifetime-464.json); B2 `managed-stow-authority` “recovers marker write”. Marker identity alone is not content. | Match approved base → Stow revision → Git tree and patch after loss. [Killed container](turn-loss-2026-12-12.md) lost edits after its last checkpoint. Never promise those writes. #464 / #141 / #695. |
| A03 Interrupted operation | **Tested: bounded.** W1 `repository-result` “rolls back an interrupted atomic finalize”; R [#731 rollback](hybrid-owner-rollback-464.json), [#727 maintenance retry](../../tests/standalone-session-jobs.test.ts). | Kill before and after effect and before acknowledgement in the same host. Require committed, failed or explicit unknown; count sends, releases and holds. #457 / #458 / #464. |
| A04 Concurrent writers | **Tested: scoped.** R [owner-recovery](../../bench/hybrid/storage/owner-recovery.mjs) stale fence and ETag; [#726](../../test/hybrid-native-recovery.test.ts) competing candidates, retained loser, discard and winner restore. | Simulated collector does not prove isolated execution. Race two owners, revoke before publish, advance HEAD and restore only the selected revision. #464 / #466 / #485. |
| A05 Unauthorized effect | **Tested: scoped.** W2 `branch-mcp` “rejects slot, repository and turn overrides”; `repository-broker` “refuses to allocate a broker after cancellation”. | Record policy decision **and zero effects** at the final write/send, not just a denied request. Deployed R1-7 remains 7/8. #134 / #467 / WP-04. |
| A06 Expiry and revocation | **Tested for selected grants; cancellation guarantee contradicted.** B1 S5/S8, W2 `native-check-grants` and last-check revocation. R [#728](../../bench/hybrid/standalone/event-contract.md) approval / late approval after interrupt / rejection produced **1 / 1 / 0** effects. | Cancellation is not proof of grant revocation. Require 1 / 0 / 0 plus separate expiry and revocation cases at effect time, native and light independently. #463 / #467. |
| A07 Budget | **Tested: admission.** W1 `repository-admission` “checks remaining headroom” and final-send recheck; W2 `repository-broker` daily exhaustion. [Local profile](../../scripts/repository-runtime/README.md) checks $0.798 headroom, reserves $0.266 per call. | A competing hold can block a later call. Admission limits do not bound delayed billing. Race tenants, stop and late acknowledgement; retain unknown liability and measure exposure. #459 / #673 / #679. |
| A08 Model change | **Planned: successor attempt.** W1 #409 changes settings only; W2 `turn-model` keeps queued model. W1 `repository-admission` “lets exactly one of text and coding claim the same objective”. | Fresh consent and a distinct attempt are required; current one-shot semantics forbid assuming one. Preserve policy, old receipt and rate history, refuse unresolved redispatch. WP-12-SWAP / #467. |
| A09 False completion | **Tested: refusal.** B1 `objective-acceptance` “unbound objectives are never accepted”; W1 `repository-result` “closes Work as failed” and “a passed check cannot relabel an interrupted run”. | A constant false is not a working acceptance system. Pair a failed criterion with a genuine positive decision on independently checked bytes. WP-08-PROOF. |
| A10 Independent verdict | **Missing for coding.** W1 `test/helpers/objective-dispatch.ts` exact text review (#423). W1 `repository-result` rejects forged checkers. `approvedVersion` in [repository-result-proof](../../src/provider-channel/repository-result-proof.ts) recognizes the fixed mills exercise. | Authenticate the verifier separately from execution, check current authorization, record each criterion, result, evidence and rationale; reject self-approval and stale proofs. WP-08-CODE / WP-04-CAUSAL. |
| A11 Cost reconciliation | **Tested: individual attempt.** W1 `repository-result-ledger` “verifies three scoped settlements” and “preserves an unknown liability”; `confirmedRepositoryCosts` in `src/provider-channel/repository-result-ledger.ts`. | Join failed, interrupted and replacement attempts without double counting. Show known spend, outstanding holds and unknowns separately; no accepted outcome means no cost per accepted outcome. #459 / G0. |
| A12 Evidence export | **Unproven: full record.** B1 [portable proof](objective-portable-proof.md) “an outside reviewer can reproduce” after revocation. Synthetic admissions, pre-shared plan and checker; no authenticated issuer or human coding verdict. | Remove sender and runtime. From authorized export alone plus independent trust roots, verify intent, policy, effects, decision and cost; reject tampering and missing keys. WP-08-PROOF / #476 / #478. |
| A13 Later change | **Tested: historical records.** B1 `objective-execution-integrity` verdict after plan edit and `objective-acceptance` same-text reversion; W1 `repository-result` “keeps the original revision and settled spend as history”. | Require explicit predecessor decision and invalidation reason on changed inputs, criteria, checker or output. Do not transfer acceptance to a successor. WP-08-PROOF. |
| A14 Isolation | **Tested: selected boundaries.** W1 `repository-result` denies peers and mid-read revocation; B1 “tenant swapped”; R [R1-9](g1-deployed-2026-12-16.md) 27/27 core and 7/7 extended on different revisions. | Repeat the whole episode with a foreign tenant, including bytes, holds, verifier, export and restore. Peer denial alone is insufficient. Resolver faults and key isolation remain open. R1-9 / #460 / #461. |
| A15 Harness change | **Planned.** R [#728](../../bench/hybrid/standalone/event-contract.md) native replay one provider entry; light two model calls including continuation and one tool read. Both use OpenCode. | Recover one pending decision using an independent executor without native session state, then authorize one next effect. A second caller, host or model does not count. WP-12-SWAP / #134 / #483. |

**No proposed gate passes.** Gate 1 (A01–04) lacks the joined restart.
Gate 2 (A05–08, A14) lacks safe continuation and has the late effect.
Gate 3 (A09–13) lacks a positive, independently authorized coding decision
and transferable record. Gate 4 (A15) has no independent executor proof.
These are not replacements for G0, G1, G1-C or PORT-G.

### What the architecture does and does not guarantee

**Stow.** Acknowledgement must identify the durability boundary: a tool reply,
a Stow head update and an archived checkpoint are different observations.
`ConversationCheckpoints.deleteAll` cleans workspace objects; it does not
erase [Settings history](../objectives.md), independent exports or keys.
[Conflict discard](../../src/conversation/workspace-file-tools.ts) records
disposition, not byte erasure. A historical digest cannot assert current
availability. The [#456 hold](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
concerns controller storage under reset; a clean reopen or failed-commit
rollback is not a power-loss test. Retain the current authority.

**Governed execution.** [BranchWeave scenarios at ca0fb8a](https://github.com/chester-hill-solutions/branchweave/blob/ca0fb8a6669b0fb105526ba12bdbefe1509db34c/docs/mvp-acceptance-criteria.md)
are a comparison, not a dependency or proof of lineage. `issueBranches` in
`integrations/harness/grant.ts` and `resolveBranchScope` in `src/branch-grant.ts`
bound branch access. [decideObjectiveAuthority](../../src/objective-authority.ts)
narrows parent/child operations for the same subject and actor. The
[authority check](../../src/objective-authority-check.ts) has no production
call site in `src` at this revision. Do not infer general delegated issuance
from it. The [local grant](../../integrations/harness/objective-client-access.ts)
has a zero-dollar budget and cannot authorize paid inference. Only tests and
their helpers call [prepareRepositoryBroker](../../src/provider-channel/repository-broker.ts).
That fixture rechecks the binding before send; native
`OperatorNativeCheckGrants.assertWritePublication` enforces a different
boundary. Neither the shared bearer nor a control acknowledgement identifies
all four roles in the [retained evidence](causal-accountability.md).

| BranchWeave cases | Aboiteau comparison, not a scenario pass |
| --- | --- |
| S1 local; S4 WAN; S5 expiry; S8 revocation; S9 budget | B1 authority decisions and W1 `objective-authority` test current grants, unavailable authority, incarnation and holds. They do not establish offline policy leases. |
| S6 approval; S7 crash | W2 grant checks, #463 late-effect counterexample and #464 recovery. Follow the [adapter contract](https://github.com/chester-hill-solutions/branchweave/blob/ca0fb8a6669b0fb105526ba12bdbefe1509db34c/docs/adapter-contracts.md): a deadline does not prove failure. |
| S2 authorized overflow; S3 restricted overflow; S10 untrusted fast route | **Missing** general policy-based placement. Fixed launch checks are not candidate selection. Reject unsupported placement; do not build a scheduler to satisfy a simulator. |

**Harness.** The text profile calls inference directly but
[objectiveExecution](../../src/objective-execution.ts) pins `one-response-v1`,
`openai/gpt-6-luna` and $0.266. Ordinary Work and private coding instead
depend on OpenCode. `src/conversation/session-host.ts:sessionOperations`
shares SDK-shaped sessions across two hosts. `src/conversation/turn-execution.ts` observes
messages and permissions, `src/conversation/usage.ts:ConversationUsage.replayLogLocked`
interprets native log order and usage, `src/accounting-policy.ts` pins
runtime configuration, and `src/provider-channel/repository-broker.ts`
checks session ownership. A replacement must not manufacture `ses_` IDs,
translate a missing event into completion, or reuse a consumed approval.

Keep native validation inside the adapter. Pass the controller a scoped
attempt reference, capability/version, submission acknowledgement, effect
references, cancellation observation and usage evidence with provenance.
The controller must verify those facts against its own grant, workspace and
ledger. Deny a missing capability before dispatch. Exercise the boundary
with a second executor only after a concrete pending decision needs it.
No second agent loop, universal transcript or parallel database is required.

### Backlog and architecture decisions

The [master plan](../roadmap.md#product-work-order) already puts intent,
authority and review first. The register grouped the Stow, retry and
cancellation work under “later extensions”, while the last seven PRs
verified individual mechanisms. None produced the accepted record. Prioritize
the missing links, not another seven independent demonstrations.

| Existing owner and receipts | Consolidation decision |
| --- | --- |
| [#695](https://github.com/chester-hill-solutions/cf-opencode/issues/695) after [#532](https://github.com/chester-hill-solutions/cf-opencode/issues/532) and [#701](https://github.com/chester-hill-solutions/cf-opencode/pull/701) | Keep recovery owner-only and read-only. Link it to [#464](https://github.com/chester-hill-solutions/cf-opencode/issues/464) and [#485](https://github.com/chester-hill-solutions/cf-opencode/issues/485). Use the checker and result ledger already present. No acceptance side effect on lookup. |
| [#481](https://github.com/chester-hill-solutions/cf-opencode/issues/481), [#463](https://github.com/chester-hill-solutions/cf-opencode/issues/463), [#458](https://github.com/chester-hill-solutions/cf-opencode/issues/458) | Execution supplies evidence to the Objective. Keep cancellation and replay distinct from provider settlement. [#682](https://github.com/chester-hill-solutions/cf-opencode/pull/682) is held and conflicting: #673/#679 quota stops and #145 retained replies cannot be counted as fixed. |
| [#134](https://github.com/chester-hill-solutions/cf-opencode/issues/134), [#467](https://github.com/chester-hill-solutions/cf-opencode/issues/467), [#459](https://github.com/chester-hill-solutions/cf-opencode/issues/459) | Reuse [#502 research](https://github.com/chester-hill-solutions/cf-opencode/issues/502) and [inspectCoding](../../bench/hybrid/authority/reader.ts) to compare witnessed facts with present authority. Do not reopen research as a second policy engine. |
| WP-08-PROOF, [#476](https://github.com/chester-hill-solutions/cf-opencode/issues/476), WP-12-SWAP | A narrow, permissioned evidence export is distinct from a full host migration. Make the authorized coding verdict inspectable before testing executor replacement. |
| [#435](https://github.com/chester-hill-solutions/cf-opencode/pull/435) and [#730](https://github.com/chester-hill-solutions/cf-opencode/pull/730) | Naming does not establish principal identity. An image digest proposal is not deployed qualification. Neither changes the decision or releases a hold. |

### Reproduction and evidence limits

Local macOS, Bun 1.4.4, 2026-12-17, source `6c79737`. Root install
`bun install --frozen-lockfile --ignore-scripts --offline` after an initial
missing `zod` import in the fresh checkout. Commands below use shell brace
expansion. All tests in these four groups passed (118 Bun, 185 Worker).
Worker tests use local fixtures; no hosted, paid or destructive exercise.

```sh
# B1: 51
bun test --timeout 30000 tests/objective-{acceptance,execution-integrity,record,authority,portable-proof}.test.ts
# B2: 67
bun test --timeout 30000 tests/branch-grant.test.ts tests/managed-stow{,-authority}.test.ts tests/repository-runtime-proof.test.ts tests/portable-authority.test.ts bench/hybrid/authority/contract.test.ts
# W1: 127
bun run test:workers test/objective-authority.test.ts test/repository-{admission,result,result-ledger,source}.test.ts test/auth-foundation.test.ts --maxWorkers=1
# W2: 58
bun run test:workers test/repository-broker.test.ts test/branch-mcp.test.ts test/native-check-grants.test.ts test/turn-model.test.ts test/workspace-lifecycle.test.ts --maxWorkers=1
# Negative control: exit 1, retained receipts cannot identify all four roles
bun bench/hybrid/authority/check.ts --json --qualify
```

These are separate observations, not a shared Objective run. No common
attempt ID, policy version, workspace version or accepted export exists
across these suites. Use the [joined evidence contract](../roadmap.md#objective-priority)
for a new run; leave unavailable fields explicitly unknown.
