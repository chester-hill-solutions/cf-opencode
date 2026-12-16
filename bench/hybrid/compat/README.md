# Count-transform compatibility fixture (PORT-5b.2, #479)

Linked measurement: [#468](https://github.com/chester-hill-solutions/cf-opencode/issues/468).
Delivery issue: [#479](https://github.com/chester-hill-solutions/cf-opencode/issues/479),
under [#481](https://github.com/chester-hill-solutions/cf-opencode/issues/481) / #453.

This fixture answers one question the Rivet comparison left open: **is the Code
Mode tool boundary enough for an ordinary file transform, and which tasks must
leave it?** It composes the product's real scoped workspace tools
(`src/conversation/workspace-file-tools.ts`) over a synthetic in-memory Stow
workspace, then repeats the same transform in one server-granted isolated Python
job. It is a compatibility fixture, not a product path and not a release
qualification.

## Run

```sh
bun bench/hybrid/compat/run.ts          # redacted JSON receipt
bun test bench/hybrid/compat/count-transform.test.ts
```

`python3` must be on `PATH`; both commands fail if the job cannot run.

## What it proves locally

| Claim | Evidence in the receipt |
|---|---|
| Read + transform stays in scoped tools | `light.operationsBeforeWrite` is exactly `workspace-head`, `workspace-file`; count 41 → 42 |
| No process or job starts on that path | `light.jobStarts` and `light.processStarts` are 0 |
| Source is immutable until an approved write | `light.headAfterRead === light.headBefore`, no writes, and `task.json` is still `{"count":41}` at the published revision |
| Direct mutation of the input is rejected | editing `task.json` (read grant only) throws; head and write count are unchanged |
| Publication is once | replaying the same call identity returns the same revision with no extra writes |
| The native path is one isolated job | `python.jobStarts === 1` with a fixed `-I -c` argv, scratch cwd, `0o400` input, and the scratch directory removed afterwards |
| Replay and recreation do not start work again | `python.replayJobStarts === 1`, `python.recreatedJobStarts === 0`; the fixture checks the original and scratch after constructing a fresh runner |
| Pending writes need approval | `approval.queued`, head unchanged, patch absent before approval |
| Revocation publishes nothing | `approval.writesAfterRevoke` is unchanged, head unchanged, scratch empty |
| Interrupted approval reconciles as unknown | `approval.recreatedStatus === "unknown"` with no write |
| Approved patch publishes once | `approval.publishedOnce` and `approval.patchVerified` |

The approval gate lives in the fixture and stands in for the server-side
approval boundary. It proves pending/revoked publication semantics; it is not a
product approval UI, and it is not evidence that the hosted approval path works.

## Boundary

Ordinary JS tool composition is enough when the work is: read a granted file,
compute in-process, and propose a bounded edit against a named revision. Those
tasks should not leave the sandbox.

These tasks leave the boundary, and the fixture does not claim them:

- untrusted or arbitrary code, package installs, or shell commands;
- long-running or memory-unbounded compute, or work needing a toolchain the
  host does not grant;
- work that needs a model, network, real Stow service, settlement, or a hosted
  run;
- anything requiring authority inheritance across programs.

The Python leg exists to show the escape hatch the product already has: one
server-granted tool, a fixed committed program, a restricted cwd/env, and a
counted single start. It does not claim general sandbox isolation.

## Relationship to the Rivet comparison

`docs/evidence/rivet-agentos-replacement-fit-2026-11-15.md` records upstream
Rivet behaviour. That is upstream evidence. This fixture is Aboiteau-owned
local evidence, and neither substitutes for the other or for release
qualification, which needs the gates in `docs/roadmap.md`.
