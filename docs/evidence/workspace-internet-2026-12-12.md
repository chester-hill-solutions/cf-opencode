# Workspace Internet policy on a hosted container

**One isolated run completed on December 12, 2026 at 19:31 UTC.** The
retained operator report records a pass for the synthetic test at
[052fce4](https://github.com/chester-hill-solutions/cf-opencode/commit/052fce435bd8ac441cc6c358e877a8c1a806ca15).
The fixture checked the evented image against the [configured digest](https://github.com/chester-hill-solutions/cf-opencode/blob/052fce435bd8ac441cc6c358e877a8c1a806ca15/wrangler.jsonc#L51)
`sha256:86d9b9d79f00fcd5537900ddf6af86020681e9b01f080662a8afe240c027cfd9`.
A disposable Worker, one Durable Object and one short-lived container used
synthetic settings. There was no model inference or user workspace.

The report records that the warm policy mismatch was detected, the filesystem
marker survived both snapshot restores, stale access was denied and On was
restored. It also records unauthenticated rejection, a confirmed stop,
separate application cleanup and zero residual resources on independent checks.
These are historical observations. No second deployment or cleanup was run
for this record.

## What the fixture required

The table reconstructs the pass conditions from the preserved test source.
No per-request transcript or independent cloud audit log accompanies the
summary. Off accepted either a network failure or an explicit denial. The
filtered phases required an explicit denial for each blocked destination.

| Phase | example.com | example.org | models.dev catalog | Public Git ref |
| --- | --- | --- | --- | --- |
| On, fresh | Reachable | Reachable | Reachable | Reachable |
| Off, restored snapshot | Blocked | Blocked | Blocked | Blocked |
| Allow example.com and models.dev, fresh | Reachable | Denied | Reachable | Denied |
| Change the filter before restarting | Denied | Denied | Denied | Denied |
| Allow example.com and github.com, restored snapshot | Reachable | Denied | Denied | Reachable |
| On, fresh again | Reachable | Reachable | Reachable | Reachable |

The client ran as UID 1001. HTTPS requests did not follow redirects. The Git
check read the public HEAD of `octocat/Hello-World` without credentials.
The snapshot check looked for a saved file. It did not test R2 recovery.

## Scope and current checks

The [November provider test](provider-egress-prototype-2026-11-14.md#native-ci-and-live-qualification)
covered a different path. The [startup code changed](https://github.com/chester-hill-solutions/cf-opencode/compare/052fce435bd8ac441cc6c358e877a8c1a806ca15...b14fc399548dd5b7db351c66a5646d1ab9c450c4)
after December's check, including broker routing and external browser handling.
This run cannot establish isolation of credentials, private repository access,
raw sockets, all HTTPS clients, other images or tenant boundaries. G1 remains
open. A future hosted test needs its own scope and cleanup verification.

At `b14fc399548dd5b7db351c66a5646d1ab9c450c4`, three local matcher tests
and ten Worker tests passed. The Worker suite simulates native starts.

```bash
bun test tests/internet-policy.test.ts
bunx vitest run test/internet-policy.test.ts test/workspace-egress.test.ts
```

## Provenance

The following SHA-256 values identify the local records reviewed under
`.wrangler/workspace-egress-qualification/`. They identify the retained
files, without authenticating the hosted run or identifying deployed bytes.

| File | SHA-256 |
| --- | --- |
| README.md, operator report | `36487393346e40ab6cede8fc4182490998d56f4b93af8d811a3d2a8e73c08636` |
| probe.ts, checks and allowed results | `f358967f25c3523325903b4420720953a599d8ff3882d77bfa00c5bf25dbac9d` |
| sequence.ts, restarts and snapshot | `eb4d6a6fb68ac50537b8eb0016c6984146afce12b112fba7b2bd68bf44fdbd74` |
| worker.ts, one-shot controller | `9a09f813329ea1bdcd5c441ba3900eeae1d05094911af2895d846e3ec4aa90bc` |
