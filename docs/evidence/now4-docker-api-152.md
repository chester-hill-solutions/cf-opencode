# Now 4 (E24) — Docker API 1.52+ native checker run

Date: 2026-12-08 (UTC) · Worktree: `/Users/ladmin/WebProjects/cf-opencode-now4`
· Commit: `bbefb56` (origin/main) · Worker: runtime+repository maintainer, Slot 1 Now 4.

## Purpose

PR #202 changed `inspectCheckerImage` in
[`scripts/workspace-check-docker.ts`](../../scripts/workspace-check-docker.ts)
to accept `config.Cmd ?? []` so that Docker Engine API 1.52+ — which omits an
empty `Config.Cmd` from image inspect — passes profile validation. The fix was
verified on API 1.51 (where the field is present as `null`), but the 1.52+
native run was the open evidence item. This run closes it.

## Result

**Passed.** A real checker container ran through the production
`collectWorkspaceCheck` path against a Docker Engine 29.10.1 daemon at
negotiated API **1.52**, whose image inspect omitted `Config.Cmd`. The receipt
records `outcome: passed`, `exitCode: 0`, matched freshness before and after,
and `cleanupConfirmed: true`. No source change was needed; the existing
`config.Cmd ?? []` is sufficient for API 1.52 and 1.57.

## Host and daemon

The local host daemon is Docker Desktop 4.24.0 / Engine 24.0.6, API 1.43
(minimum 1.12), linux/arm64 — too old to negotiate 1.52. A private privileged
`docker:dind` sidecar supplied the newer engine, exposed only on loopback:

```sh
docker run -d --privileged --name now4-dind -e DOCKER_TLS_CERTDIR= \
  --publish 127.0.0.1:23750:2375 docker:29-dind
curl -s http://127.0.0.1:23750/version
```

Observed daemon (`GET /version`):

| Field | Value |
|---|---|
| Engine | Docker Engine - Community 29.10.1 |
| `ApiVersion` | 1.57 |
| `MinAPIVersion` | 1.40 |
| OS/Arch | linux/arm64 |
| Git commit | `54cd494` |
| Kernel | 6.4.16-linuxkit |
| Host engine (outer) | 24.0.6, API 1.43 |

The host client is 24.0.6 (maximum API 1.43), so every request pinned
`DOCKER_API_VERSION=1.52`. That variable is forwarded verbatim by
`boundedDockerRunner` (`DOCKER_HOST`, `DOCKER_API_VERSION`, …), so the 1.52
request is made by the production code path, not by a side channel.

## Direct image-inspect probe (`Config.Cmd` omission)

Checker image built inside the dind daemon from
[`runtime/check/Dockerfile`](../../runtime/check/Dockerfile):

```sh
DOCKER_HOST=tcp://127.0.0.1:23750 docker build -f runtime/check/Dockerfile \
  -t aboiteau-check:local <temp-context>
# image ID
sha256:87856d21a837f0e1a086c3b61b239d7fada40701b6c70af9fb7ada74c3e840ed
```

Raw `docker image inspect` on that ID, same daemon and image, varying only the
API version:

| API version | `Config.Cmd` key present | `Config.Cmd` value |
|---|---|---|
| 1.51 | yes | `null` |
| 1.52 | **no** | — (key absent) |
| 1.57 | **no** | — (key absent) |
| default negotiation (client 1.43) | yes | `null` |

The same probe run through the production `boundedDockerRunner` at
`DOCKER_API_VERSION=1.52` returned `exitCode: 0`, and the parsed
`Config` keys were exactly
`["ArgsEscaped","Entrypoint","Env","Labels","User","WorkingDir"]` — no
`Cmd` — with `Id = sha256:87856d21…` and `linux/arm64`.

## Native checker execution

Harness: a temporary script (outside the repo) that

1. creates a disposable Git repository and commits `check.test.ts`;
2. reads the raw commit, tree and blob objects with `git cat-file --batch`;
3. builds a binding and calls `verifyWorkspaceCheckSnapshot`;
4. calls `collectWorkspaceCheck` from
   `scripts/workspace-check-docker.ts` with the real
   `boundedDockerRunner`, the real built image ID, and `before`/`after`
   freshness computed from `git rev-parse HEAD`.

Run command:

```sh
DOCKER_HOST=tcp://127.0.0.1:23750 \
DOCKER_API_VERSION=1.52 \
CHECKER_IMAGE_ID=sha256:87856d21a837f0e1a086c3b61b239d7fada40701b6c70af9fb7ada74c3e840ed \
bun --no-env-file /tmp/now4-native-check.ts
```

Receipt facts (private evidence directory, mode 0700):

| Field | Value |
|---|---|
| Outcome | `passed` |
| Exit code | `0` |
| Cleanup confirmed | `true` |
| Freshness before / after | `matched` / `matched` |
| Platform (from image inspect at 1.52) | `linux/arm64` |
| Request ID | `0acd22e1-22f9-4736-8a5e-acaf1cb4e347` |
| Collector ID | `8a76c332-3742-422f-8dad-263b7181136b` |
| Checker container name | `aboiteau-check-8a76c332-3742-422f-8dad-263b7181136b` |
| Checker image ID | `sha256:87856d21a837f0e1a086c3b61b239d7fada40701b6c70af9fb7ada74c3e840ed` |
| Commit | `242e4661c8619c4300133f4da47171dee591f575` |
| Tree | `b7e88b8cf89a7becbfcf74648297ae075632de12` |
| Snapshot SHA-256 | `45224d69aaf0f23d6ba60884f65cd94d82c65f2214005aa3506408a44dd923da` |
| Receipt SHA-256 | `89068cd81ef1d764ab0f02a07028cab409f5dcad6fc9343a522795ba1b5b0b44` |
| stdout SHA-256 (28 bytes) | `b3e72acbeaa96d7965ccd9e73a918c679aad805e9bf2f069ceb4cc6805a00ae8` |
| stderr SHA-256 (126 bytes) | `09f63cdc882950b3808614bfa8c75f5a21769ab5f9618ef0feac2f07b8ab6dfa` |

The container ran as uid/gid 65532, with `--network none`, read-only root,
`--cap-drop ALL`, no-new-privileges, 512 MiB memory, 1 CPU, pid limit 64 and
tmpfs-only `/workspace` and `/tmp`. Its `bun test` output was
`1 pass, 0 fail` (2 assertions: uid 65532, committed file content).

A first attempt with a fixture named `check.ts` exited 1 because `bun test`
requires `.test` in the filename. That was a harness-fixture error, not a
checker or Docker defect; the Docker path succeeded in that attempt too
(platform `linux/arm64`, cleanup confirmed). The passing receipt above is the
corrected rerun.

## Focused tests

```sh
bun --no-env-file test tests/workspace-check-docker.test.ts
# bun test v1.4.4
# 7 pass, 0 fail, 71 expect() calls
# Ran 7 tests across 1 file. [1416.00ms]
```

This includes the omitted-`Cmd` case
(`"checker image accepts Docker API omission of empty Cmd and explicit empty forms"`),
which asserts `Cmd: undefined`, `null` and `[]` all pass and a non-empty
`Cmd` is rejected.

## Cleanup performed

- Removed dind container `now4-dind` (`docker rm -f`); no dedicated network was
  created, so none remained.
- Confirmed no `aboiteau-check-*` container remained on the dind daemon after
  the run.
- Removed temporary build context, probe scripts, inspect JSON files, the
  disposable Git repository and the private evidence directory under the
  user temp directory.
- The host daemon, images, repository files and roadmap were not modified; no
  hosted or production resource was touched, no credential was loaded, and
  no source change was made.

## Reproduction on any 1.52-capable host

With a daemon that advertises `ApiVersion >= 1.52`:

```sh
docker build -f runtime/check/Dockerfile -t aboiteau-check:local .
ID=$(docker image inspect --format '{{.Id}}' aboiteau-check:local)
DOCKER_API_VERSION=1.52 bun --no-env-file scripts/smoke-workspace-checks.ts  # AGENT_IMAGE + CHECK_IMAGE set
```

If a full agent image is unavailable, the targeted `collectWorkspaceCheck`
harness above is the minimal faithful run: it exercises
`boundedDockerRunner`, `inspectCheckerImage`, `checkerCreateArgs`, container
start/inspect and owned cleanup against the real daemon.

## Remaining limits

- The run used Docker Desktop's LinuxKit VM hosting a privileged dind sidecar,
  not a bare-metal engine. The API surface under test (image inspect shape,
  container create/start/inspect/remove) is daemon-side and identical.
- Only arm64 was exercised. The amd64 native qualification remains the private
  Actions job recorded in the December 3 code assessment (`code-assessment-2026-12-03.md`, E24/native amd64 sections; held in the local evidence tree at time of writing).
- The full `smoke-workspace-checks.ts` round trip (agent image plus control
  service) was not repeated; the production collector functions it delegates
  to were run directly against the real daemon and image.
- Freshness was computed from the same local Git repository the snapshot came
  from; it was not exported over the authenticated control route.

## Verdict

API 1.52 and 1.57 omit an empty `Config.Cmd` on this daemon, and the existing
`config.Cmd ?? []` handling in `inspectCheckerImage` accepts that omission
through a real checker execution with exit 0, matched freshness and confirmed
cleanup. The E24 open evidence item is satisfied with no code change.
