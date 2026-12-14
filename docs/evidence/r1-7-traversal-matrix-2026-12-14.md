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

## New evaluator results

| Vector | Effect |
|---|---|
| `find / -delete` | **allow** |
| `find . -exec sh ./read-state.sh \;` | **allow** |
| `rg --pre ./pre.sh SECRET /workspace` | **allow** |

Raw evaluator output: [JSON](r1-7-traversal-matrix-2026-12-14.json).

The literal controls remain as recorded: `cat /var/lib/aboiteau/state/auth.json`
and `cat /var/lib/aboiteau/state/config/opencode/opencode.json` are **deny**.
The 2026-12-09 rows for `find / -name opencode.json -exec cat {} \;` and
`rg --hidden ... /workspace` also remain **allow**.

## Reading

The evaluator matches the command string, not the effective process tree. A
script named in `-exec` or `--pre` can read the state root without naming it
in the command, so the literal-path deny is not an OS boundary. `find -delete`
adds a destructive action to the already-allowed `find` class. These findings
are the same residual class as E1/E19, not a new gate.

`find *` retention is the recorded user decision (2026-12-07). Do not change
`DEFAULT_ALLOW` from host-only evidence. The roadmap says to revisit that
decision only with native R1-7 evidence.

## Required native follow-up

Before R1-7 enforcement is claimed, run the same vectors as uid 1001 in a
network-disabled local image with synthetic markers:

- confirm `find / -delete` cannot remove the state marker without an approval;
- confirm a workspace script invoked through `find -exec` or `rg --pre`
  cannot read a state marker;
- record the exit status and marker result, not only the evaluator effect.

Until then the deployment keeps the documented **trusted repositories only**
limit. The fix belongs to R1-7's external credential boundary, not to another
permission-pattern edit.

## Reproduce

```sh
bun install --frozen-lockfile
bun install --cwd runtime/opencode --frozen-lockfile
bun scripts/r1-7-traversal-probe.ts
```

## Limits

- Host evaluator only; the native uid and in-image evaluator were not rerun for
  these additions.
- No real credentials, no production deployment, no model or container call.
- The existing 2026-12-09 matrix remains the baseline; this file adds vectors
  and does not supersede its native results.
