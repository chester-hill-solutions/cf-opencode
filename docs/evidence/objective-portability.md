# A saved Objective after a provider configuration change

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
