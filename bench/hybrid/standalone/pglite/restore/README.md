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
