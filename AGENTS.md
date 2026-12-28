# Contributing to Aboiteau

[README](README.md) · [Canonical plan](docs/roadmap.md) · [Live work register](TODO.md)

The roadmap owns priorities, dependencies, acceptance criteria and release
gates. `TODO.md` owns current assignments, progress and stops. Use evidence
files for detailed receipts. Keep personal notes, issues and PR checklists as
supporting material. Do not maintain another plan or task list. The proposed
Aboiteau trial (WP-12-REGISTER) uses synthetic items only. Continue updating
`TODO.md` until a verified, approved cutover replaces it with a pointer.

## Vendor-neutral, Blood-first core

Follow [PORT-G](docs/roadmap.md#standalone-host-and-cutover-retained-port-scope).
Keep fresh install, ordinary use, data export and transfer, backup, restore,
upgrade and rollback possible without a Cloudflare account, SDK, registry
or service. Keep Cloudflare supported as an optional adapter. No hosted
vendor may be mandatory. Isolate GitHub, AI provider, storage and platform
APIs behind replaceable adapters; keep their types out of core contracts.

Put portable decisions and state transitions in Blood. Prefer native Blood
where practical; use portable Wasm when the host requires it. Keep host code
narrow. Document why each exception needs the host and which boundary it
serves. Preserve strict tenancy, trust boundaries, safety gates and billing
controls across adapters. Add each independently loaded portable entry to
`scripts/portability/boundaries.ts` and test both rejected and allowed imports.

## Each contributor updates the register

1. **At pickup**, read the [delivery order](docs/roadmap.md#product-work-order)
   and current register on the latest base. Claim an existing row or add a
   unique ID under its priority. Use the roadmap ID and a short suffix for
   independently owned slices. Check concurrent work and agree ownership
   before editing the same files. Include the responsible role, roadmap
   link, dated status, evidence, blocker, next action and completion test.
2. **As work proceeds**, update your row in the working branch at material
   progress, verification, each stop, block, handoff and closeout. Include
   this change in the same PR where feasible. At a stop, say exactly where
   execution ended, why, who owns the next step and what will resume it.
   At handoff, record the receiving owner and the last verified revision.
   Read-only reviewers send findings to the row owner for integration.
3. **Report evidence precisely.** Distinguish local checks, PR CI, merged,
   verified on main, deployed and verified live. Identify the command,
   artifact, commit, PR or run and its result. Record skipped checks, failed
   attempts and unknown outcomes. A green build cannot establish live
   behavior. A task entry cannot authorize spending, credentials, publication
   or a rollout. Keep the approval required and the safe interim state visible.
4. **Before pushing TypeScript changes**, run `bun run check:strict-types`
   on the proposed revision and include the passing result in the handoff.
   If it fails, hold the push and report any blocker. Do not relax baselines.
   For missing probe sources, run both local builds:
   `bun scripts/native-storage-qualification/build-probe.ts` and
   `bun scripts/provider-egress-qualification/build-probe.ts`, then rerun the check.
5. **Before merge**, fetch current main. Preserve other contributors’ rows,
   reconcile same-ID changes with their owner, and remove duplicate claims.
   Never replace the register wholesale with an older branch. Run
   `bun test tests/work-register.test.ts` and the relevant project checks.
   Update the roadmap in the same change if priorities, criteria or actual
   gate evidence change. Only the roadmap records a gate transition.
6. **At closeout**, leave truthful pre-merge status and the exact pending
   check. Record later merge, main CI or hosted evidence in the PR or
   handoff immediately and fold it into the register in the next substantive
   change. Avoid recursive status-only PRs. Keep unresolved items visible.
   Compact completed rows after linking durable evidence. Never reuse an ID
   for unrelated work.

Keep credentials, account identifiers, customer content and private local
paths out of the register and public evidence. Preserve unrelated working
changes. Use [development instructions](README.md#local-development) and
[verification guidance](README.md#testing-and-measurements) for the project.
