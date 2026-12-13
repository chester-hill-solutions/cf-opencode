# Customer-held trace bundles

This local tool packages one authorized run for offline review. It does not register a Worker route, start a collector or change Work, provider replay or account settings. **A retained encrypted bundle is outside the private no-content-persistence profile.** Use [the privacy inventory](privacy-foundation.md) to determine what else the service keeps.

## Before exporting

Use a trusted checkout on an isolated machine. The exporter needs its own ES256 signing key and the customer's RSA public key. The customer keeps the RSA private key offline. Use distinct keys for each tenant and purpose. Protect the signing key from agents and repository code. Neither private key belongs in a policy, argument, recording or diagnostic.

An authorized operator and customer agree on an exact UTF-8 policy file and its lowercase SHA-256 fingerprint. Deliver the fingerprint over a separate authenticated channel. **Never take the fingerprint from the bundle or an untrusted sender.** An attacker who substitutes the verifier's trust anchor can sign their own records. Include the final newline, if any, when computing the fingerprint. Use public SPKI PEM with LF line endings and no trailing newline inside the JSON string.

| Policy field | Required value |
| --- | --- |
| `scope` | An object with opaque `tenantID`, `workspaceID`, a fresh UUIDv4 `runID` and `purpose` of `diagnostics` or `support`. Use the exact authorized identities for this run. |
| `revision` | A fresh UUIDv4. Rotate on a key or policy change. |
| `expiresAt` | Unix milliseconds, future and within seven days of capture. |
| `signerSPKI` | Independently confirmed public P-256 signing key. |
| `recipientSPKI` | Independently confirmed customer RSA public key of at least 2048 bits. |
| `payload` | Omit or use `none` for metadata only. An explicit `redacted-text` policy permits one separately approved excerpt. This grants no training permission. |

The recording file contains exactly `scope`, `events` and `dropped`. Match the policy scope, supply up to 128 [lifecycle envelopes](../src/conversation/telemetry.ts) in source order, and include the known number of dropped events. Each event needs `schemaVersion` 1, a recognized `event` and UTC `at` timestamp with millisecond precision. The projection retains only those fields and optional result, duration, attempt, bytes and count. It strips identifiers, free text and additional properties. Supply trusted records for the selected run. A signature authenticates the signer's statement and cannot prove the truth or completeness of its source.

## Export and verify

Use private, regular input files, a protected output directory and fresh output names. The following examples use an independently obtained public fingerprint in `PIN`. Keys enter only on standard input in unencrypted PKCS#8 PEM format. Keep the two roles on separate systems and out of process logging and shell tracing.

```sh
# On the trusted exporter
umask 077
bun --no-env-file scripts/inspect-trace.ts export "$PIN" policy.json recording.json < issuer.pk8 > bundle.json

# On the reviewer system, using its own approved policy and fingerprint
bun --no-env-file scripts/inspect-trace.ts verify "$PIN" policy.json bundle.json
```

For explicit text capture, review and redact the excerpt **before** passing its file as the final argument after `recording.json`. Require a new approved policy and pin for that capture. Recognizable credential forms are refused as a backstop. No automatic check can establish that the excerpt is free of personal or confidential data. The exporter and any existing recording or excerpt files contain plaintext. They remain the operator's responsibility. Input metadata and ciphertext files are bounded at 100 KiB, excerpt length at 16,384 UTF-16 code units and encoded plaintext at 64 KiB.

The receipt exposes bundle ID, version, capture time, expiry, revision, payload mode, counts and digests of scope, keys and ciphertext. These allow correlation and require access controls. The raw scope, timeline, and optional excerpt are encrypted. `verify` checks the signature, current authorization and ciphertext binding without a customer private key. Only opening the bundle also verifies the encrypted contents.

```sh
# On the customer's offline machine
bun --no-env-file scripts/inspect-trace.ts inspect "$PIN" policy.json bundle.json < customer.pk8
```

`inspect` returns the timeline and receipt. It decrypts in memory, including any approved text, and omits text from output. Substitute `reveal` only when explicit plaintext output to a protected destination is intended. All successful commands emit JSON on standard output. Errors return a generic diagnostic on standard error and a nonzero exit code. Check the exit code before storing or transferring output.

## Integrity and lifecycle

[Capture and verification](../src/trace-bundle.ts) use the locked `jose` library. [Compact JWE](https://www.rfc-editor.org/rfc/rfc7516#section-3.1) uses RSA-OAEP-256 and A256GCM with a fresh content key and nonce. Its protected header binds the scope, purpose, run, policy, key versions and capture metadata. [Compact JWS](https://www.rfc-editor.org/rfc/rfc7515#section-3.1) signs a manifest with ES256 including the ciphertext SHA-256. The outer JSON has exactly `version`, `signature` and `ciphertext`, in order and without reformatting. Client-side [restore](../src/trace-restore.ts) checks the actual decrypted scope and event count and rechecks permission before release. Preserve the exact bundle bytes in backups.

Changing or withdrawing the current policy denies the operation through the approved tools. The CLI relies on an up-to-date trusted file, fingerprint and local clock. It cannot learn about revocation while isolated with stale inputs. Someone holding a copy and the corresponding private key can decrypt outside this tool. Expiry and key rotation cannot retract exported plaintext or guarantee erasure. Distribute current policy independently. Inventory and retire prior files, excerpts, exports, backups and keys under the customer's own retention process. No service-side decryption fallback exists in this path.

## Delivery evidence and limits

Run `bun --no-env-file test tests/trace-bundle.test.ts tests/conversation-telemetry.test.ts`. Synthetic tests cover default omission, distinct keys, issuer and recipient mismatch, rotation, revocation during capture and restore, scope substitution, corruption, limits, credential and log canaries. Separate processes export, verify, restore and reveal an approved excerpt. A second implementation verifies the signing input and ciphertext digest with the native crypto API. These tests run on a single machine with generated keys.

Before any hosted capture, qualify authenticated authority and key provisioning, source attribution, approved redaction, indexed storage and deletion, log and backup controls, durable gap reporting and independent recovery on a second machine. Confirm that trace loss and deletion never affect required accounting records. See [the customer-held data gates](roadmap.md#customer-held-data).
