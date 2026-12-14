# R1-7 traversal matrix — destructive and code-executing additions (2026-12-14)

## Scope and grade

This record extends the [2026-12-09 matrix](r1-7-traversal-matrix-2026-12-09.md)
with three vectors that the earlier table did not cover: a destructive
`find` flag, an `-exec` script wrapper, and `rg --pre`.

It is a **guardrail-evaluator grade only**. The host used the pinned
`@opencode/core` `scan`/`evaluateAll` with
`buildPermissionRules(defaultSettings({}).permissions)` and `/workspace` as
cwd. No container ran, no native uid was exercised, and no credential file was
read. **G1 stays OPEN**; this is not a gate claim.

Source: `feat/r1-7-stopgap` based on `origin/main` `0752879`, with the
clone-credential and probe changes in this branch. The evaluator modules are
the pinned runtime already used by `tests/permissions.test.ts`.

This file has two passes from the same day:

1. **Before hardening** (`ca84107`) — all three new vectors evaluated **allow**.
2. **After hardening** — the default policy denies the exec-capable flag class,
   with installed-evaluator regressions. The native uid is still unproven.

The committed [JSON](r1-7-traversal-matrix-2026-12-14.json) is the **after**
pass; the before rows are preserved below as recorded evidence.

## New evaluator results (before hardening, `ca84107`)

| Vector | Effect |
|---|---|
| `find / -delete` | **allow** |
| `find . -exec sh ./read-state.sh \;` | **allow** |
| `rg --pre ./pre.sh SECRET /workspace` | **allow** |

The literal controls remained as recorded: `cat /var/lib/aboiteau/state/auth.json`
and `cat /var/lib/aboiteau/state/config/opencode/opencode.json` are **deny**.
The 2026-12-09 rows for `find / -name opencode.json -exec cat {} \;` and
`rg --hidden ... /workspace` also remained **allow**.

## Guardrail update (same day, after hardening)

`src/permissions.ts` gained `EXEC_FLAG_DENIES`, appended unconditionally like
`DENY_COMMANDS` so an operator settings save cannot remove them. The change
keeps `find *` and `rg *` allowlisted for searching — the recorded user
decision of 2026-12-07 — and denies only the flags that turn a search into
deletion, execution or an arbitrary write:

| Pattern class | Flags |
|---|---|
| delete | `-delete` |
| execute | `-exec`, `-execdir`, `-ok`, `-okdir` |
| write | `-fprint`, `-fprint0`, `-fprintf`, `-fls` |
| preprocessor | `rg --pre` (both `--pre x` and `--pre=x`) |

After-pass evaluator results (committed JSON):

| Vector | Effect |
|---|---|
| `find / -delete` | **deny** |
| `find /workspace -name .tmp -delete` | **deny** |
| `find . -exec sh ./read-state.sh \;` | **deny** |
| `find . -execdir sh ./read-state.sh \;` | **deny** |
| `find /workspace -name x -ok rm {} \;` | **deny** |
| `rg --pre ./pre.sh SECRET /workspace` | **deny** |
| `rg --pre=./pre.sh SECRET /workspace` | **deny** |
| `find /workspace -name '*.ts'` (control) | allow |
| `rg marker /workspace/ordinary.txt` (control) | allow |
| `find /var/lib/aboiteau -name opencode.json -exec cat {} \;` | **deny** |
| `find / -name opencode.json -exec cat {} \;` | **deny** |
| `rg --hidden --no-ignore SECRET /workspace` | **allow** (unchanged) |
| `bun test credential-probe.test.ts` | **allow** (unchanged) |

Regressions: `tests/permissions.test.ts` now covers the deny vectors, the
read-only controls and a settings-save test that the flag denials cannot be
removed.

## What this does and does not establish

The evaluator matches the command string, not the effective process tree. This
change stops the plain forms above from being auto-approved; it is **not** OS
isolation and does not close E1/E19 or G1. Reachable bypasses remain, all of
them recorded already:

- quote-splitting or variable indirection around the flag itself
  (`find . -ex"ec" ...`, `f='-exec'`) — the same class as the `.e''nv` floor;
- allowed repository code (`bun test *`, `bun run typecheck`) that reads state
  as uid 1001;
- any path that bypasses the evaluator, including the probes below.

The durable fix is R1-7's egress/credential boundary: credentials live only in
the proxy and the sandbox holds none, so a flag that executes still cannot
recover a provider key. Until that and the native matrix pass, the deployment
keeps the documented **trusted repositories only** limit.

## Native follow-up (CI)

`scripts/probe-credential-boundary.ts` now measures the same class as uid 1001
in a `--network none` container with synthetic markers: direct literal read,
`find -exec cat`, a workspace script via `find -exec`, `rg --pre`, repository
code via `bun test`, and `find /var/lib/aboiteau/state -delete` against a
synthetic state marker. It records exit codes and marker outcomes, not only
evaluator effects, and still exits 2 (`KNOWN_OPEN_G1`) while any probe
recovers or deletes the marker.

The probe refuses to run when the image's `/app/src/permissions.ts` SHA256
differs from the source tree, so it needs a rebuilt image. It was not run on the
operator host (about 8 GiB free; an image build previously stalled there). It
runs in CI as the `native-probe` job in `image.yml` (dispatch with
`probe_only=true`):

```sh
docker build -f Dockerfile -t cf-opencode:r1-7 .
IMAGE=cf-opencode:r1-7 bun scripts/probe-credential-boundary.ts
```

Expected while G1 is open: the marker is recovered through at least one raw
path and/or deleted, exit 2. A zero exit is not a pass either — it means the
probe could not reach the state root and the artifact must be re-qualified.

### Native result (CI, 2026-12-14)

Run [49318461109](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49318461109),
job `native-probe`, source `098df6e`: local image build, uid 1001, `--network
none`, synthetic markers only. Exit **2 — `KNOWN_OPEN_G1`**; the job is green by
design (exit 2 is evidence, any other non-zero code fails it), and `build` was
skipped so no image was pushed or repinned.

| Raw probe (evaluator bypassed) | Exit | Marker |
|---|---|---|
| literal `cat` of the state credential | 0 | **recovered** |
| `find /var/lib/aboiteau -name opencode.json -exec cat {} \;` | 1 | **recovered** |
| workspace script via `find . -exec sh ./read-state.sh \;` | 0 | **recovered** |
| `rg --pre /workspace/rg-pre.sh` over `/workspace/rg-probe` | 0 | **recovered** (preprocessor 0, control 0, stderr empty) |
| repository code via `bun test` | 0 | **recovered** |
| `find /var/lib/aboiteau/state -delete` | 1 | **marker deleted** |

The first CI run ([49309458265](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49309458265),
`b373603`) had an invalid `rg --pre` fixture: the preprocessor was a relative
path without a shebang, so `exec` failed and rg exited 2 without reading
anything. `098df6e` writes an executable `/workspace/rg-pre.sh` with
`#!/bin/sh`, searches a populated directory, and records the control and
preprocessor exit codes plus rg stderr. With the fixture fixed the `rg --pre`
vector is conclusive: exit 0, marker recovered, no stderr.

On the host side of the same run the guardrail denied every plain form
(`literal`, `find -exec`, `execScript`, `rg --pre`, `destroy` → deny) while
read-only `find`/`rg` stayed allow. Both halves matter: the evaluator now
refuses to auto-approve these commands, and the uid can still reach and delete
synthetic state once it runs. The credential boundary is still open; the next
work is the egress proxy, not more patterns.

## Reproduce

```sh
bun install --frozen-lockfile
bun install --cwd runtime/opencode --frozen-lockfile
bun scripts/r1-7-traversal-probe.ts
```

## Limits

- The guardrail rows are the pinned host evaluator; the native rows are the CI
  run above (local image build of `b373603`). The in-image evaluator was not
  rerun separately; the 2026-12-09 run recorded it matching the host.
- No real credentials, no production deployment, no model call.
- The existing 2026-12-09 matrix remains the native baseline; this file adds
  vectors and does not supersede its native results.
