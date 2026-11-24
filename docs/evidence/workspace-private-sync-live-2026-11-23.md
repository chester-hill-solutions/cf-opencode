# Hosted workspace sync on the private fixture

The isolated Cloudflare Worker used the existing
private fixture, conversation and draft PR. The hosted run used the same
published candidate container and `cf` for the Worker deployment. Two commits
from an independent checkout added two lines to `sync-qualification.txt`.

## Manual Sync

The restored workspace began in Manual Sync at `fc03b49678b0ffb3052c36f80640a62e3f4ffa45`.
After the first independent push, Review stayed on that commit and tree for
65 seconds. The explicit sync returned `synced` and showed commit
`d89ba6626892ef2dbd64929deef5cc4fea81fe10` and tree
`98c92e8cbba7c764fd78690a0dcf2c99ec8e3aa6`.

## Keep synced after controller restart

Keep synced reported `current` on a natural alarm before the controller
restarted. The restart request returned HTTP 500 as the controller aborted
itself. The next read showed a cold runtime, the same session and repository
binding, and retained Keep synced mode. A second independent commit was
pushed while the runtime was cold. Reopening the workspace restored the first
edit under a new runtime generation in the same session.

The next natural alarm returned `synced` and advanced Review to commit
`2b9bba9a356404b334bd8a61c6aab543b44efebd` and tree
`3d075799541841a9d9a756cce77ae112367c3e92`. Review marked both older check
intents `different`.

## Fresh Review check

The normal collector claimed the hosted export and ran
`bun --no-env-file --no-install test ./fixture.test.ts` in network-disabled
Docker. Both tests passed. Freshness matched before and after execution, and
the collector confirmed container cleanup. Hosted Review reported
`completed`, `passed`, `matches`, exit code `0`, and cleanup `confirmed`.
An independent GitHub read confirmed the exact commit and tree on the open
draft.

| Evidence | Value |
| --- | --- |
| Qualification Worker version | `635b385b-dec8-4f05-882f-60a474b3eed5` |
| Check request | `97bb2604-bfe7-497a-88eb-fcee1e14b4cb` |
| Collector attempt | `1abd642a-79ac-44a1-af48-ab39f36abb16` |
| Source digest | `49e790f918bd72ac44b78f696c114e2fca104488798b1e37c5c7ab4e734b73a3` |

Temporary authenticated routes prepared the existing conversation and queued
its fixed fixture command through the product dispatcher. The run used zero
model turns. Sync, check export, collector completion, and Review used the
product paths.

After verification, the fixture returned to Manual Sync and the workspace was
stopped. The GitHub credential was disconnected. `cf` restored all traffic to
candidate Worker version `930994c0-f4f5-4a81-9e0e-00c2b3a4a416`. A readback
verified that the temporary routes and collector authority were gone and that
Review retained the passing receipt for the exact commit and tree.
