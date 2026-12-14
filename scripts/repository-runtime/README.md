# Local repository broker rehearsal

After the frozen Bun installs in the root and `runtime/opencode`, run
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

A separate local check compared eight startup cases. The fix blocked
six cases that previously started. After restart, none of those six
had a Work turn or broker.
They covered a missing goal at daily limits of $1 and $0.01, a saved
goal at $0.01, $0.50 or $0.797999, and a $1 limit with $0.25 already
held. With a saved goal and no outstanding hold, $0.798 and $1 both
allowed startup. None of the eight cases sent a model request or
incurred a charge.

## After a lost reply

Use [cold recovery](../../test/repository-cold-recovery.test.ts) with
the trusted owner, agent and objective ID. Settings identifies the
original conversation. The lookup returns only a turn ID and state.

- `running` identifies an active Work record. Check the original turn.
- `closed` includes failed attempts. Verify the effect, acceptance and
  settlement separately.
- `unresolved` means the claim lacks matching Work evidence. Have the
  trusted operator reconcile it. Do not submit again. Keep unknown
  charges on hold.

Run the focused Worker checks from the repository root.

```sh
bun run test:workers test/repository-admission.test.ts test/repository-cold-recovery.test.ts
```

The [admission tests](../../test/repository-admission.test.ts) exercise
stale grants, competing claims, interruption between the Settings claim
and Work creation, and a changed revision after a hold is acquired.
Cold reads run concurrently after both stores restart and check that
neither store changes.

## Recovery after dispatch

OpenCode sends actual model request bodies through a private loopback bridge.
The bridge checks the temporary grant and relays each body to the private
repository broker at its expected host. The synthetic upstream model
reports 100 input tokens and 20 output tokens per known response.
The test observes the actual file and cold session log for one read and one
patch. On interruption it kills OpenCode while the last request is outstanding.
It reopens the same session without submitting another prompt, aborts the local
Conversation Durable Object, then checks replay denial and repeated recovery
against its stored slot and the local Settings ledger.

All five local OpenCode scenarios passed twice. On normal completion,
rechecking the approval after restart found one original Work turn,
returned `created: false` and left the synthetic spend unchanged.

| Last step after patch | Model sends | Known USD | Final held USD | Expected result |
| --- | ---: | ---: | ---: | --- |
| Finish normally | 3 | 0.00006 | 0 | One successful execution |
| Cancel before final send | 2 | 0.00004 | 0 | No third inference |
| Cancel with final send in flight | 3 | 0.00006 | 0 | Charge settles, output withheld |
| Drop usage acknowledgement | 3 | 0.00006 | 0 | Replay settles the known charge once |
| Lose provider response | 3 | 0.00004 | 0.266 | Broker and failed Work receipt both show unknown cost |

The trusted fixture supplies the checkout, container labels and startup
acknowledgements. It invokes the cancellation controller with
runtime delivery unavailable. The recorded cancellation remains requested.
Process termination in this test comes from the fixture. No public Work
launch, hosted checkout, native traffic interception, sandbox confinement,
real model quality, live billing or cross-machine restore is established here.

## What qualifies locally

The [checker](check.ts) covers one fixed request to change contract.json to
mills, with one criterion that a dollar equals 1000 mills. It pins that text
independently of the work order. A different goal or criterion needs a new
check. The checker hashes its source before dispatch, captures the two-file
checkout when the final request is pending and inspects it after restart.
It commits the observed diff in a disposable copy, exports the patch and
uses the [branch reviewer](../../integrations/harness/review.ts) to apply it
again on the frozen base. It checks the tree, changed paths and file bytes
without running code from the checkout. The original edit stays uncommitted.

The [Worker verdict](../../test/helpers/repository-verdict.ts) rereads the
owner-scoped grant, repository binding, turn, stored work order and broker
session. It compares the assignment, criterion, checker, workspace and patch
digests with the independent receipt. Missing checks remain unverified,
changed inputs invalidate old checks and a failed criterion is distinct from
an unbound result. Only normal completion with three confirmed, distinct
charges and no outstanding hold qualifies as `verified-local`. Each
interrupted case leaves the right bytes on disk.

Run `bun test tests/repository-runtime-proof.test.ts` for altered, hidden and
out-of-scope changes. The Worker scenarios also exercise absent or malformed
digests, changed orders and bindings, interrupted execution and unsettled usage.

This is local evidence for one scripted operation. Work still has a running
turn when the successful case is inspected. Its objective decision packet
stays unbound with `accepted: false` and no linked cost. A production path
still needs a durable link from the authorized turn to its result,
independent check and settled spend. The rehearsal grants no permission
to accept or publish a result.
