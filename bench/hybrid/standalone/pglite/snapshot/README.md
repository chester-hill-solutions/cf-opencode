# Snapshot publication experiment

**Keep spending authority on the existing store.** This Linux fixture exercises
one serialized writer, a receipt and a wake per transaction, no external effects
and no production data. Run in the parent PGlite package with Bun 1.4.5,
`/usr/bin/flock` and at least 1 GiB spare on the local `/tmp` filesystem.

```sh
bun install --frozen-lockfile --ignore-scripts
bun test ./snapshot/snapshot.test.ts
bun ./snapshot/measure.ts
```

The parent process creates disposable directories and observes the child’s
responses. It checks complete ordered receipt and wake rows after each restart.
A second writer must fail while the first holds the directory lock. A matching
retry recovers the original result. A different intent for the same key fails.

The writer commits in memory, pauses other work and exports an uncompressed
PGlite data directory with a checkpoint. It syncs the file, checks the digest,
loads a second database and compares every pair. It then links the immutable
generation, syncs its directory, renames the synced `CURRENT` pointer into
place and syncs the directory again before acknowledging.

| Interruption | Required outcome |
| --- | --- |
| Kill inside transaction, or inject write or file sync failure | Prior generation readable, no acknowledgement |
| Kill between generation link and pointer replacement | Refuse reads, retries and reinitialization. Restore verified state and reconcile receipts. |
| Directory sync failure after pointer replacement | Report an unknown outcome. Check the original ID before retrying. |
| Kill before or after replying once publication completed | Recover the submitted pair once |
| Missing, stale or damaged state | Stop with restore guidance. Never select an older backup automatically. |

On reopen the fixture checks the generation sequence, the current digest and
the current paired rows. Older archives are retained without revalidating their
contents. Coordinated rollback of all files requires an independent receipt
oracle to detect. Process kills leave the kernel and page cache alive. The
injected failures do not establish actual disk-full or machine-loss behavior.

## Local measurements

Bun 1.4.5, PGlite 0.6.3, Linux x64 overlay filesystem, working tree based on
`eb7c34b`. Each trial submits ten synthetic requests to a fresh cluster in one
writer. Each duration runs from request handling to the acknowledgement
boundary, including publication and validation. Total is the sum of those ten
intervals. The median averages the fifth and sixth sorted times. The larger
trial adds 131,072 rows of 32-byte MD5 text before generation zero. Restart
runs in a fresh process from just after lock acquisition through
validated loading of all ten pairs, excluding process startup.

| Extra text | Median ms | Maximum ms | Total ms | Commits/s | Bytes per tar | Retained bytes | Restart ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| None | 686.30 | 1,204.99 | 7,933.47 | 1.26 | 40,732,160 | 447,996,509 | 819.75 |
| 4 MiB | 1,017.63 | 1,881.25 | 11,021.00 | 0.91 | 66,489,344 | 731,325,533 | 1,068.22 |

One small request writes a full database archive. Retained size counts logical
file lengths including generation zero and the current pointer before restart,
excluding the test marker. Neither physical disk writes nor write amplification
within the storage device were measured. These short, shared-host observations
make a full snapshot per receipt expensive even before testing real workloads.
A periodic backup experiment could evaluate this approach separately.
