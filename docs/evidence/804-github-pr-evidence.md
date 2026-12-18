# #804 — Verified review evidence on GitHub pull requests (bounded hardening)

Base: `316815bd3638852751893c8580ef8aa520f90dca` (2026-12-18), rebased onto `7d514cf922d4fb72ed7e205edc2799abb1cb0964`. Issue:
[#804](https://github.com/chester-hill-solutions/cf-opencode/issues/804).
This slice reuses the PR #240 implementation (#R2-9.8b) instead of adding a
second delivery mechanism. PR issue comments remain the sole channel; commit
statuses and check runs are deferred.

## Delivered slice

- **Explicit owner opt-in, default off.** The agent-scoped code/publish
  connection stores `reviewEvidence` (existing records without it load as
  off). A workspace owner toggles it with `PATCH` on
  `/api/agent/connections/github/code` (owner `github.manage`, CSRF, live
  session). Settings explains that enabling requires a fine-grained token with
  **Issues: Read and write** or **Pull requests: Read and write** in addition
  to Contents, that comments are visible to repository readers and persist on
  GitHub until edited/deleted. Replacing or disconnecting resets it to off.
  Publication returns `evidence.state = "disabled"` with zero evidence calls
  when off, absent or unreadable; publication itself is unchanged.
- **Exact revision and one comment.** The comment carries the legacy request
  marker and a canonical base/commit/tree revision marker. Composition still
  filters retained checks to the exact commit and tree; later heads never
  inherit earlier results. A re-published exact revision under another request
  ID updates the same comment through the canonical marker and/or retained
  comment ID. Retries PATCH the stored comment ID first (404/410 falls back to
  bounded listing), then match only exact leading markers from the connected
  GitHub author, ignoring quoted markers and foreign comments. Over-limit
  listings fail closed.
- **Redaction, safe Markdown and bounds.** Stored and rendered check argv
  strip control/zero-width characters and redact GitHub/provider token
  patterns, long opaque strings, URL userinfo/query/fragment, `KEY=value`
  assignments, authorization schemes and local absolute paths. Mentions are
  neutralised. The body is assembled within 12,000 characters by dropping
  complete rows with an explicit omitted count while always keeping both
  markers, the revision header and the "Not verified" footer.
- **Visible outcomes and safe retry.** Failure classification distinguishes
  `permission_denied` (401/403/404), `rate_limited` (429/rate-limit headers),
  `unavailable` (5xx/network), `invalid_reference` and `unknown`; record
  schema v2 adds `failureReason` while parsing v1 records. Status, publish
  replies, Work, Slack `!review`/`!publish` and archived outcome validation
  accept disabled/pending/delivered/failed summaries with optional reason.
  Work adds **Retry evidence**; API and Slack reuse the existing publish
  resume path with the original request ID. No push, draft creation or receipt
  mutation happens on evidence failure, rate limit or outage; storage write
  failures stay swallowed so local publication is unaffected.

## Files

- Core: `src/workspace-review-evidence.ts`, `src/workspace-publication.ts`,
  `src/workspace-publication-contract.ts`, `src/conversation/workspace-publish.ts`,
  `src/conversation/workspace-publish-evidence.ts`,
  `src/conversation/publication-outcome.ts`, `src/conversation/workspace-review.ts`,
  `src/conversation.ts` (wiring on existing lines).
- GitHub connection: `src/agent-github-contract.ts`,
  `src/agent-github-code.ts`, `src/agent-github-code-broker.ts`,
  `src/agent-github.ts`, `src/browser-work-scope.ts`, `src/credential-read.ts`.
- Operator surfaces: `web/settings/github-access.ts`,
  `web/settings/github-panel.tsx`, `web/workspace/work-publication-data.ts`,
  `web/workspace/work-publication.tsx`, `src/slack-workspace-review.ts`,
  `src/slack-workspace-commands.ts`.
- Docs: `docs/github-app.md`, `docs/runbook.md`.
- Tests/fixtures: `tests/workspace-review-evidence.test.ts`,
  `tests/workspace-publish.test.ts`, `tests/workspace-publication-fixture.ts`,
  `tests/ui-github-access.test.ts`, `tests/slack-workspace-review.test.ts`,
  `tests/slack-workspace-commands.test.ts`,
  `test/helpers/agent-github-code.ts`, `test/helpers/agent-github.ts`,
  `test/helpers/github-code-credential.ts`,
  `test/helpers/workspace-publication.ts`,
  `test/slack-reviewed-draft-episode.test.ts`, `test/slack-publish.test.ts`.

## Local verification

All checks below are local synthetic fixtures; no live GitHub calls, deployment,
credential or Cloudflare binding changes were made.

- Focused Bun suite: `bun test tests/workspace-publish.test.ts
  tests/workspace-review-evidence.test.ts tests/workspace-publication.test.ts
  tests/ui-github-access.test.ts tests/slack-workspace-review.test.ts
  tests/slack-workspace-commands.test.ts tests/workspace-draft-recovery.test.ts`
  — 109 passed.
- Worker suite: `bun run test:workers test/auth-foundation.test.ts
  test/slack-publish.test.ts test/slack-reviewed-draft-episode.test.ts
  test/slack-workspace-review.test.ts test/workspace-repository.test.ts`
  — 96 passed.
- UI and register Bun checks: `bun test tests/ui-workspace.test.ts
  tests/ui-github-access.test.ts tests/work-register.test.ts` — 50 passed.
- `bun run check:lint-ratchet` — 1625 files, 868 existing identities, no new
  debt; scoped ESLint on changed files clean (only pre-existing baseline
  warnings remain in `src/slack-workspace-commands.ts` and its existing test
  helper).
- `bun run check:dry` (51/30 clones, 433/270 lines), `bun run check:telemetry`,
  `bun run check:file-size`, `bun run check:config`, and `git diff --check`
  passed.
- `bunx tsc --noEmit -p tsconfig.ui.json` and `tsconfig.worker-tests.json`
  passed; the root `tsconfig.json` diagnostic output has no new errors in the
  changed files.
- `bun run check:strict-types` after building the existing probe bundles
  (and installing `runtime/opencode` with
  `bun install --frozen-lockfile --ignore-scripts`) passed with 189 existing
  diagnostics and no new debt.

## Limits

- Synthetic GitHub fixtures only. Hosted disposable-repository verification of
  the new Issues/Pull requests permission remains owed when publication is
  authorized.
- Token comment permission is not introspected at connect time (GitHub exposes
  no harmless endpoint); it is classified on first delivery. A 404 can mean
  either missing reference or insufficient access and is grouped with
  permission failures.
- Commit status/check-run delivery, AI review, PR body/label edits, merge
  gating, automatic refresh when new checks arrive, and a host-neutral adapter
  extraction (#806) are out of scope. No evidence digest was added in this
  bounded slice (#801 can consume the strict record).
- Disabled publications do not persist an evidence record; live status/replies
  report disabled when the capability port exists, while archived outcomes
  keep only previously stored summaries. There is no backfill of old
  publications and no automatic retry loop.
- Older delivered comments predating the canonical marker converge only when
  the local retained record for that revision is still within the eight-entry
  history (its marker is used as an alias). Comment deletion/redaction on
  opt-out or disconnect remains manual on GitHub.
