# Built-in workspace check on Aboiteau’s draft PR

The built-in collector ran against commit `e6aed0f10c2e0511e2c46184751572a86ff49676`
and tree `4c820e354fe527218c8e8c158d242f874e08df18`. GitHub reported that commit as
the head of the live draft. The qualification left the draft branch untouched.
[Qualification PR #136](https://github.com/chester-hill-solutions/cf-opencode/pull/136)

## Built-in collector and Review

The local Cloudflare Worker emulator and candidate Docker agent used Manual Sync
to reach the draft head. The Worker verified and encrypted a 32,698,809-byte
framed snapshot. The collector claimed it, downloaded it, and reverified its
Git objects, binding, commit, tree and source digest before invoking
`bun --no-env-file --no-install test ./tests/workspace-repository.test.ts`.
All 14 tests passed in the network-disabled checker. The collector observed the
same commit and tree before and after execution, confirmed container cleanup,
and submitted the receipt through the collector API. Review returned `completed`,
`passed`, `matches`, exit code `0` and cleanup `confirmed`.

| Evidence | Value |
| --- | --- |
| Check request | `67bad4dc-6c23-4c1d-8a9e-ec897b0d41d8` |
| Collector attempt | `856a4fa9-fb3e-4bd2-887e-a90aa8acd5aa` |
| Offline checker image | `sha256:dee64e95c23f85cd02b292b1d9662313058774e81beea4dd035760646049daec` |
| Local source digest | `fe464f650335b835f2cf0bbfaede4a689806700a871bb12bb4991845437a186d` |

## Isolated Cloudflare deployment

`cf` built and deployed the candidate to an isolated Worker. A
temporary authenticated route prepared only the PR #136 conversation using the
existing runtime readiness logic. Preparation ran without a model turn. From
the bound `main` base, the normal Manual Sync endpoint returned `synced` and
Review reported the exact draft commit and tree. The normal check API exported
the snapshot to R2. Its source endpoint returned 783 files with the expected
commit and tree and a verified hosted source digest of
`42e28370b38baaae9d0a14023ed6b3c20fc210fa149968bfbe96a89e08ab2fa9`.
The source digest includes the workspace binding, which differs between the
local and hosted runs.

The hosted Keep synced alarm ran naturally before the controller restart and
again after the workspace was reopened. Both alarm runs reported `current`.
Review reported a cold workspace after restart and the same commit and tree
after recovery. The qualification conversation was then set back to Manual
Sync. The temporary preparation deployment was replaced with candidate Worker
version `930994c0-f4f5-4a81-9e0e-00c2b3a4a416`. The preparation route then returned
`404`, and the stored source still downloaded and verified to the same digest.
