# Who can stand behind a result?

Offline investigation for [#502](https://github.com/chester-hill-solutions/cf-opencode/issues/502) at base `4a10bf7` (through #701) on 2026-12-16. [Accountable delegation](../roadmap.md#accountable-delegation) remains unqualified. No hosted run, credentials, paid model, real publication or release decision.

**A matching receipt can recover a turn and a later steering acknowledgement. It cannot establish who directed, authorized, executed or accepted the work.** Check the original request under current access. Keep uncertain costs held and do not repeat an ambiguous effect. Require fresh authorization before acting again.

## Reproduce from the repository root

```sh
bun run test:workers test/portable-authority.test.ts test/slack-reviewed-draft-episode.test.ts --maxWorkers=1
bun test tests/portable-authority.test.ts bench/hybrid/authority/contract.test.ts
bun run test:workers test/repository-result.test.ts test/repository-source.test.ts test/repository-result-ledger.test.ts
bun test --timeout 30000 tests/repository-runtime-proof.test.ts
bun --no-env-file scripts/smoke-repository-runtime.ts
bun bench/hybrid/authority/check.ts --json
bun bench/hybrid/authority/check.ts --json --qualify
```

Install with `bun install --frozen-lockfile` and
`bun install --cwd runtime/opencode --frozen-lockfile`. Use disposable HOME
and local loopback. On macOS arm64, Bun 1.4.4, base `4a10bf7` plus this
change: **47** contract tests, **27** repository Worker cases, **1** archived
HTTP episode, **2** signed Slack cases, **9** Git proof tests and **5**
OpenCode scenarios passed locally. The initial combined Worker run had
28/30 passes: a shadowed digest broke HTTP inspection (fixed) and Slack
remained settling (passed with one worker). The first Git proof run passed
4/9; Git status failed during the concurrent run. The isolated 30-second test limit passed
9/9; root cause not established. Both test TypeScript projects and scoped
lint passed. The CLI runs only the proposed example: JSON exits 0;
qualification deliberately exits **1**. No hosted result is asserted.

### What survived restart

1. Admit a keyed HTTP request through the local Worker while occupied. It enters the queue. Fixture state advances the turn to running and later completed. A real steer through the Worker makes exactly one prompt call to a mock SDK. The fixture does not run the original model, spend money, accept a result or establish actual settlement.
2. Advance synthetic time beyond 72 hours, admit 51 unrelated turns through the store and verify removal of the original detail and fast key. Reset the actor. Before seven days, select the original conversation's archived submission and control by independent key fingerprints. The [reader](../../bench/hybrid/authority/reader.ts) checks the original turn, both request digests, control generation, run start, event interval and an in-memory pre-restart commitment to both rows (including session and reservation). A sibling target, changed generation or injected actor fails. The original selection must be retained independently. A shared bearer proves operator capability only.
3. The submission archive has ID, digest, delivery, state and times. Control schema v1 preserves the steer status and target turn, session, reservation and request time. Same-key replay resolves the original turn. The control remains acknowledged, consumption unknown. Neither record proves an authorizing policy revision, human identity, actual effect, check, verdict or usage. The storage namespace supplies scope. The pair alone cannot detect a whole-store substitution.
4. Missing authentication returns 401 and changed intent returns 409. Replay leaves storage unchanged and the SDK call count at one. Beyond the seven-day window both replay-only lookups return 410. Missing detail does not permit a new dispatch. The separate signed Slack workflow uses one synthetic operator and mock GitHub, runtime and checks. Its revised draft proves neither independent human acceptance nor this HTTP chain.

## Current source inventory

Read each row independently. A route can authenticate a caller without
archiving that identity. “Unknown” includes legacy records with no usable
binding. Unless explicitly named, the record supplies **no** policy or grant
revision, independent check or acceptance. IDs below are field names, not
values. The [workflow register](../../bench/hybrid/workflows/README.md)
owns route discriminators and parity, including routes outside this exercise.

| Activity | Trust and retained authority | Immutable lookup and observation | Evidence still needed |
| --- | --- | --- | --- |
| Browser queue | [Session and selected workspace](../../src/browser-work-scope.ts), permissions and server-bound creator. [Archive](../../src/turn-receipts.ts) can retain `browserCreator`; [recent requests](../../src/conversation/recent-requests.ts) recheck it. | Key fingerprint → turn ID, digest, state, timestamps. The index is a hint only. | Legacy absence is unknown. Creator linkage does not identify a later director or approval. |
| Slack | [Signed intake](../../src/slack-intake.ts) and [adapter](../../src/conversation/slack-adapter.ts); optional `slackAccessRequester` for workspace access is not general delegation. | Event ID, sequence, digest and bounded delivery state; requester can survive on turn detail, not the generic submission archive. | Delivery does not prove action. Reviewed draft test uses one operator, mocked GitHub and checks. |
| HTTP messages | [API key scope](../../src/api-key-scope.ts) and [message boundary](../../src/index-messages.ts) check capability. A shared operator bearer establishes capability only. | Keyed submission → turn; replay compares intent. Caller `user` is not authenticated direction. | No human principal from bearer or receipt. |
| MCP | [Tool route](../../src/mcp.ts) checks tenant key, conversation scope and capability; rejects operator token. | Tool call can reach Work turn or question ID. No general durable tool-call-to-human join. | Tool success and prompt text cannot confer permissions. |
| Scheduled, manual, webhook | [Saved automation](../../src/conversation/automations.ts) checks profile and binding scope. [Run](../../src/workspace-automation.ts) carries rule ID/revision and trigger kind. | Run ID → queued, skipped or blocked, optional turn, bounded execution state and duplicate counts. | Trigger is clock, manual action or webhook. Configuration author and current authorizing principal are independently unknown in the run; never infer a present human. |
| Steering and interrupt | [Control v1](../../src/conversation/control-receipts.ts) binds digest, control generation and active target. | Control key → turn, session, run start, reservation, request time; interrupt may also enqueue a turn. Requested or acknowledged is not consumed. | No stable steering principal or committed downstream change. |
| Permission answer | [Worker-only access marker](../../src/conversation/browser-questions.ts), manager/work distinction, active turn and session. | Question ID and turn constrain a decision or answer. | No general retained approval/principal pair established. Permission is not review. |
| Delegation and native grant | [Authority evaluator](../../src/objective-authority.ts) compares subject, actor, parent, grant, slot, policy revision, audience and limits. [Native grant](../../src/conversation/native-check-grants.ts) v1 pins binding, paths, expiry and revocation. | Parent/child IDs and decision fingerprint in evaluated facts; native turn/key → request and revision when assigned. | Evaluator inputs are not a durable handoff. Grant issuance is not execution. |
| Cancellation | [Turn](../../src/turns.ts) and archive retain requested, observed stop, settled and verified separately. | Turn ID → cancellation facts; late provider response can still incur usage. | Stop neither authenticates the canceller nor proves zero cost. |
| Reconciliation | [Operator proposal and receipt](../../src/operator-reconciliation.ts) reference approval, ledger/local snapshots, generation and quiescence evidence. | Receipt ID, request digest, session and reservation → observed actual or acknowledged unknown. | Operator label alone is not identity. Releasing a hold cannot manufacture a price. |
| Publication | [Publisher](../../src/conversation/workspace-publish.ts) checks bound and remote heads, associates available checks by commit/tree. | [Request ID](../../src/workspace-publication-contract.ts) → repository, branch, commit, draft PR and time. Recover an ambiguous remote outcome before retrying. | Draft rejection may leave a pushed branch. No inference of director or acceptance from a PR. |
| Text review | [Objective execution](../../src/objective-execution.ts) retains owner role, authorization time, revision, model, input/criteria, reservation and settlement. | Turn and reply digest → owner verdict, rationale, reviewed time. | Covers the one-response profile only. No transfer to a coding patch. |

### Private coding evidence through #701

The [loopback rehearsal](../../test/repository-runtime.spec.ts) is **not**
the steered HTTP turn. It uses a synthetic owner, a disposable Git checkout,
an OpenCode session and scripted provider replies. After both stores restart,
the ordinary private lookup checks current owner access. Separately, the
[test reader](../../bench/hybrid/authority/reader.ts) reads original records
inside the Worker tests. It does not parse that lookup's result, ask a model
or call dispatch. Direct test storage access is not a public inspection API.

| Join | Positive evidence | Limit |
| --- | --- | --- |
| Settings objective head → Work admission | [Claimed approval](../../src/objective-repository.ts) binds creator/owner hash, objective/revision, input, criteria, settings and provider versions, budget, session, turn and grant fingerprint. Compare its ID with `repository-admission:v1` and its digest with the checker pin. | Owner binding is a historical reference. Neither the verified human behind a session nor a distinct director/authorizer is demonstrated by the synthetic host. |
| Broker → assignment | [At-use checks](../../src/provider-channel/repository-broker-authority.ts) resolve branch, dispatch audience, current policy and live generation. [Assignment](../../src/provider-channel/repository-result-proof.ts) commits fingerprint, session, generation, branch and base. | Logical tenant/agent is not proof of a specific executing process or a delegated actor chain. No reusable capability is exported. |
| Source → criterion | [Encrypted capture](../../src/provider-channel/repository-source.ts) keyed by approval digest; [independent checker](../../scripts/repository-runtime/check.ts) verifies recovered bytes, clean base, tree and checker identity before signing. Reader compares the retained snapshot to a separate in-memory selection, pin, Ed25519 statement and final proof. | Historical signed patch observation only. The reader never reads the encrypted bytes; current availability is unknown. The checker attests to one criterion, not human acceptance, a remote effect or independent infrastructure. |
| Seal → usage | [Result](../../src/provider-channel/repository-result.ts) commits pin, check and ledger digests. Reader reports the seal's price state. [Settings verifier](../../src/provider-channel/repository-result-ledger.ts) separately checks calls against holds, retirements, sources and daily totals. | Reader does not independently reprice calls. Unknown remains unknown after release. Interrupted work may have a passing check. No accepting verdict or publication. |

The reader exports only fixed labels, status, booleans and revision. The
scope comparison uses the selected tenant, agent, owner subject and original
conversation. No identity hash, key, patch, signature, prompt, cost ledger
or private path leaves that inspection. A changed objective makes prior
evidence historical. Missing approval, different scope, substituted signature
even with a recomputed check hash, or missing snapshot metadata fails the join.

**Byte availability is a separate question.** `historicalRevision` only
compares objective revisions. Even for the current revision, the reader
reports `currentByteAvailability: "unknown"`. Only a fresh authorized read,
decryption and verification against the original capture can establish
availability at that time. A blob reference and a valid signature cannot.

In the complete loopback case, after restart the authorized source read
succeeds. The test deletes only the encrypted object from the local fixture
bucket, confirms its absence and requires the source read to fail. The
source row, including its snapshot and stale object reference, and both
stores' digests remain unchanged. The reader verifies the historical
statement with or without the reference and makes no recovery claim.
This is a missing-object test, not proof of secure erasure.

## Proposed evidence contract and limits

[Schema v1](../../bench/hybrid/authority/contract.ts) projects existing records. Add missing references to those records instead of another ledger. Pin tenant, Objective revision, turn, operation, attempt, generation and input commitment. Link the direction event and verified principal, parent and narrowed child grant, authorizer, policy revision and decision, resource, audience, operation and expiry. Keep approval separate from execution, later steering and review. Bind the callback to the whole pin, effect and usage to separate states, and the reviewer, decision, protected rationale reference and check to the exact output. A refusal identifies a reviewer without any acceptance.

The [synthetic example](../../bench/hybrid/authority/episode.ts) uses distinct aliases, a public fixture, a simulated ten-cent reservation bound and the real Objective authority evaluator. No dispatch occurs. Reopening serialized records checks an independent in-memory commitment, later steering parent and unrelated attempt. Historical facts cannot authorize current action. Test mutations cover authority, tenant, role and grant substitution, expiry, depth, scope, resource, payload, budget, stale callback, reused events, uncertain effects, repeated keys, altered or missing receipts and stale reviews. New eligibility requires an exact callback pin, a requested effect, held usage and no pre-existing output, check or verdict. Eligibility is an oracle, not a concurrency or exactly-once guarantee. Inspection and export require separate current decisions. Redacted or deleted content prevents rechecking original bytes. This models retention states without proving physical erasure.

- [RFC 8693 §4](https://www.rfc-editor.org/rfc/rfc8693.html#section-4) distinguishes subject from actor. [RFC 9700 §2.3](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.3) motivates audience and resource checks at use. Resolve identities from trusted context. Reject model or caller assertions. Historical actors confer no rights. No token exchange service is needed.
- [PROV-DM](https://www.w3.org/TR/prov-dm/#component3) maps revisions and artifacts to entities, actions to activities, and principals to agents. Use [in-toto subjects](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) and [SLSA provenance](https://slsa.dev/spec/v1.2/build-provenance) as digest-binding patterns. A signer authenticates a claim, not correctness or permission. No standards compliance is claimed.
- The fixture hashes a closed, ordered tuple of public synthetic metadata. For interoperable verification evaluate [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) canonical bytes and [RFC 9162](https://www.rfc-editor.org/rfc/rfc9162.html#section-2.1.4) consistency proofs. Retain count and commitment independently of mutable receipts. Replacing records and the checkpoint together defeats this test. The fixture provides no external anchor or tamper-proof guarantee.
- Minimize retained metadata, separate encrypted content, and use scoped keyed commitments for guessable private material. Omit credentials, prompts and raw identifiers from export. Version keys and preserve verification across rotation. On deletion remove content and relevant decryption keys under policy, retain only permitted tombstones and mark lost verification explicitly. Rotation, erasure, anchor custody and access revocation need independent hosted tests.

### How to interpret the oracles

| Claim | Independent counterexample or limit |
| --- | --- |
| Direction and decision are authentic | [Preflight mutations](../../tests/portable-authority.test.ts) swap director, approver, authorizer, actor, direction/approval IDs or tenant. They change grant depth, parent, scope, audience, expiry, revocation, resource, budget, policy or payload. None is eligible. |
| Retry is safe | An exact observed and settled operation replays. Missing lookup, uncertain effect or unpriced observation requires reconciliation. Wrong generation and late callback fail. This is a decision test; only the Worker tests count actual synthetic sends and compare storage before/after. |
| Review still applies | The independent fixture custodian pins event references, rationale reference and verdict as well as actors. Changed evidence, a refusal promoted to acceptance, a sibling callback or an executor self-review fails even with a refreshed tuple digest. Refusal identifies a reviewer only. |
| History survives | Reordered, removed or edited receipts fail. A real archived control with a different session or hold fails even if its turn and timestamps still match. Removing encrypted content leaves, at most, a historical metadata claim; original bytes are no longer recheckable. |
| Inspection grants no power | Current tenant and action checks precede synthetic inspection/export. Deny missing permission, malformed retention labels and prompt fields. Export emits known fixture aliases, never raw principals or commitments. Actual private recovery rechecks owner and approved scope; no protected product export is demonstrated. |

**Minimal extension.** On existing receipts reference immutable direction and
approval events by scoped ID. Persist the verified subject and acting principal,
decision outcome and fingerprint (covering the exact parent/child grant
snapshot), policy version, narrowed operation and expiry. Preserve separate
actor and generation references on observations and callback IDs. Keep review
event, criterion coverage, verdict, rationale reference and invalidation inputs
on the exact output. Record unknowns rather than backfilling actors. A new
steer is another event; it cannot silently rewrite a prior decision. Require
fresh authorization at use even if a historical decision still verifies.
These fields are a projection, not another token or workflow engine.

For retention, keep the existing replay window distinct from audit retention.
Limit evidence metadata to the approved dispute period; expire linkable IDs
with that purpose. Keep encrypted bodies and rationale separately deletable.
Rotation needs key IDs and historical verification material; deletion needs
independent evidence that copies and decryption keys were removed. A missing
verification key is a gap, not a valid signature. A signed consistency
checkpoint outside the writer's control is needed to detect rollback across
restarts. The in-memory witnesses disappear with the test process.
[BranchWeave](https://github.com/chester-hill-solutions/branchweave/blob/ca0fb8a6669b0fb105526ba12bdbefe1509db34c/docs/adapter-contracts.md)
is a comparison for prepared, observed and unknown effects and retry lookup only.

## Existing owners

`WP-01-TURN`, `WP-01-CONTROLS`, `WP-01-SLACK`, `WP-01-AUTO` and [#482](https://github.com/chester-hill-solutions/cf-opencode/issues/482) cover shared entry and receipt gaps. [#134](https://github.com/chester-hill-solutions/cf-opencode/issues/134) owns real delegation. [#483](https://github.com/chester-hill-solutions/cf-opencode/issues/483) owns scoped and native execution identity. [#467](https://github.com/chester-hill-solutions/cf-opencode/issues/467) owns portable broker continuity. `WP-04-CAUSAL`, `WP-04-PRIVATE` and [#476](https://github.com/chester-hill-solutions/cf-opencode/issues/476) own protected export and import. `WP-08-PROOF` and `WP-08-CODE` own independent check and review coverage, including the missing distinct-role episode. `WP-01-TURN-VERIFY` covers the retained-source checker, not approval to publish (`WP-01-PUBLISH`). Preserve all roadmap gates.
