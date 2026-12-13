# What a reviewer can reconstruct offline

Run `bun test tests/objective-portable-proof.test.ts` from an installed checkout.
The [test](../../tests/objective-portable-proof.test.ts) exercises the
[fixed local pilot](../../integrations/harness/objective-pilot.md) in two
temporary directories. Admission records are synthetic. Git operations,
the local journal, revocation, the receipt reader and the independent
checker run locally. There are no provider calls.

The sender recovers a receipt through the original private journal, writes
a static review and copies only the receipt and final two patches alongside
it. The sender then revokes its grant and deletes its working directory.
The reviewer has a separate copy of the frozen plan, base fixture and checker.
The only Work links in the JSON identify synthetic turns under
`objective.invalid`. The static review contains no Work links or actions.

| Question | Evidence available to this reviewer | Limit |
| --- | --- | --- |
| What was requested? | The receipt matches the pre-agreed plan fingerprint, goal, base, task assignments and checker. | The reviewer needs that plan independently. |
| What could the sender do? | The fixed exercise permits one local, zero-spend run. Its original access fails after revocation. | The files confer no credentials. They cannot authenticate a sender. |
| What happened? | The declared admissions, recovery and delivery can be compared for consistency. Earlier dependency checks remain stale. | Model consumption and incorporation stay unknown. These admissions do not establish live execution. |
| What changed? | The reviewer applies the two patches to a fresh base and reconstructs the individual Git trees and the exact combined commit and tree using the fixture's deterministic Git metadata. | Patch headers alone cannot prove the individual commit histories or who authored them. |
| What passed? | The reviewer reruns the independently pinned checker against the combined bytes. A changed patch, checker, commit, plan or stale input blocks the corresponding check. | The checker evaluates only the fixed currency example. No authorized human acceptance or publication is established. |

A matching receipt is a consistency check. It does not authenticate an
issuer or establish freshness against a remote branch. Source patches are
sensitive. This exercise uses only synthetic data and does not establish a
safe general export for arbitrary repositories.

## Single-agent boundary

The separate [saved Objective](../objectives.md) case supplies private
canaries in the plan. The derived decision omits those values, reports
missing evidence and unknown cost, and grants no authority. The local
reader refuses the private record and a decision relabelled as accepted.
Do not distribute a private Objective response as an offline report.

The [roadmap's independent review](../roadmap.md#objective-continuity)
still requires permission to disclose the relevant intent and authority,
an authenticated link between the exact result and the original revision,
attributed acceptance or refusal and rationale, and a way to establish
what changed after the review. This local exercise does not transfer
ownership or qualify a restore on another host.
