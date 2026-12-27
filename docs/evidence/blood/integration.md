# Integration with main and regression limits

[Backend guide](../../blood-backend.md#historical-evidence) · [Next](layout.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 9–87.
Results and references to “current” apply to the revisions described below.

- [Regression evidence](#regression-evidence)
- [Remaining boundaries](#remaining-boundaries)

## Integration with main `4749fd61` — 2026-12-26

The merge into `1ff451e1` resolved 168 conflicted paths. Both source inventories
retain all exported names: 3,231 from main and 1,928 from the migration branch
(excluding internal Blood adapters). Comparing two TypeScript source trees directly
also compares their distinct private class identities. A second comparison removed
private and protected members from the comparison model only. The seven remaining
generic differences against main passed explicit bidirectional assignments with
shared type arguments, including all 13 job descriptors and their union. Against the migration branch, 386 structural differences were also present in
main; six more involve retained helpers absent from main. The older branch has
intentionally different contracts:

- Strict tenancy applies even when a historical configuration reports legacy mode.
  The old seed identifier is for inventory only. The historical singleton queue
  type remains importable; reading it never enqueues a message.
- A Slack publication request ID alone returns a 409. Approval needs the saved
  preview, actor, team, channel, thread, expiry and revision. A permission snapshot
  is fenced before publication. Turn history reports availability and replay state.
- Forgetting a memory requires its previewed ID and a positive safe integer index.
  Blood validates the request and orders the body. The host compares the ID at
  that index again inside the storage transaction.
- Model reservations check outstanding liability and pin catalogue pricing.
  The broker's final recheck can confirm the eighth consumed call. It cannot
  increment the counter. Legacy boolean callers remain supported. All 476
  combinations of phase, count, activity and cancellation in a comparison
  matrix matched the independent expected outcomes.
- Transport adapters retain cancellation, deadline and stream ownership.
  Differential checks against main matched 623 backoff, 196 request-body and
  2,166 SSE cases. A separate 756-case memory validation matrix and 72 ordered
  body comparisons matched the current contract. On this Mac, a four-field
  forget body took 1.34 µs through the Wasm portal versus 0.12 µs with native
  JSON serialization (median of seven warm runs of 5,000, Bun 1.4.4). This
  measures serialization only, without a storage or network round trip.

The offline storage graph keeps the job descriptor portal separate from the
backend barrel. This cut the audited bundle from 143 to 14 inputs, including
the binary. A compiled macOS arm64 fixture wrote and reopened the synthetic
receipt and wake in separate processes. Linux network-denial verification
requires the Linux runner.

### Regression evidence

- Two new Blood databases produced the same 19,677,901 bytes (5,226,105
  gzip level 9), SHA-256
  `0b40c5e0c1c5c18f93ccd771ac6a80305d84b745ec964260791f56b06c9fd13a`.
  All 2,581 export names and kinds remain; zero imports. Check and lint
  passed, as did 1,785 native tests.
- Bun: 2,949 passed across 360 files in nine batches of 40, with one
  `systemd-analyze` test skipped on macOS. The 66 runtime tests passed.
  Single-process attempts hit disk pressure and a child exit before provider
  acceptance. The ledger suite passed in isolation and in the batched run.
- Workers: 2,081 tests across 220 files, counted once after reruns. The
  first run passed 2,076. After repairing the delivery fixture, passive
  automation lookup and offline collector alias handling, both affected
  12-file batches passed (158 and 120 tests). This aggregate spans builds;
  the entire Workers suite was not repeated after the final rebuild.
  The first run logged four connection losses and a simulated receipt failure.
- Typecheck, configuration, UI, client bundle, provider-egress preflight,
  embedded Slack, portable package and boundary checks, both local conformance
  smoke profiles and quality passed. Relative to main, the lint baseline fell
  from 847 to 627 identities, strict diagnostics from 186 to 127, and 40-token
  duplication from 48 clones / 405 lines to 27 / 235. The vendor telemetry
  census is advisory; all eight required spans and 38 lifecycle events passed.

### Remaining boundaries

Newer main policy still in TypeScript includes consent and credential scope,
delegation and recovery ownership, quota refusals, pricing and compensated
totals, browser restrictions, local cancellation, review-evidence redaction,
patch byte counts, exact edits, publication confirmations and single-dispatch
settlement. Keep these checks in force until their Blood contracts and fixtures
cover the same cases. Portable discovery reads the Blood decision tables and
the host adapters. Registration coverage does not qualify execution: all 54
workflows remain blocked on both evidence profiles.

The Stow pin remains 0.4.4. Earlier disposable AMD64 and ARM64 results do not
qualify a deployed store, a release candidate, or a live conversion. No
deployment or store migration is part of this merge.
