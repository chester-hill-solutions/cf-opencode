# #804 — Verified review evidence on GitHub pull requests (bounded hardening)

Base: `7d514cf922d4fb72ed7e205edc2799abb1cb0964` (rebased from `316815bd`).
Issue: [#804](https://github.com/chester-hill-solutions/cf-opencode/issues/804).
This slice reuses the PR #240 implementation (#R2-9.8b) instead of adding a
second delivery mechanism. PR issue comments remain the sole channel; commit
statuses and check runs are deferred. Review corrections from the first
candidate (`430b1a7`) are included in this commit.

## Delivered slice

- **Explicit owner opt-in, default off.** The agent-scoped code/publish
  connection stores `reviewEvidence`; legacy `{revision, connection}` records
  without it load as off through the shared parser in
  `src/agent-github-contract.ts`. A workspace owner toggles it with `PATCH` on
  `/api/agent/connections/github/code` (owner `github.manage`, CSRF, live
  session); malformed PATCH bodies return `400`. Settings explains that
  enabling requires a fine-grained token with **Issues: Read and write** or
  **Pull requests: Read and write** in addition to Contents, that comments are
  visible to repository readers and persist on GitHub until edited/deleted.
  Replacing or disconnecting resets the opt-in to off. Publication returns
  `evidence.state = "disabled"` with zero evidence calls when off, absent or
  unreadable; publication itself is unchanged. If an owner later enables
  comments for an already published revision with no evidence record, live
  status reports `pending` and Work offers **Retry evidence**.
- **Exact revision and one comment.** The comment carries the legacy request
  marker and a canonical base/commit/tree revision marker. Composition still
  filters retained checks to the exact commit and tree; later heads never
  inherit earlier results. A re-published exact revision under another request
  ID updates the same comment through the canonical marker and/or retained
  comment ID. Retries PATCH the stored comment ID first (404/410 falls back to
  bounded listing), then match only exact leading markers from the connected
  GitHub author, ignoring quoted markers and foreign comments. Over-limit
  listings fail closed.
- **Redaction, safe Markdown and bounds.** Check argv strips
  control/zero-width characters and redacts GitHub/provider tokens, long
  opaque strings, URL userinfo/query/fragment, `KEY=value` assignments,
  auth headers/schemes (including `Authorization: token`), and home, general
  POSIX or Windows paths (including spaced and quoted paths, paths adjacent to
  flags/schemes/hosts or UNC forms such as `-I/workspace/...`,
  `file:/etc/...`, `host:/workspace/...`, `PATH=x:~/.ssh/...` and
  `\\server\share\...`, plus `/workspace/...`,
  `/Users/.../My Documents/...`, `~/...`, `/root`, `/opt`, `/usr`, `/mnt`,
  `/srv`, `/Volumes`, `/Library`). Mentions are neutralised. Redacted argv is
  deterministically clipped to per-argument (2048 chars) and total (8192-byte)
  parser bounds; only an offending invalid check is skipped. Validated
  structural fields (repository URL, branch/base refs and base/commit/tree hex)
  render without opaque-string redaction, so the comment header shows the exact
  base commit rather than `<redacted>`. Retained v1 records are redacted,
  bounded and persisted when parsed, including already-delivered records
  migrated on status read or resume without extra GitHub calls. The body is
  assembled within 12,000 characters by dropping complete rows with an
  increased omitted count while always keeping both markers, the revision
  header and the "Not verified" footer; oversized metadata falls back to a
  minimal bounded summary.
- **Visible outcomes and safe retry.** Failure classification distinguishes
  `permission_denied` (401/403/404), `rate_limited` (only 429 or 403 with
  `x-ratelimit-remaining: 0` or `retry-after`), `unavailable` (5xx including
  503 with `Retry-After`, network/timeout), `invalid_reference` (410 and
  malformed references) and `unknown`; record schema v2 adds `failureReason`
  while parsing v1 records. Status, publish replies, Work, Slack
  `!review`/`!publish` and archived outcome validation accept
  disabled/pending/delivered/failed summaries with optional reason. Work adds
  **Retry evidence** for pending/failed summaries; API and Slack reuse the
  existing publish resume path with the original request ID. No push, draft
  creation or receipt mutation happens on evidence failure, rate limit or
  outage; storage write failures stay swallowed so local publication is
  unaffected. Opting out stops pending/failed retries as disabled; an already
  delivered historical summary remains visible without a GitHub call.

## Files

- Core: `src/workspace-review-evidence.ts`, `src/workspace-publication.ts`,
  `src/workspace-publication-contract.ts`, `src/conversation/workspace-publish.ts`,
  `src/conversation/workspace-publish-evidence.ts`,
  `src/conversation/publication-outcome.ts`, `src/conversation/workspace-review.ts`,
  `src/conversation.ts` (wiring on existing lines).
- GitHub connection: `src/agent-github-contract.ts` (shared connection parser),
  `src/agent-github-code.ts`, `src/agent-github-code-broker.ts`,
  `src/agent-github.ts`, `src/browser-work-scope.ts`, `src/credential-read.ts`.
- Operator surfaces: `web/settings/github-access.ts`,
  `web/settings/github-panel.tsx`, `web/workspace/work-publication-data.ts`,
  `web/workspace/work-publication.tsx`, `src/slack-workspace-review.ts`,
  `src/slack-workspace-commands.ts`.
- Docs: `docs/github-app.md`, `docs/runbook.md`.
- Tests/fixtures: `tests/workspace-review-evidence.test.ts`,
  `tests/workspace-publish.test.ts`,
  `tests/workspace-evidence-migration.test.ts`,
  `tests/workspace-publication-fixture.ts`,
  `tests/github-code-capability.test.ts`,
  `tests/ui-work-publication.test.ts`, `tests/ui-github-access.test.ts`,
  `tests/slack-workspace-review.test.ts`,
  `tests/slack-workspace-commands.test.ts`,
  `test/helpers/agent-github-code.ts`, `test/helpers/agent-github.ts`,
  `test/helpers/github-code-credential.ts`,
  `test/helpers/workspace-publication.ts`,
  `test/slack-reviewed-draft-episode.test.ts`, `test/slack-publish.test.ts`.

## Local verification

All checks below are local synthetic fixtures; no live GitHub calls, deployment,
credential or Cloudflare binding changes were made.

- Focused Bun suite (12 files): `bun test
  tests/workspace-review-evidence.test.ts tests/workspace-publish.test.ts
  tests/workspace-evidence-migration.test.ts tests/workspace-publication.test.ts
  tests/github-code-capability.test.ts tests/ui-work-publication.test.ts
  tests/slack-workspace-review.test.ts tests/slack-workspace-commands.test.ts
  tests/workspace-draft-recovery.test.ts tests/ui-github-access.test.ts
  tests/ui-workspace.test.ts tests/work-register.test.ts` — 168 passed.
- Worker suite: `bun run test:workers test/auth-foundation.test.ts
  test/slack-publish.test.ts test/slack-reviewed-draft-episode.test.ts
  test/slack-workspace-review.test.ts test/workspace-repository.test.ts`
  — 97 passed.
- TypeScript: root `tsconfig.json`, `tsconfig.tests.json`,
  `tsconfig.worker-tests.json` and `tsconfig.ui.json` all passed with
  `tsc --noEmit`.
- `bun run check:strict-types` passed: 189 existing diagnostics, no new debt.
- `bun run check:lint-ratchet` passed: 1643 files, 868 existing identities, no
  new debt. Scoped ESLint on changed files is clean apart from pre-existing
  baseline warnings in changed `src/conversation.ts` and
  `src/slack-workspace-commands.ts` (and its existing test helper); no new
  ratchet debt was introduced.
- `bun run check:dry` passed: 51/30 clones, 433/270 duplicated lines.
  `check:telemetry`, `check:file-size`, `check:config`, `check:client-bundle`
  (7 assets), `check:tenancy-boundaries` (424 files, 0 violations), `build:ui`
  and `git diff --check` passed.

## Limits

- Synthetic GitHub fixtures only. Hosted disposable-repository verification of
  the new Issues/Pull requests permission remains owed when publication is
  authorized.
- Token comment permission is not introspected at connect time (GitHub exposes
  no harmless endpoint); it is classified on first delivery. A 404 can mean
  either missing reference or insufficient access and is grouped with
  permission failures.
- Redaction is heuristic pattern matching, not a guarantee that every possible
  secret encoding is removed; logs/source/prompts are never published and
  operators should still avoid passing secrets in check argv.
- Commit status/check-run delivery, AI review, PR body/label edits, merge
  gating, automatic refresh when new checks arrive, and a host-neutral adapter
  extraction (#806) are out of scope. No evidence digest was added in this
  bounded slice (#801 can consume the strict record).
- Disabled publications persist no evidence record; live status reports
  disabled when the capability is off/absent and reports pending after a later
  opt-in so Work can retry, while archived outcomes keep only previously stored
  summaries (disabled archived summaries remain omitted). There is no
  automatic backfill or retry loop; opting out stops pending/failed retries but
  does not erase an already delivered historical comment summary and never
  deletes comments on GitHub.
- Older delivered comments predating the canonical marker converge only when
  the local retained record for that revision is still within the eight-entry
  history (its marker is used as an alias). Comment deletion/redaction on
  opt-out or disconnect remains manual on GitHub.
