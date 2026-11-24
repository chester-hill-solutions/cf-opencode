# Branch sync qualification on Aboiteau's repository

The November 23 run used the live public `chester-hill-solutions/cf-opencode` repository and a dedicated draft against `main`. The draft contains one synthetic marker file. The candidate container was built with `cf` and ran in local Docker with the Cloudflare Worker emulator. Workspace preparation and Git operations ran without model prompts or a GitHub credential in Aboiteau. [Qualification PR #136](https://github.com/chester-hill-solutions/cf-opencode/pull/136)

| Step | Observed result |
| --- | --- |
| Manual Sync | The candidate first synced to `856e346372fa70c0ed17bd3f96217dbac0c06357`. A separate checkout pushed `2568dda7162e0943f7487dcbb3a016ace5dae358`. Review retained the first commit until the explicit sync, then showed the new commit and marked the older check intent `different`. |
| Keep synced and restart | The saved mode survived the controller abort and Review showed a cold runtime before rewarming. The controller rearmed the job. A durable claim left by an in-flight sync delayed scheduled recovery. Directly invoking the automatic handler fast-forwarded the checkout to `8f39ab3858e4ce81d702de319692261c0b759258`. |
| Scheduled alarm delivery | A second run let the scheduled job settle before restarting. The emulator delivered the job on its own before restart and again after rewarming. Both scheduled runs returned `local-ahead` against the live draft and preserved the scratch commit. |
| Uncommitted work | After a separate push to `e6aed0f10c2e0511e2c46184751572a86ff49676`, manual sync and the automatic handler each returned `dirty` and preserved the scratch file and previous commit. After removing the scratch file, the automatic handler fast-forwarded to the new commit. |
| Local commits | A scratch-only local commit `8d2993535fb7c671035e177f5437a93327605464` moved the checkout ahead of the draft. Sync reported `local-ahead` and preserved the commit. |
| Exact-commit check | An independent clean checkout matched commit `e6aed0f10c2e0511e2c46184751572a86ff49676` and tree `4c820e354fe527218c8e8c158d242f874e08df18`. All 14 tests in `tests/workspace-repository.test.ts` passed in a read-only Docker container with networking disabled. The container was removed after the check. GitHub reported that same commit on the draft. |

The built-in checker refused source export for this repository. The approximately 23 MiB of distinct tracked blobs exceed the 4 MiB total limit. Two image assets also exceed the 2 MiB per-object limit. Review retained the earlier intent as `different` and the final intent as `unknown` because it had no verified source tree. The passing independent check has separate evidence from the built-in checker.

The Cloudflare deployment remains open. A `cf migrate --dry-run --bundler vite` against the isolated deployment configuration identified the Durable Object bindings and Container configuration for manual migration. [Cloudflare CLI migration reference](https://developers.cloudflare.com/cf/wrangler/migrate/)

A later run qualified the built-in collector and the larger source export on the same draft head. [Follow-up evidence](workspace-check-own-repo-2026-11-23.md)
