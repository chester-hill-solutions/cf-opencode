# Storage capacity probes

**Keep budgets and approvals on the current store.** This probe exercises
a real Linux storage limit in a memory-backed filesystem. It cannot establish
how a physical disk, a WAL write or a controller losing power would behave.

## PGlite NodeFS at capacity

Run from the repository root with Bun 1.4.5 and the pinned Docker image
already present. Only the three probe scripts and the locked PGlite package
enter the container over stdin. There are no host volume mounts. Do not add
any. The container has no network and its root filesystem is read-only.

```sh
cd bench/hybrid/standalone/pglite
bun install --frozen-lockfile --ignore-scripts
tar -cf - node_modules/@electric-sql/pglite -C volume main.ts writer.ts guard.ts |
  docker run --rm --pull=never -i --network none --read-only --user 1000:1000 \
    --cap-drop ALL --security-opt no-new-privileges --pids-limit=80 --memory=1600m \
    --tmpfs /tmp:rw,size=112m,mode=1777 --tmpfs /case:rw,size=128m,mode=1777 \
    --entrypoint /bin/sh \
    oven/bun@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 \
    -ec 'cd /tmp && tar -xf - && bun --no-install main.ts'
```

Both processes verify the container restrictions and exact private tmpfs
limits before accessing test data. The parent requires an empty test mount.
The writer commits and acknowledges one receipt and wake. It then allocates
a bounded filler file until Linux returns `ENOSPC` with zero free blocks.
The second transaction inserts a receipt, extends a relation and attempts
to insert its wake. PostgreSQL must reject it with SQLSTATE `53100`.

The writer exits without a clean checkpoint. The parent removes only the
filler, then a fresh process must find exactly the first pair. An unexpected
acknowledgement, timeout, different error or mismatch fails the probe.
Docker discards the generated files on exit.

### Observed result

On 2026-12-13 the guarded command passed in the pinned container on Linux
x64, from the working tree based on `eb7c34b`. The recorded fields were

```json
{
  "status": "PASS",
  "eligible": false,
  "bun": "1.4.5",
  "arch": "x64",
  "pglite": "0.6.3",
  "filesystem": "tmpfs",
  "capacityMiB": 128,
  "events": ["ACK1", "ENOSPC", "REJECTED2_53100"],
  "observed": ["PAIR1_ONLY"]
}
```

This confirms one controlled relation-write refusal and recovery under a
bounded Linux tmpfs limit. The [qualification decision](../README.md)
remains separate.

## SQLite controller at capacity

Use a separate container for the [controller](../journal/controller.ts).
The staged source, packages, ledger and bounded filler share the private
112 MiB `/tmp` mount. The earlier NodeFS test filled the separate 128 MiB
`/case` mount. Both processes enforce the same pinned versions, unprivileged
identity, read-only root and private tmpfs checks as the NodeFS drill.
The 128 MiB `/case` mount stays unused. From the repository root after the
frozen install, stage just the following files with no host mounts.

```sh
F=bench/hybrid/standalone/pglite
tar -cf - scripts/standalone-workspace-ledger.ts \
  "$F/journal/authority.ts" "$F/journal/controller.ts" \
  -C "$F" node_modules/@electric-sql/pglite -C volume guard.ts capacity.ts |
  docker run --rm --pull=never -i --network none --read-only --user 1000:1000 \
    --cap-drop ALL --security-opt no-new-privileges --pids-limit=80 --memory=512m \
    --tmpfs /tmp:rw,size=112m,mode=1777 --tmpfs /case:rw,size=128m,mode=1777 \
    --entrypoint /bin/sh \
    oven/bun@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 \
    -ec 'cd /tmp && tar -xf - && test -x /usr/bin/flock && bun --no-env-file --no-install capacity.ts write && bun --no-env-file --no-install capacity.ts read'
```

The first hold must commit before the filler reaches Linux `ENOSPC`.
The second request must return SQLite's original `SQLITE_FULL` diagnostic,
even when SQLite has already rolled back the transaction. Removing the
filler restores capacity. The failed owner must still refuse reads and
writes while excluding competing owners until close.

A fresh process must recover exactly the original receipt and wake, with
no second hold. Only then may it retry the first synthetic request and
verify the same pair remains. No external action runs.

On 2026-12-13 the controller test passed in the pinned container from the
working tree based on `a7180a8`. The two processes reported

```text
ACK1 ENOSPC SQLITE_FULL OWNER_BLOCKED LOCK_RETAINED
PASS PAIR1_ONLY REPLAY_MATCHED eligible=false
```

This confirms recovery from a capacity error in this fixture. Host power
loss and physical disk behavior remain unverified.
