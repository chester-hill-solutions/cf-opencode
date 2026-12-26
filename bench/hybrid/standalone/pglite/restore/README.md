# Offline journal restore rehearsal

Dispatch stays disabled, including on an exact match. From the [probe directory](../)
on Linux x64 with Bun 1.4.5 and `/usr/bin/flock`, run

```sh
bun --no-env-file --no-install restore/restore.ts
bun test ./restore/restore.test.ts
```

The command accepts no paths. It prints one JSON report to stdout and operator
guidance to stderr. A successful exit means the comparison completed. On failure
keep the target offline and obtain a verified backup and independent receipts
from the same run. Never resubmit a request to resolve uncertainty.

Two sequential child processes use the [fenced controller](../journal/controller.ts)
and its directory-sync barrier. The parent observes real acknowledgements.
It copies the closed SQLite image after the first writer exits, retains an
independent synthetic outcome for op-2, then observes the later acknowledgement
and waits for the second writer to exit. It removes the source before recovery.
A detached SHA-256 pin in parent memory binds the image manifest and evidence.
This tests accidental damage or mismatches under one trusted observer. It offers
no protection if that observer is lost or compromised.

Recovery creates a private disposable directory, verifies the image and compares
the complete ordered journal and both indexes with the acknowledged prefix.
A new controller refuses the previous generation and repeats the comparison.
The journal bytes must remain identical. No retry, release, settlement, new
wake or projection rebuild occurs. Keep these cases separate.

| Original request | Finding | Next operator step |
| --- | --- | --- |
| op-1 | Still held with no known outcome | Keep the hold while checking the original receipt. |
| op-2 | Backup shows a hold, independent synthetic outcome says resolved | Verify the external resolution before any repair. |
| op-3 | Acknowledged later and absent from the backup | Locate a newer verified backup and reconcile the missing pair. |

One local run restored 2 of 3 acknowledged pairs. Backup age at the report
was 57 ms. Recovery took 26.052 ms from artifact validation through both
inspections and the final digest check, excluding setup and cleanup.
These same-host measurements establish neither a recovery target nor
survival of disk loss. The operator steps are outside this rehearsal.

## Isolated encrypted restore

Keep the current spending authority. Use the fast receiver tests from the
[probe directory](../) with Linux x64, Bun 1.4.5 and `/usr/bin/flock`.
They run offline without Docker or installed packages.

```sh
bun test --no-install ./restore/sealed.test.ts
```

For the opt-in [container rehearsal](sealed.ts), also provide GNU tar,
local Docker access at `/var/run/docker.sock` and an already cached
`oven/bun@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643`.
The guard reads PGlite 0.6.3 package metadata from the harness's frozen
install (`bun install --frozen-lockfile --ignore-scripts`). The rehearsal
itself never installs packages or pulls the image. It accepts no arguments.

```sh
bun --no-env-file --no-install restore/sealed.ts
```

Exit zero requires all eight expected outcomes, including six refusals.
Read the JSON on stdout and the next steps on stderr. A setup failure
calls for checking the prerequisites. An unexpected recovery result
requires keeping the target offline and verifying the original evidence.

| Trial | Expected result and operator action |
| --- | --- |
| Complete | 2 of 2 pairs present. Keep both holds pending independent outcomes. |
| Stale | 2 of 3 present. Reconcile the three distinct cases in the table above. |
| Missing or wrong key | Request the matching key through a separate recovery channel. |
| Altered ciphertext, truncated archive or modified frame header | Obtain the original backup and trusted reference. |
| Receipts from another run | Obtain the original observer evidence for this backup. |

A trusted local runner removes the synthetic source, encrypts the closed
image with a fresh AES-256-GCM key per trial and stages the encrypted
archive, receipts, reference and key in separate private files in the same
temporary directory. The runner delivers each file separately. The reference
binds the version, run, exact encrypted length, SHA-256 of all encrypted
archive bytes and the observer's receipt pin. This demonstrates no
independent key custody. The same runner controls all four deliveries.

Each target is a fresh nonroot container with no network, bind mounts,
Docker socket or source directory. The root is read-only, with 112 MiB
and 128 MiB tmpfs limits on `/tmp` and `/case`. Recovery uses the same
[read-only comparison](restore.ts) after decryption. Dispatch stays
disabled in every case. No request is replayed.

One independent local run on 2026-12-14 verified all eight outcomes.
Only the two verified restores report timings.

| Trial | backupAgeMs | recoveryMs |
| --- | ---: | ---: |
| Complete | 4159 | 8.288 |
| Stale | 2755 | 9.984 |

Backup age measures elapsed wall time from the source image timestamp to
the comparison report, including container startup and key delivery.
Recovery time starts at plaintext artifact verification and ends after both
controller inspections and the final digest check. It excludes setup,
delivery, decryption and cleanup. The source and target share a physical
host. This exercise establishes no recovery objective, physical loss
tolerance, production service recovery or authority migration.
