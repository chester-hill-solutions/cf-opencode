# Local repository broker rehearsal

After the frozen Bun installs in the root, `runtime/opencode` and
`bench/hybrid/storage` (native Stow 0.4.4), run
`bun --no-env-file scripts/smoke-repository-runtime.ts` from the root.
CI runs the same command. It needs loopback access, Git, Node and Bun.
It needs no cloud account, container daemon, provider key or live service.

## Before a coding turn starts

At `1529654`, a local probe with no saved objective and a $0.01 daily
limit still created a running Work turn and started the broker. The
first $0.266 reservation failed with HTTP 429. Nothing was charged,
but the task had already started.

The [Worker rehearsal](../../test/repository-runtime.spec.ts) uses a fresh
saved objective, disposable checkout and OpenCode home. The trusted local
host supplies a synthetic owner identity and a private branch credential.
The OpenCode session identifies the runtime. It cannot establish who
signed in to a browser. This rehearsal skips browser authentication.

The review binds the saved revision to that owner, agent, workspace,
OpenCode session, approved task, permissions and frozen Git target.
The saved creator must match the current owner. A goal missing creator
evidence is ineligible. Settings records one attempt before Work starts.
Text and coding requests compete for that same attempt. The claim
persists across revisions and daily budget resets.

If settings change before admission, review the current scope again.
To replace a stale, unclaimed approval, the trusted host must supply
its exact ID as `replacesApprovalID` during that fresh review. Once
claimed, an approval cannot be replaced.

The approved ceiling and remaining daily allowance must each cover three
model calls at $0.266 each ($0.798 total). This is a check of available
funds. Settings reserves each call separately. If another task consumes
the allowance, the broker can still refuse a later call. It rechecks
authority before sending.

A local check blocked six cases that previously started and left
no Work turn or broker on restart. These covered a missing goal at
daily limits of $1 and $0.01, a saved
goal at $0.01, $0.50 or $0.797999, and a $1 limit with $0.25 already
held. With a saved goal and no outstanding hold, $0.798 and $1 both
allowed startup. None of the eight cases sent a model request or
incurred a charge.

## After a lost reply

**Look up the original attempt. Do not submit again.** Supply the
trusted owner, agent and objective ID. Settings identifies the original
conversation. Neither lookup needs a branch credential or the old session.

For the private result, the trusted host calls
[`readApprovedRepositoryResult`](../../src/provider-channel/repository-admission.ts)
with the verified identity and objective. The original Conversation checks
its own identity against the claimed approval before reading storage. It
rechecks the owner and approval after reading the usage ledger. This internal
call does not authenticate a browser session or produce a signed result.
The rehearsal still supplies the original evidence.

- [Work status](../../test/repository-cold-recovery.test.ts) returns a
  turn ID and state. A `running` record can outlive the process. A
  `closed` turn can have failed. When Work is `unresolved`, reconcile
  the original claim before taking further action.
- [Result recovery](../../test/repository-result.test.ts) checks the original
  revision, the signed independent check and the matching Settings usage.
  If `historical` is true, the result and cost belong to a previous
  revision. Never transfer the check to a changed goal.

| Result | Next action |
| --- | --- |
| `unverified` | The broker stopped without recording a signed check. Locate the original check from the pinned checker. |
| `pending` | No final receipt yet. Check whether the broker is still active. If it stopped after recording a signed check, preserve that check and the original observation. |
| `failed` | Review the failed criterion against the recorded change. |
| `interrupted` | Inspect the actual tree and settlement. Changed files can survive interruption. |
| `unsettled` | Reconcile the original provider request. Keep the unknown total separate from the known charges and current hold. |
| `verified-local` | Review the exact patch and criteria. Acceptance and publication still require separate authority. |

`check: missing` means no independent check is bound to a **final**
receipt. It can appear even after the checker signed and recorded its
observation. A trusted host with current authority can finish recording
only the matching original evidence. If the original evidence is
unavailable, leave the result unresolved. Never resubmit.
Unknown usage takes priority over both `unverified` and `pending`.

When the trusted host has both the original observation and the signed
check, it can submit them together to
[`finalizeRepositoryResult`](../../src/provider-channel/repository-result.ts).
Work saves the check, result and any turn completion in one transaction.
If that transaction rolls back, neither new record survives. Settings
still retains the original charges. If only the acknowledgement was lost,
read the saved result first. A retry must match the original evidence.
An older, separately recorded check can still be finalized.

A denied lookup, missing authoritative usage or conflicting receipt
prevents verification. Check current access and recover the original
evidence. Never infer zero cost or permission to retry. The
[Settings ledger](../../src/settings-reservations.ts) has a 30-day
usage retention window. [Cleanup](../../src/settings-do.ts) can remove
the supporting usage rows.

Run the focused Worker checks from the repository root.

```sh
bun run test:workers test/repository-admission.test.ts test/repository-cold-recovery.test.ts
bun run test:workers test/repository-result.test.ts test/repository-result-ledger.test.ts
```

## Recovery after dispatch

OpenCode sends actual model request bodies through a private loopback bridge.
The bridge checks the temporary grant and relays each body to the private
repository broker at its expected host. The synthetic upstream model
reports 100 input tokens and 20 output tokens per known response.
The test observes the actual file and cold session log for one read and one
patch. On interruption it kills OpenCode while the last request is outstanding.
It reopens the same session without another prompt, restarts Work
and checks the original broker slot against the Settings ledger.

At `3d5293c`, one successful edit settled three charges totaling
$0.00006. Its local check passed in memory. After both stores restarted,
the operator could only see a running Work turn without the result.

All six local OpenCode scenarios recover the same result twice
after restarting both Work and Settings. Neither read changes stored
data or adds a provider send. The normal case closes the original Work
turn. A passed check alone cannot turn an interruption into completion.

| Last step after patch | Model sends | Known USD | Final held USD | Expected result |
| --- | ---: | ---: | ---: | --- |
| Finish normally | 3 | 0.00006 | 0 | `verified-local`, one execution |
| Finish with 999 instead of 1000 mills | 3 | 0.00006 | 0 | `failed`, readable bytes fail the criterion |
| Cancel before final send | 2 | 0.00004 | 0 | `interrupted`, no third inference |
| Cancel with final send in flight | 3 | 0.00006 | 0 | `interrupted`, charge settles and output is withheld |
| Drop usage acknowledgement | 3 | 0.00006 | 0 | `interrupted`, replay settles once |
| Lose provider response | 3 | 0.00004 | 0.266 | `unsettled`, Work failed with unknown cost |

For example, a lost provider response leaves $0.00004 confirmed and
$0.266 held. The final total is unknown (`costUSD: null`). A release
can reduce the hold to zero without establishing the final charge.
This also applies when an operator acknowledges the unknown amount.
An operator-recorded actual charge and older reservations without the
new attempt binding require the ordinary reconciliation path. This
private check cannot certify them.

The trusted fixture supplies the checkout, container labels and startup
acknowledgements. It invokes the cancellation controller with
runtime delivery unavailable. The recorded cancellation remains requested.
Process termination in this test comes from the fixture. No public Work
launch, hosted checkout, native traffic interception, sandbox confinement,
real model quality, live billing or cross-machine restore is established here.

## What qualifies locally

The normal, wrong-scale and lost-provider-response cases also check a
**private host** link to Stow. The local
host imports the pinned base and applies the two-file checkout's change
under the approved turn's single logged `patch_contract` call. OpenCode
edits Git, not Stow. The host checks both revisions against Git outside
the writer. The repository workspace digest is not a Stow revision ID.
After a committed ledger lookup, the host passes the operation, parent
and selected ID to [finalization](../../src/provider-channel/repository-result.ts).
Work records that locator with a digest of the original seal in the same
transaction. A retry cannot attach or replace a selection. That transaction
does not include the prior Stow write or any provider send.

In the 1000 and 999 cases, retire the SQLite receipt writer after Stow
publishes the edit. The ledger's pre-commit fence rolls back the terminal
update, leaving the original intent. Restart native Stow and reopen the
ledger. Look up the operation derived from the approved turn, require a
committed outcome and read that revision without another PUT. The
[pending-intent control](../../bench/hybrid/storage/objective-stow.test.ts)
also withholds intermediate ancestry after HEAD moves: the answer stays
unknown until the chain is available, and neither read repairs the intent.
The lost-provider-response case retains the terminal edit receipt.

This is a transaction rollback followed by service restart. The trusted
adapter retains the review plan until the original result is sealed.
Separately, roll back the first Work result transaction and lose the
caller's reply after commit.
Before any finalizer retry, evict Conversation and Settings, advance Stow
HEAD with identical files and reopen the service and SQLite edit ledger.
The [host](continuity.ts) also stages a readable losing edit. Reject it,
a different committed operation and a substituted parent or revision.
Withholding intermediate ancestry must give `unknown` with either a pending
intent or a terminal receipt. Count Stow PUTs separately from the intentional
competing writes. Then close the writer, discard its launch plan and delete
the entire OpenCode run directory, including the checkout. Reopen only the
existing Stow data and intent ledger. Missing state must not provision a
replacement. The private source RPC supplies the credential-free binding
checked against the original pin. The reader derives the operation from
the verified turn and rebuilds the fixed pilot review from the authorized
tenant and agent, retained snapshot and binding. It needs no new prompt.
The portable controller records one immutable association from the verified
Conversation identity and full repository binding to its retained Objective
store at its approval/admission boundary, before launch and before continuity.
The binding covers the repository receipt: binding id, repository, base
branch, working branch, base commit and expected base commit. Admission is
idempotent: repeating the same verified identity and binding returns the
existing association without creating another store, while an absent mapping
is never provisioned by continuity. Continuity resolves only the registered
association from controller state, never a caller path and never by scanning,
and opens the store only after its owner marker matches. A fresh process also
resolves only that association. Absent, ambiguous, superseded or substituted
associations refuse without effects; replacement requires explicit
authorization of the current association digest and retains the prior record
for audit. The controller root must be an owned real directory with no
group/other permissions (for example 0700 or read-only 0500), and
`store-map.json` an owned single-link regular file with no group/other
permissions (for example 0600 or read-only 0400, at most 512 KiB); symlinks,
hard links, traversal segments, wrong ownership or over-shared permissions
refuse before serving. The map schema is strict, entry and store IDs cannot
duplicate, replacement links form rooted acyclic chains with unique current
associations, and the digest covers canonical ordered fields. Writes use one
serialized lock file (atomic create with no-follow and fsync, fail-closed
stale lock, 5 s wait), a private temp file, file fsync, atomic rename and
controller-directory fsync; pre-existing stale temp files are ignored and the
writer removes only its own failed temp file, so no partial map becomes
visible. A directory fsync failure after rename reports an uncertain
persistence result while keeping the completed map and store for an
idempotent retry. A replacement caller is
trusted controller code rather than a separately signed operator request. The
map holds at most 256 lifetime associations and replacements and at most
512 KiB; overflow refuses before creating a store or writing the map.

By default the digests remain unkeyed integrity checks under the controller
root trust anchor. `startObjectiveControllerService` also accepts optional
`integrityKey` (32–256 base64url characters) and `previousIntegrityKey`
for local host-keyed HMAC-SHA256 map integrity (`hmac-sha256-v1`). Keyed
maps carry only a key fingerprint and MAC, never the key; unkeyed readers
refuse keyed maps and keyed readers refuse unkeyed, wrong-key or tampered
maps. During rotation, configure the new key plus the previous key so reads
accept either until the next mutation reseals with the new key; this is local
map-integrity tamper detection, not remote custody or cross-host authenticity.
The bearer token and controller root remain host configuration trust anchors.

To keep that mapping out of Worker/DO/D1 and every Cloudflare surface, the
synthetic local controller exposes it only through
[`controller-service.ts`](controller-service.ts): a loopback-only
(`127.0.0.1`) HTTP service started with an explicit controller root and a
32–256 character bearer token over a per-start random path. Optional
host-keyed map integrity keys stay in service configuration and never cross
the wire or appear in responses. Its only
operations are `POST /admit`, `/resolve`, `/replace` and `/associations`,
each strict-schema JSON and reusing the store-map functions above. Every
request requires the bearer token compared by SHA-256 digest in constant
time; bodies over 64 KiB and responses over 512 KiB are refused; extra
fields, caller paths, malformed JSON, wrong media types and other paths or
methods fail closed. Nested identity, binding, repository receipt and
authorization shapes are validated before dispatch, so malformed nested
payloads return `400` without touching the mapping or returning a store refusal
reason; resolve returns only the opaque store ID and association digest, never
a directory path. Controller refusals return only a bounded reason; unexpected
errors expose nothing. The service stays a synthetic reference module in this
rehearsal, not a deployed production service or signing authority.

[`controller-client.ts`](controller-client.ts) is the trusted host/Worker-side
adapter. It accepts only a validated loopback controller endpoint and token,
sends one POST per call with manual redirects and a 5 s default (30 s maximum)
timeout, validates strict response schemas and bounds response bytes, and never
retries. Every failure throws a typed `ObjectiveControllerError` with a
discriminated `code` and typed subclasses, so callers can branch without
matching messages: `ObjectiveControllerConfigurationError` (`invalid_endpoint`,
`invalid_token`, `invalid_timeout`), `ObjectiveControllerRequestError`
(`invalid_request`, `request_too_large`), `ObjectiveControllerTimeoutError`,
`ObjectiveControllerTransportError`, `ObjectiveControllerRedirectError`,
`ObjectiveControllerStatusError` (carries `status`),
`ObjectiveControllerResponseError` (`oversized_response`,
`malformed_response`) and `ObjectiveControllerRefusalError` (carries the bounded
`reason`, with `Objective store unavailable: <reason>` as its message).
A timeout or lost reply does not retry and may occur after the controller
already committed an admit or replace. Safety comes from one bounded attempt,
idempotent admission returning the existing association (`created: false`) if
repeated, and replacement requiring explicit authorization of the current
association digest.

In this synthetic rehearsal the trusted host asks the Worker approval path for
the verified Conversation identity and sends it with the repository receipt to
the loopback admission command before launch; the loopback host forwards that
call through [`controller-client.ts`](controller-client.ts) to the
authenticated [`controller-service.ts`](controller-service.ts) module owning
the controller root. Continuity accepts either the local trusted-root resolver
or the authenticated controller resolver; the fresh reader requires the
authenticated controller resolver. The
authenticated resolver sends only verified identity and binding through
`controller-client resolve`, accepts only the strict opaque `storeID` and
association digest (never a directory path), and then opens only
`<trusted stores root>/stores/<storeID>` after UUID, real-directory and
owner-marker validation; it never reads `store-map.json`, admits or
provisions. The rehearsal's fresh child reader and joined fixture use that
authenticated path with local controller root, loopback endpoint and bearer
token configuration; the direct local resolver remains for in-process
controller/store-map tests. The hosted Worker deployment still has no
controller filesystem binding and no production controller service; the
mapping is never stored in Worker, Durable Object or D1 storage. Focused
checks are `bun test tests/repository-controller-service.test.ts
tests/repository-store-map.test.ts`.
Resuming with the same verified identity and binding
reuses the existing association: seeding reuses an existing HEAD only while it
equals the original source, an advanced or different tree refuses without
writes, and an existing conflicting edit intent still fails closed. Resume
reopens the store as a single writer; concurrent writers for one association
are not supported, and the controller root lock serializes map updates only
(removing a stale lock you believe is dead can race the original holder's
release).
The owner lookup must revalidate the claimed approval and retained patch,
select the committed ledger result and reconstruct the selected tree
without writing to Stow or reissuing authority. An unsigned inspection
compares the retained patch against a clean reconstruction from the selected
Stow files and modes. Its observation must agree with the original pinned
check; it cannot replace the signature or grant acceptance. The later HEAD is not the
answer. Missing bytes prevent reconstruction even if signed metadata remains.
[readRepositoryContinuity](../../src/provider-channel/repository-continuity.ts)
joins the private result and source RPCs, then rechecks the result and current
authority after host reconstruction. A changed Objective or revoked owner
blocks this read, including changes during reconstruction. The v1 response
contains the original result and selection, never the decrypted patch.
The pinned signature covers Git evidence, not Stow IDs. The trusted adapter
and signer are still local; the loopback supplies the adapter, not a caller
credential. No deployed host wiring, public coding route, acceptance,
distributed atomicity or whole-host power-loss recovery is established.

The [checker](check.ts) covers one fixed request to change contract.json to
mills, with one criterion that a dollar equals 1000 mills. It pins that text
independently of the work order. A different goal or criterion needs a new
check. The checker hashes its source before dispatch, snapshots the two-file
checkout when the final request is pending, and inspects it after restart.
The rehearsal now captures the actual uncommitted Git source with
[`captureWorkspaceSource`](../../workspace-source-checkpoint.ts), stores it
through `captureApprovedRepositorySource` on the original Conversation, and
recovers the encrypted bytes with `readApprovedRepositorySource` after a
Conversation restart. Before signing, the independent checker requires the
returned bytes to equal the original capture, verifies the complete patch
length, original approved assignment, binding, turn and revision, recomputes
the tree, patch and workspace digests, reconstructs the declared tree on the
clean base with `verifyWorkspacePatchTree`, and uses the
[branch reviewer](../../integrations/harness/review.ts) to apply the recovered
patch again. Changed, truncated, wrong-assignment, historical or substituted
evidence is refused before any signature is produced. It checks the tree,
changed paths and file bytes without running code from the checkout. The
original edit stays uncommitted.

Before the first model call, the trusted local host pins the checker
source digest and a fresh Ed25519 public key. The independent loopback
checker signs the assignment, criterion, checker digest, Git tree,
workspace and patch digests, pass decision and completion observation.
Only the checker holds the private key. This tests a host-controlled
checker without hosted attestation. The adversarial Worker tests use
synthetic signatures and do not exercise Git.

Run `bun test tests/repository-runtime-proof.test.ts` for altered, hidden and
out-of-scope changes. The Worker scenarios also exercise absent or malformed
digests, changed orders and bindings, interrupted execution and unsettled usage.

### Turn-bound source capture

The private host must supply the original pinned assignment, the complete
patch from [Git capture](../../workspace-source-checkpoint.ts) and its SHA-256
to [`captureApprovedRepositorySource`](../../src/provider-channel/repository-admission.ts).
The original Conversation checks the verified owner, approval, stopped broker,
assignment, repository and base. It retains one encrypted copy independently
of the latest workspace checkpoint. A changed objective bars new captures.
The original owner can still read the earlier snapshot as historical evidence.

[`readApprovedRepositorySource`](../../src/provider-channel/repository-admission.ts)
returns the bytes and their binding after restart. This internal handoff trusts
the host to supply the original capture. The Worker does not run Git or
independently establish that the patch produces the declared tree.
The [Git test](../../tests/repository-source-snapshot.test.ts) reconstructs
the tree on a clean base. The [Worker tests](../../test/repository-source.test.ts)
use synthetic patches for storage, replay and refusal checks. The
[offline OpenCode rehearsal](../../test/repository-runtime.spec.ts) now carries
the actual uncommitted capture through encrypted retention and a Conversation
restart before the independent checker signs, while the
[checker proof tests](../../tests/repository-runtime-proof.test.ts) reconstruct
the clean base and refuse changed, partial, wrong-assignment and stale
evidence. A production checker must still inspect the exact bytes and sign its
own result.

The result is local evidence for one scripted operation. Every result
retains `accepted: false`. The rehearsal grants no permission to accept
a result, publish a change, or launch public coding.
