# Custody ceremony and acceptance (#455/#478)

> Status: 2026-12-18 · procedure defined, not executed; no independent
> custodian, second operator or independent host is designated.
> Base: `974d99d` (rebased from `8d5fde5`). Every real independent-host/operator checklist row is
> **Not run**.

This document defines the operator-facing ceremony and acceptance procedure for
real independent custody under [#455](https://github.com/chester-hill-solutions/cf-opencode/issues/455)
and [#478](https://github.com/chester-hill-solutions/cf-opencode/issues/478).
It changes no runtime behavior, adds no production authority, authorizes no
deployment, spending or credentials, and claims no qualification or gate
transition. [#456](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
remains the hard authority-transfer hold; production restore under #455 is
unproven; dispatch stays disabled. The canonical plan remains
[PORT-10/PORT-11](roadmap.md#standalone-host-and-cutover-retained-port-scope);
the [register](../TODO.md) remains the live task list. The design rationale is in
[custody options](evidence/455-custody-options.md), and the repository evidence
style follows [clean-host acceptance](clean-host-acceptance.md) and the
[runbook](runbook.md).

**Chosen custody model.** Real custody uses a second operator, separate key
delivery and a verifier-owned monotonic floor head on an independent host or
offline operator device: the portable two-channel package plus paired independent
verifier host described as Options A+B in [custody options](evidence/455-custody-options.md).
The runtime/primary host operator **A** cannot satisfy the floor, key or
verification roles by itself. The independent custodian/verifier operator **B**
is a different person, with distinct credentials, administrative domain and
host, and receives archive, key and signed floor material through separate
channels. The runtime and archive never hold the floor signing key, the recovery key or
the verifier head.

**Key terms.** The **per-archive data key** is the fresh ABO1 AES-256-GCM key
that encrypts one archive. In the current fixture,
`$KEYDIR/key.json` / `--key-file` contains this raw 32-byte archive key
directly because #461 key wrapping is not implemented; in the real #461 model
the per-archive data key travels in a key envelope wrapped by a separately held
**recovery key** (a key-encryption credential held by the customer or
independent custodian, never by runtime/archive/A). During export A's exporter
may use the fresh per-archive data key transiently in memory to encrypt the
archive (or the key authority may perform encryption); A must not retain, log or
deliver that raw key, and must not hold the recovery key. Channel 2 delivers the
per-archive archive key (fixture: raw key file; production: #461 envelope and
unwrap contract) to B separately from the archive.

## What is proven, and what only a real ceremony proves

The reference implementation in
[`custody-floor.mjs`](../bench/hybrid/storage/custody-floor.mjs),
[`custody-floor-schema.mjs`](../bench/hybrid/storage/custody-floor-schema.mjs),
[`custody-floor-cli.mjs`](../bench/hybrid/storage/custody-floor-cli.mjs) and
their tests is **synthetic fixture/reference code only**. Every fixture report
carries `synthetic: true` and
`label: "synthetic-fixture-only-not-independent-custody"`. It is not wired
into production runtime and cannot qualify custody.

| Surface | Local fixture/reference evidence (synthetic only; never qualifies) | Only a real independent ceremony proves |
| --- | --- | --- |
| Floor verifier, schemas, head and refusal matrix | Strict canonical-JSON schemas, ES256 signatures, verifier-owned append-only head, external sequence/digest pin, lock and byte bounds, zero-write refusals, interrupted staging resume and reconciliation in fixture tests | That the designated people, hosts, credentials, channels, head and keys are actually independent |
| Reference CLI | `verify` reads JSON records and key material only from `--key-file`, makes no network or Cloudflare call, prints a refused JSON report with exit 1 on failure; fixture CLI test checks no key in stdout/stderr/head | A production-qualified verifier/exporter with real authoritative-store records; no production freeze, export, staging or backout CLI exists today |
| Freeze, fencing, writer stop and deletion/receipt bounds | Caller-supplied synthetic freeze receipt, stop evidence, tenant mapping, key lineage, authorization, ledger and deletion inventory validated by schema | That the authoritative store durably froze ingress/writes, stopped or retained unresolved writers, and produced real actual inventories under #456/#465 |
| Separate key delivery and offline isolation | Fixture raw per-archive archive key file in a separate temp directory (no #461 wrapping/recovery key); source scan and monkeypatched `fetch` show no Cloudflare/network surface | That the per-archive archive key, recovery key and floor signing key are unavailable to runtime/archive/A as required, travel by genuinely separate channels, and B verifies with Cloudflare credentials and network denied on a real host |
| Physical custody, backout and host loss | In-memory interruption and negative-boundary tests; no production dispatch, backout or physical loss | Real loss/theft of key or head, offline media durability, real host-loss RPO/RTO, two-person authorization and pre/post-dispatch backout |

## Roles and independence

| Role | Holds and performs | Must not hold or do |
| --- | --- | --- |
| **Operator A — runtime/primary host operator** | Runs the authoritative store and freeze/fence/stop under #456; exports the named committed cut (ciphertext, manifest, typed parts), using the fresh per-archive data key transiently in memory for export encryption or delegating encryption to the key authority; delivers the encrypted archive on channel 1; keeps dispatch disabled | Must not retain or log the per-archive data key; must not hold the recovery key, the floor signing private key, the verifier monotonic head, or B's admin credentials; must not write evidence containing key material; must not verify its own cut as custodian |
| **Operator B — independent custodian/verifier** | Separate person, distinct credentials/admin domain, independent host or offline operator device; holds the verifier-owned append-only floor head and its out-of-band anchor pin; runs offline verification with Cloudflare credentials/network denied; receives the per-archive archive key through channel 2 (fixture raw key file; production #461 wrapped envelope per recovery-key contract) or holds the recovery key as independent customer/custodian per #461; signs/records floor material with the B-held floor signing key | Must not share SSO/admin/root, device, backup path or credential store with A; must not have Cloudflare credentials, tooling, config or network access on the verifier host; must not place key material in argv, environment, archive, logs or evidence |
| **Key authority / mapping signer** | Per #460/#461: authenticates tenant mapping, key lineage and key envelope; generates or wraps the per-archive data key under the separately held recovery key; delivers the per-archive archive key (raw fixture key or #461 envelope) directly to B on channel 2 separate from the archive | Must not be the archive delivery path or share A's admin domain; must not hand the recovery key to runtime/archive/A; must not place raw keys in manifest, floor, receipts or logs |
| **Restore authorizer** | Signs restore authorization bound to tenant, cut, floor sequence/digest and archive; for customer data, preferably two-person authorization by the owning customer/operator | Must not be the only compromised operator; historical grants or credentials must never regain live authority |

Trust anchors are role-distinct: `floorSignerSPKI`, `mappingSignerSPKI`,
`keyAuthoritySPKI` and `operatorAuthorizerSPKI` must be different keys;
the reference validator refuses duplicate anchors across roles. Runtime and
archive hold only public verification keys or the contract, never the floor
signing private key or recovery key.

**What does not count as independence.**

- A second directory, container, VM, service account, process or temp root on
  the same administrative host, same hypervisor admin or same filesystem the
  A-side agent can read or write. The fixture's three temp roots and two local
  processes are software tests, not custody.
- The same person wearing two labels, using two browser profiles, shared SSO,
  shared password manager, shared root/sudo, shared disk encryption, shared
  backup destination or shared cloud account for A and B.
- B with Cloudflare credentials, `wrangler`/`cloudflared` config or
  outbound network to Cloudflare/runtime, or a head/key created or readable by A.
- A signed floor record or head accepted from the same archive path/host that
  produced the archive (trust-on-first-use from an untrusted source cannot
  detect joint rollback).
- Synthetic test outputs, local rehearsals, hosted CI green runs or reports
  labelled synthetic. None qualifies a real row.

## Gates and preconditions

All of these are preconditions for even starting the real ceremony; each is a
**hard stop** if missing:

| Gate | Requirement | Status on base `974d99d` |
| --- | --- | --- |
| #456 durable authoritative store | A store that durably commits acknowledged state and survives commit/restart/machine-loss/reset; PGlite and SQLite reset losses recorded as negative evidence are not accepted | **Hard hold.** No authoritative store has met the #456 bar |
| Frozen cut and stop evidence | Durable freeze receipt after ingress/admission and new writes are frozen; writer generation fenced; in-flight owners stopped or marked held/unknown by original operation ID; cut tuple and stop evidence digest bound to the floor | No production freeze or stop-evidence producer exists |
| #459 ledger/accounting | Durable ledger sources, high-water, holds/unknowns/receipts contract; no release on missing acknowledgement | Not integrated into a production export |
| #460 tenant mapping | Authenticated mapping of principal/account/tenant/agent/conversation/workspace/ledger scope and archive namespace/key IDs | Fixture-signed mapping only |
| #461 key lineage/envelope | Fresh per-archive data key wrapped by a separately held recovery key in the key envelope; active key lineage, rotation/revocation reference, separate channel delivery, no raw key in archive/manifest/receipts | Fixture lineage and raw local archive key file only; no wrapping/recovery key |
| #465 deletion/expiry | Actual retained deletion/tombstone inventory, expiry/retention rules and receipt/acknowledgement high-water bounds, not placeholder integers | Fixture constants only |
| Holds and dispatch | Unresolved holds/unknowns remain visible and preserved without resend/release/settle/zeroing; dispatch stays disabled | No hold-bearing standalone release; dispatch disabled |
| Cutover/activation | No production activation or cutover without a separate approved roadmap gate (PORT-11/#478) and fresh generation/authorization/receipt | Not authorized |

Blocked rows are recorded as **Not run** with the blocking gate named and can
never be counted as pass from fixture evidence alone.

## Ceremony variables and conventions

Run as the designated operator on the designated host. Use a private shell,
`umask 077`, and paths outside the repository. Keep raw archives and key
files out of `$EVIDENCE`; `$KEYDIR` is a separate private directory. Record
commands, outputs, hashes, roles, UTC times and limitations, but omit private
hostnames, local paths and account identifiers from public evidence.

```sh
umask 077
REPO=$(pwd)  # reviewed checkout root; override with the absolute reviewed path
EVIDENCE=/var/tmp/aboiteau-custody-evidence-$(date -u +%Y%m%dT%H%M%SZ)
RUN=/var/tmp/aboiteau-custody-run-$(date -u +%Y%m%dT%H%M%SZ)
KEYDIR=/var/tmp/aboiteau-custody-key-$(date -u +%Y%m%dT%H%M%SZ)
CUT=/var/tmp/aboiteau-custody-cut-$(date -u +%Y%m%dT%H%M%SZ)
VERIFIER=/var/tmp/aboiteau-custody-verifier-$(date -u +%Y%m%dT%H%M%SZ)
install -d -m 0700 "$EVIDENCE" "$RUN" "$KEYDIR" "$CUT" "$VERIFIER"
install -d -m 0700 "$VERIFIER/head"
# CLI input variables for the synthetic fixture reference run, taken from
# bench/hybrid/storage/custody-floor-fixture.mjs. A real run substitutes
# production-provided tenant/workspace/ledger/namespace values and the current
# UTC instant for NOW_EPOCH_MS; none of these inputs is secret.
TENANT_ID=11111111-1111-4111-8111-111111111111
WORKSPACE_ID=22222222-2222-4222-8222-222222222222
LEDGER_SCOPE=ledger-synthetic-alpha
ARCHIVE_NAMESPACE=custody/synthetic/tenant-alpha/workspace-alpha
NOW_EPOCH_MS=1765050000000  # fixture FIXTURE_TIMES.now; production: current UTC epoch ms
# External head pin variables: supply BOTH only for a subsequent invocation
# against an existing verifier head, using the trusted out-of-band pin
# (sequence and SHA-256 of the canonical prior head entry). First-use
# invocations in step 5a omit both flags entirely. Values here are synthetic
# placeholders; production supplies measured values from B's trusted record.
EXPECTED_HEAD_SEQUENCE=1
EXPECTED_HEAD_DIGEST=PLACEHOLDER_64_HEX_SHA256_OF_CANONICAL_PRIOR_HEAD_ENTRY
```

Only the operator who owns that host creates its private directories; B's
verifier and head directories must never be on a path writable by A or the
agent. `KEYDIR` must not be inside `EVIDENCE` or `RUN`; key material is
passed to the verifier only as a file path via `--key-file`.

**Command status.** Blocks marked `# PLACEHOLDER` cannot be run today: there
is no production freeze, export, signing, staging, activation or backout CLI
in this repository. They document required inputs, outputs and checks for the
future real tooling. The reference CLI block in step 5 is the only exact
command contract checked against `custody-floor-cli.mjs`, and it is
synthetic-fixture-only.

## Ceremony runbook

### 1. Designation, independence attestation and gate check

Before touching data, the user designates A, B, the independent host/offline
device, the separate key channel and the key authority; record a readable
attestation naming the people (roles), distinct credentials/admin domains,
hosts, channels and the evidence reference for each gate. Include an explicit
statement that no real custodian, second operator or independent host was
designated before this run, if applicable.

```sh
{
  date -u
  printf 'operator-a-role=runtime-primary\n'
  printf 'operator-b-role=independent-custodian-verifier\n'
  printf 'distinct-person-a-b=PLACEHOLDER-attest\n'
  printf 'distinct-admin-domain-a-b=PLACEHOLDER-attest\n'
  printf 'b-independent-host-or-device=PLACEHOLDER-attest\n'
  printf 'key-channel-separate=PLACEHOLDER-attest\n'
  printf 'gates-456-459-460-461-465=PLACEHOLDER-evidence-refs\n'
  printf 'dispatch-disabled=PLACEHOLDER-load-check\n'
  printf 'cutover-not-authorized=yes\n'
} | tee "$EVIDENCE/designation-attestation.txt"
sha256sum "$EVIDENCE/designation-attestation.txt" \
  | tee "$EVIDENCE/designation-attestation.sha256"
# PLACEHOLDER: both operators sign or acknowledge this exact attestation with
# distinct credentials. Expected artifacts (either form):
#   detached signatures: designation-attestation.a.sig + designation-attestation.b.sig
#     (for example openssl dgst -sha256 -sign with each operator's own key,
#      named by the operator's secure external key path);
#   or separate operator-a-ack.txt + operator-b-ack.txt, each recording role,
#     UTC date, attestation SHA-256 and acknowledgement of independence.
# A plaintext template alone is not a signed attestation.
```

B preflight: capture host identity, tool/source hashes, private head directory
mode/owner, absent Cloudflare tooling/env/config (variable **names** only, never
values), blocked/isolated outbound network, and no shared admin path from A.
Never print credentials or key contents.

```sh
{
  date -u
  uname -a
  cat /etc/os-release 2>/dev/null || true
  id
  printf 'operator-role=independent-custodian-verifier\n'
  printf 'cloudflared=absent-or-CONFLICT\n'
  printf 'wrangler=absent-or-CONFLICT\n'
  env | cut -d= -f1 | grep -Ei '^(CLOUDFLARE_|CF_API|CF_ACCOUNT|WRANGLER_|NODE_AUTH_TOKEN)' \
    | sed 's/^/CONFLICT-cloudflare-env-name=/' || true
  find /etc /root /home /opt /srv -maxdepth 4 \
    \( -name 'wrangler.toml' -o -name 'wrangler.jsonc' -o -name '.wrangler' \
       -o -name 'cloudflared*' \) -print 2>/dev/null | head -50 \
    | sed 's/^/CONFLICT-cloudflare-config=/'
  stat -c '%a %U %G %n' "$VERIFIER" "$VERIFIER/head" "$KEYDIR" "$EVIDENCE"
  sha256sum "$REPO/bench/hybrid/storage/custody-floor.mjs" \
    "$REPO/bench/hybrid/storage/custody-floor-schema.mjs" \
    "$REPO/bench/hybrid/storage/custody-floor-cli.mjs"
  ip route 2>/dev/null || true
  cat /etc/resolv.conf 2>/dev/null || true
} | tee "$EVIDENCE/verifier-preflight.txt"
```

Replace the PLACEHOLDER absent markers with measured absence (`cloudflared=absent`,
`wrangler=absent`, no Cloudflare env/config) and record the network isolation
mechanism/date or an operator attestation. Any cloudflared/wrangler/Cloudflare
credential or network path on B fails the run. Record gate artifacts
(`#456` evidence, freeze/cut digests, hold inventory, dispatch-disabled
readback) in `$EVIDENCE/gates-check.txt`.

### 2. Freeze, fence and stop evidence (Operator A; #456)

```sh
# PLACEHOLDER: no production freeze/fence command exists in this repository.
# Required durable #456 store operation under A:
#   advance writer generation, freeze ingress/admission and new writes,
#   stop owners or record unresolved work as held/unknown under original
#   operation IDs, and issue:
#     $CUT/authoritative-cut.json  (tenant/workspace/ledger scope, revision,
#       checkpoint digest, generation)
#     $CUT/freeze.json             (CustodyFreezeReceiptV1: cut digest, generation,
#       writerStoppedGeneration, stopEvidence and stopEvidenceDigest, timestamps; --freeze input)
#     $CUT/stop-evidence.json      (non-empty stopped writers, fence >= generation,
#       evidence digests, checkedAt; no future timestamps)
#   Stop on any uncommitted or non-durable freeze. Keep dispatch disabled.
sha256sum "$CUT/authoritative-cut.json" "$CUT/freeze.json" \
  "$CUT/stop-evidence.json" | tee "$EVIDENCE/freeze-digests.sha256"
```

Required ordering: `stopEvidence.checkedAt <= freezeReceipt.issuedAt <=
floor.issuedAt`; mapping and lineage must be issued no later than the floor;
restore authorization issued no earlier than the floor; no record may be issued
in the future; freeze generation, writer-stopped generation, stop-evidence
generation, cut generation and floor freeze generation must agree. Old-generation
writes or receipts must be refused (`admitCustodyWriterOperation` reference
seam); verify with the real store after #456 and record
`$EVIDENCE/old-generation-refusal.txt`.

### 3. Export, encrypt, key delivery and signed floor

```sh
# PLACEHOLDER: no production export/encrypt/sign command exists in this repository.
# Operator A exports the named committed revision/state at $CUT under the cut:
#   - typed parts: checkpoints, conversationState, identity, keyReferences,
#     ledger, settings; live writer authority, owner/queue intent and
#     uncommitted candidates excluded;
#   - fresh per-archive data key used transiently by exporter or key authority,
#     never retained or written to outputs; ABO1 AES-256-GCM framing; manifest binds
#     tenant/workspace/ledger scope, archive namespace, keyID, key lineage
#     digest, cut digest, checkpoint, expiry/retention and part counts/digests;
#   - no raw key, reusable credential or floor signing key in archive,
#     manifest or receipts.
# Outputs staged outside $EVIDENCE:
#   $CUT/envelope.json (manifest + ciphertext), $CUT/mapping.json,
#   $CUT/lineage.json, $CUT/authorization.json, $CUT/floor.json;
#   $CUT/freeze.json comes from step 2. Trust anchors are delivered separately
#   by their authorities to $VERIFIER/trust-anchors.json in step 4.
# Key authority (#461) delivers the per-archive archive key through the
# separate channel into $KEYDIR/key.json. Fixture form: raw 32-byte key as
# strictly {"keyID": "...", "key": "<base64 32 bytes>"}, mode 0600, owner B.
# Production #461 form: key envelope carrying the per-archive data key wrapped
# by the separately held recovery key, unwrapped per contract on B.
# Independent floor signer (B) signs the CustodyFloorRecordV1 binding scope,
# previous floor digest, sequence (previous+1; 1/null only on genuine first use),
# cut, checkpoint, archive/manifest digests, freeze receipt/stop evidence,
# bounds, deletion inventory, acknowledged receipt IDs, keyID/lineage,
# mapping, issuedAt/expiresAt, expiry/retention; writes $CUT/floor.json.
# Keep the floor signing private key on B/offline device, never here.
sha256sum "$CUT/envelope.json" "$CUT/mapping.json" "$CUT/lineage.json" \
  "$CUT/authorization.json" "$CUT/floor.json" | tee "$EVIDENCE/export-digests.sha256"
```

Confirm with the real exporter that the archive and every JSON record contain no
key material or floor signing key, and that the manifest parts are complete and
cover the exact cut.

### 4. Separate-channel delivery and staging on B

Deliver through three distinct channels and record a transfer receipt for each
(channel type, custodian, UTC time, digest; no secrets or private paths):

1. **Channel 1 — encrypted archive/records:** `envelope.json` (plus manifest)
   and the non-secret export records to B; destination staging path must not be
   shared with key delivery or head/key storage.
2. **Channel 2 — per-archive archive key:** key authority/independent
   custodian to B on a different medium/account/courier/device from channel 1.
   The fixture delivers the raw 32-byte per-archive archive key in
   `$KEYDIR/key.json`; production #461 delivers the key envelope carrying the
   per-archive data key wrapped by the separately held recovery key, with B
   unwrapping it per contract. The recovery key is never given to runtime/
   archive/A. Key material exists only in `$KEYDIR/key.json` (mode 0600),
   never in archive, manifest, receipt, floor, head, log, argv or environment.
3. **Channel 3 — signed floor/freeze/mapping/lineage/authorization, distinct
   trust anchors and external head pin:** trusted out-of-band delivery from the
   respective authorities into `$CUT/floor.json`, `$CUT/freeze.json`,
   `$CUT/mapping.json`, `$CUT/lineage.json`, `$CUT/authorization.json` and
   `$VERIFIER/trust-anchors.json`. Record trust-anchor hashes and the expected
   prior head sequence/digest pin obtained from B's trusted record or
   out-of-band anchor (not from an untrusted head file).

```sh
{
  date -u
  printf 'channel-1-archive=PLACEHOLDER-channel-and-receipt\n'
  printf 'channel-2-key=PLACEHOLDER-distinct-channel-and-receipt\n'
  printf 'channel-3-signed-records-and-pin=PLACEHOLDER-trusted-channel\n'
  stat -c '%a %U %G %n' "$KEYDIR/key.json" "$VERIFIER/head" "$EVIDENCE"
  sha256sum "$VERIFIER/trust-anchors.json" 2>/dev/null || true
} | tee "$EVIDENCE/channels-attestation.txt"
```

Staging checks before verification: `KEYDIR` is not inside `EVIDENCE` or
`RUN`; head directory is owned by B, mode 0700, regular directory (not a
symlink); no archive/key/head path is writable by A or the agent; B has no
Cloudflare credentials or network path.

### 5. Offline verification on B (network and Cloudflare denied)

Verify with outbound network blocked/isolated and Cloudflare credentials absent.
The reference CLI below is the exact checked contract (only `verify` is
supported; key JSON must contain only `keyID` and `key`; head directory must
exist as an owned private 0700 directory; flags are exactly as shown). It is
**synthetic-fixture-only**: it prints `synthetic: true` and the synthetic label,
and applies only to fixture inputs, never production data. The pin flags
`--expected-head-sequence` and `--expected-head-digest` are conditional on a
prior existing verifier head: they must be supplied together, and the CLI
refuses an external pin when no verifier head exists yet
(`external head pin requires an existing verifier floor head`), even with
`--trust-on-first-use`. A genuine first use therefore omits both pin flags and
uses `--trust-on-first-use` under a recorded explicit first-use decision; every
subsequent invocation against an existing head supplies both pin flags from the
trusted out-of-band prior head pin.

```sh
# 5a. Genuine first use only: no verifier head exists yet. First-use decision
# and out-of-band root attestation are recorded in first-use-attestation.txt.
# Omit BOTH pin flags; --trust-on-first-use is required for explicit first use.
# Synthetic fixture inputs only; exact flags verified against
# bench/hybrid/storage/custody-floor-cli.mjs and its test.
env -i PATH="$PATH" HOME="$RUN" TMPDIR="$RUN" \
  bun --no-env-file --no-install "$REPO/bench/hybrid/storage/custody-floor-cli.mjs" verify \
  --envelope "$CUT/envelope.json" \
  --floor "$CUT/floor.json" \
  --freeze "$CUT/freeze.json" \
  --mapping "$CUT/mapping.json" \
  --lineage "$CUT/lineage.json" \
  --authorization "$CUT/authorization.json" \
  --trust-anchors "$VERIFIER/trust-anchors.json" \
  --key-file "$KEYDIR/key.json" \
  --tenant "$TENANT_ID" \
  --workspace "$WORKSPACE_ID" \
  --ledger-scope "$LEDGER_SCOPE" \
  --namespace "$ARCHIVE_NAMESPACE" \
  --head-dir "$VERIFIER/head" \
  --now "$NOW_EPOCH_MS" \
  --trust-on-first-use \
  | tee "$EVIDENCE/verify-first-use.json"
```

```sh
# 5b. Subsequent invocation with an existing verifier head (including an
# idempotent replay of the same floor): supply BOTH pin flags from the trusted
# out-of-band prior head entry; omit --trust-on-first-use.
# Synthetic fixture inputs only.
env -i PATH="$PATH" HOME="$RUN" TMPDIR="$RUN" \
  bun --no-env-file --no-install "$REPO/bench/hybrid/storage/custody-floor-cli.mjs" verify \
  --envelope "$CUT/envelope.json" \
  --floor "$CUT/floor.json" \
  --freeze "$CUT/freeze.json" \
  --mapping "$CUT/mapping.json" \
  --lineage "$CUT/lineage.json" \
  --authorization "$CUT/authorization.json" \
  --trust-anchors "$VERIFIER/trust-anchors.json" \
  --key-file "$KEYDIR/key.json" \
  --tenant "$TENANT_ID" \
  --workspace "$WORKSPACE_ID" \
  --ledger-scope "$LEDGER_SCOPE" \
  --namespace "$ARCHIVE_NAMESPACE" \
  --head-dir "$VERIFIER/head" \
  --now "$NOW_EPOCH_MS" \
  --expected-head-sequence "$EXPECTED_HEAD_SEQUENCE" \
  --expected-head-digest "$EXPECTED_HEAD_DIGEST" \
  | tee "$EVIDENCE/verify-report.json"
```

Expected accepted result: exit 0; stdout JSON `status: "verified"` with
`floorSequence`, `floorDigest`, `bounds`, `checkpoint`, `keyID`,
`headUpdated` (true only when a new floor is appended; false for idempotent
repeat of the same floor), and `reconciliation` (acknowledged receipts, missing
acknowledged receipts, holds, unknowns); empty stderr; no key material in
stdout/stderr; no Cloudflare symbols. Expected refusal: exit 1 with JSON
`status: "refused"` and a concrete reason; no destination writes; head file
bytes and sequence unchanged; no key material in output. The reference CLI does
not write a destination or expose staging; fresh-destination staging is library
behavior in fixture tests and remains a placeholder for real tooling in step 7.

On a genuine first use with no prior head, absent head without explicit
`--trust-on-first-use` must refuse, and any external pin supplied before a head
exists must refuse with `external head pin requires an existing verifier floor
head`. Explicit TOFU is a recorded residual boundary: a fresh or truncated head
cannot distinguish a legitimate first restore from joint rollback. Real first
use therefore requires an out-of-band root attestation; never silently reset,
replace or re-TOFU B's head after first use.

### 6. Refusal and zero-write controls (negative controls)

Run the controls listed in CUST-14..CUST-24 and record each JSON report under
`$EVIDENCE/refusals/`. For every refusal, capture the verifier report and the
before/after head digest; for staging refusals, capture destination create/put
counts and emptiness. A refusal is only accepted with zero destination writes
(0 creates, 0 puts, no head publication) and unchanged verifier head.

```sh
install -d -m 0700 "$EVIDENCE/refusals"
# PLACEHOLDER: run real authorized-control inputs through the production verifier
# and capture each invocation's header/pin and report here:
#   $EVIDENCE/refusals/wrong-key.json
#   $EVIDENCE/refusals/wrong-tenant.json
#   $EVIDENCE/refusals/expired.json
#   $EVIDENCE/refusals/missing-part.json
#   $EVIDENCE/refusals/tamper.json
#   $EVIDENCE/refusals/stale-floor.json
#   $EVIDENCE/refusals/joint-rollback.json
#   $EVIDENCE/refusals/truncated-head.json
#   $EVIDENCE/refusals/tofu-root.json
#   $EVIDENCE/refusals/pin-without-head.json
#   $EVIDENCE/refusals/wrong-freeze.json
#   $EVIDENCE/refusals/old-writer.json
#   $EVIDENCE/refusals/deletion-omission.json
#   $EVIDENCE/refusals/inventory-replace.json
# Before and after each control:
sha256sum "$VERIFIER/head/floor-head.json" 2>/dev/null \
  | tee "$EVIDENCE/head-after-controls.sha256" || true
```

**Reference refusal behavior (synthetic fixture only).**

| Negative control | Exact refusal expectation (fixture) | Zero-write expectation |
| --- | --- | --- |
| Missing head / no TOFU; external pin with no existing head (even with TOFU); one-of-two external pin | `trust-on-first-use` refusal; `external head pin requires an existing verifier floor head`; `external head pin requires both` | 0 creates, 0 puts, no `floor-head.json` written; head unchanged |
| Wrong key material / key ID / inactive lineage | `archive key or ciphertext failed authentication`; `archive key ID differs`; `archive key lineage is not active`; key ID mismatch across mapping/lineage/manifest/authorization | 0 creates, 0 puts, head unchanged; key absent from stdout/stderr/head |
| Wrong tenant / workspace / ledger scope / namespace / principal | `tenant, workspace or ledger scope differs`; `archive namespace differs`; `restore authorization principal differs` | 0 creates, 0 puts, head unchanged |
| Expired floor / retention / authorization / mapping; future-issued records; late freeze/stop/mapping; early authorization | `floor record is expired`; `authorization or tenant mapping is expired`; `... is not yet valid`; timeline order refusals | 0 creates, 0 puts, head unchanged |
| Tampered signature, duplicate anchor across roles, tampered floor/mapping/lineage/authorization | signature invalid/not covered; `trust anchors must be distinct across roles` | 0 creates, 0 puts, head unchanged |
| Missing/altered part, digest/checkpoint mismatch, tampered/truncated ciphertext, unsupported version/schema/extra fields | `manifest export parts are incomplete`; `export part ... differs from the signed manifest`; `archive manifest/archive digest differs`; unsupported version; `missing or unknown fields`; `workspace snapshot verification failed` | 0 creates, 0 puts, head unchanged |
| Missing/mismatched freeze, stale writer-stopped generation, empty/old/future stop evidence | `freeze receipt ... differs`; `freeze or writer-stopped generation is stale or mismatched`; `stop evidence ...`; `stopped writer fence precedes` | 0 creates, 0 puts, head unchanged; old-generation write/receipt `admitted: false` |
| Stale floor replay / joint rollback A+A after B / chain gap / broken link / bound regression | `stale floor replay or joint rollback`; `floor sequence is not monotonic`; `floor chain does not link`; `bound regression` | 0 creates, 0 puts, head unchanged; unpinned/headless TOFU accepting A+A is the documented non-qualifying boundary |
| Truncated/replaced head under external pin; live lock; concurrent append | `does not match the external pin`; `locked by another process`; loser refuses cleanly | 0 creates, 0 puts; head bytes unchanged; one winner append only; near-byte-bound refuses without corrupting readable head |
| Deletion omission / expiry omission / ledger regression / receipt outside bound / inventory replacement or drop | `deletion inventory does not cover the signed floor`; `retention or expiry bound is omitted or differs`; `archive ledger bound regression`; `acknowledges a receipt not covered`; `drops or replaces a prior` | 0 creates, 0 puts, head unchanged |
| Non-empty destination / interrupted staging | `destination is not empty`; interruption before head leaves no workspace head | 0 head publish; create refused; resume writes only missing objects once |
| Stale verifier head at first use / TOFU root replacement | Without external pin, rewrite/truncation of local head is the documented TOFU negative boundary; with pin, refusal and zero writes | 0 creates, 0 puts, head unchanged with pin; never silently reset |

All rows above are fixture-level behavior only and do not substitute for real
independent-host evidence.

### 7. Fresh empty destination staging and readback

```sh
# PLACEHOLDER: no production staging CLI or destination adapter exists in this repository.
# Reference library semantics (fixture tests only): verifyAndRestoreCustody
# accepts only a fresh empty destination (or explicit resume of the same
# destination), verifies signatures/scope/digests/freeze/bounds/head and
# decrypts in memory BEFORE any create/put, writes content objects verified by
# key/byte/digest/ancestry, and publishes the workspace head LAST. Interruption
# before head leaves no published head; one retry with resume completes without
# duplicate keys/puts. No live writer owner/queue or grants/credentials are
# restored; activation is refused. Record the destination inventory,
# object/byte counts, exact round-trip digest, checkpoint/revision match,
# reconciliation readback and zero-head-on-interruption evidence:
#   $EVIDENCE/staging-readback.txt
#   $EVIDENCE/staging-listing.txt
#   $EVIDENCE/staging-roundtrip.sha256
#   $EVIDENCE/staging-interruption.txt
#   $EVIDENCE/holds-readback.txt
: > "$EVIDENCE/staging-readback.txt"
```

Destination must be fresh and empty, separate from source, archive, key and
verifier-head paths. If staging is interrupted, record the missing head and
retry once with resume; confirm no duplicate keys and no partially published
head. If the destination already contains data, refuse before writing.

### 8. Hold/unknown readback, activation refusal and backout drill

```sh
# PLACEHOLDER: no production hold-bearing restore, activation or backout command exists.
# Required readback and refusal evidence:
#   - $EVIDENCE/holds-readback.txt: unresolved holds stay held and unknowns
#     stay unknown with original operation IDs; no auto-release/resend/settle;
#     missing acknowledged receipts remain visible; acknowledged receipts not
#     fabricated; bounds show ledger/receipt/deletion/retention.
#   - $EVIDENCE/activation-refusal.txt: restore/migration does not enable
#     dispatch, restore grants or write an active generation; dispatch stays
#     disabled; activation requires a separate fresh generation, authorization
#     and receipt under an approved gate.
#   - $EVIDENCE/backout-plan.txt and backout-fencing.txt: fence target first,
#     reconcile externally retained receipts/holds/changes, then restore updated
#     state to source; never reopen a stale source as a second writer; record
#     backout before any first standalone dispatch and the separately authorized
#     after-dispatch drill if one is ever approved (Not run today).
#   - $EVIDENCE/joint-rollback-refusal.json and stale-source-refusal.json:
#     old A archive + held record + old signed floor refused by B's monotonic
#     head; stale/partitioned old writer refused; no Cloudflare dependency used.
: > "$EVIDENCE/activation-refusal.txt"
```

### 9. Evidence capture and redaction scan

Keep `$EVIDENCE` private 0700 and separate from raw archive, key, head and
backup working directories. Evidence contains commands, outputs, digests,
channel/designation attestations, reports, pass/fail/not-run marks, failures,
skipped checks and limitations; never key material, raw archives, binaries,
SQLite files, private keys or user content. Run the scan before finalizing and
again after any evidence write. The key value is read from the key file into a
pattern stream (never argv/environment) for the scan.

```sh
redaction_check() {
  fail=0
  if [ -e "$EVIDENCE/key.json" ] || find "$EVIDENCE" -type f \
      \( -name 'key*.json' -o -name '*.key' -o -name '*.pem' -o -name '*.sqlite*' \
         -o -name '*.db' -o -name '*.db-*' -o -name '*.tar' -o -name '*.tar.*' \
         -o -name '*.tgz' -o -name '*.gz' -o -name '*.bz2' -o -name '*.xz' \
         -o -name '*.zst' -o -name '*.zip' -o -name '*.7z' -o -name '*.backup' \
         -o -name '*.journal' -o -name '*.bin' -o -name '*.elf' -o -name '*.so' \
         -o -name '*.age' -o -name '*.abo' -o -name 'envelope*.json' \
         -o -name 'backup*' \) -print -quit | grep -q .; then
    echo "REDACTION FAIL: key or archive/binary/backup artifact in EVIDENCE"
    fail=1
  fi
  if find "$EVIDENCE" -type d \( -name 'keys' -o -name 'key*' -o -name 'archive*' \
      -o -name 'backup*' \) -print -quit | grep -q .; then
    echo "REDACTION FAIL: key/archive/backup directory in EVIDENCE"
    fail=1
  fi
  if grep -RalE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|"(key|privateKey|recoveryKey|archiveKey|signingKey)"[[:space:]]*:' \
      "$EVIDENCE" >/dev/null 2>&1; then
    echo "REDACTION FAIL: private key marker or key/token field in EVIDENCE"
    grep -RalE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|"(key|privateKey|recoveryKey|archiveKey|signingKey)"[[:space:]]*:' \
      "$EVIDENCE" || true
    fail=1
  fi
  if [ -f "$KEYDIR/key.json" ] && jq -r '.key' "$KEYDIR/key.json" 2>/dev/null \
      | grep -RalF -f - "$EVIDENCE" >/dev/null 2>&1; then
    echo "REDACTION FAIL: key material found in EVIDENCE"
    fail=1
  fi
  return "$fail"
}
redaction_check || { echo "REDACTION FAIL"; exit 1; }
echo "redaction check passed" | tee "$EVIDENCE/redaction-check.txt"
```

Also verify and record: no key material in archive/manifest/floor/freeze/
mapping/lineage/authorization/head (`$EVIDENCE/key-absence-check.txt`); key
material never passed in argv or environment (command/attestation record
`$EVIDENCE/key-handling-attestation.txt`); logs/reports contain no key material;
key staging directory retained/destroyed per approved policy after the run.
Before publishing evidence, remove private hostnames, account identifiers and
local paths.

## Acceptance checklist

Copy the checklist into the ceremony evidence. For each row check exactly one
of Pass, Fail or Not run and cite the command/artifact reference. **As recorded
on 2026-12-18 on base `974d99d`, every real independent-host/operator row is
Not run**; no custodian, second operator, independent host or real ceremony has
been designated or executed. The "Known locally/fixture only" column describes
synthetic rehearsal coverage and does not qualify any row. Blocked rows
(CUST-03, CUST-04..CUST-07, CUST-29, CUST-30 and production command rows) stay
Not run until their gates and tooling exist; none can be marked pass from
fixture evidence.

### A. Prerequisites, roles and independence

| ID | Check and expected | Known locally/fixture only (synthetic; does not qualify) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CUST-01 | Designated operator A (runtime/primary) and operator B (independent custodian/verifier) are distinct people with distinct credentials/admin domains; B has an independent host or offline operator device; no shared SSO/admin/root/device/backup/credential store; key channel and floor signer/head ownership designated; attestation signed or acknowledged by both operators (detached signatures or separate recorded acknowledgements naming its SHA-256) | Fixture uses temp directories/processes under one user; no independence | [ ] | [ ] | [x] | `designation-attestation.txt`, `designation-attestation.sha256`, `designation-attestation.a.sig`, `designation-attestation.b.sig` (or `operator-a-ack.txt`, `operator-b-ack.txt`) |
| CUST-02 | B verifier host preflight: separate admin/network domain; measured absence of cloudflared/Wrangler/Cloudflare env names/config/credentials; outbound network blocked or isolated with recorded mechanism/attestation; private B-owned 0700 head directory; tool/source hashes and operator/date recorded; no A-writable verifier/key path | Source scan/monkeypatched fetch in fixture tests only; no real host preflight | [ ] | [ ] | [x] | `verifier-preflight.txt`, `network-isolation.txt` |
| CUST-03 | #456 hard gate: durable authoritative store evidence accepted for commit/restart/machine-loss/reset; durable frozen cut, writer generation fence and stop evidence exist and match the cut; unresolved work preserved by operation ID; PGlite/reset losses not accepted | Fixture freeze receipt/stop evidence are caller-created synthetic records; #456 negative evidence recorded | [ ] | [ ] | [x] | `gates-check.txt`, `freeze-digests.sha256`, #456 evidence reference |
| CUST-04 | #459 ledger/accounting contract present in exported cut: receipt/unknown/hold high-water, no release on missing acknowledgement, no fabricated receipt; digests recorded | Synthetic ledger fields in fixture only | [ ] | [ ] | [x] | `gates-check.txt`, `ledger-contract-digest.txt` |
| CUST-05 | #460 tenant/workspace/ledger/archive-namespace/principal mapping authenticated and signed; mapping digest matches signed floor; authorization matches cut/floor/archive and owning customer/operator (two-person for customer data); historical grants/credentials excluded | Fixture-signed synthetic mapping and single fixture authorizer only | [ ] | [ ] | [x] | `gates-check.txt`, `mapping-digest.txt` |
| CUST-06 | #461 key lineage/envelope: active lineage, keyID consistent across mapping/lineage/manifest/authorization/floor, rotation/revocation lineage present, key envelope delivered separately with no raw key in archive/manifest/receipts | Synthetic fixture lineage/key; no production envelope or rotation path | [ ] | [ ] | [x] | `gates-check.txt`, `lineage-digest.txt` |
| CUST-07 | #465 deletion/expiry/retention: actual deletion/tombstone inventory, expiry/retention rules and receipt bounds from real authoritative state (not placeholders); bound to floor and archive | Fixture constants (synthetic deletion entry/expiry) only | [ ] | [ ] | [x] | `gates-check.txt`, `deletion-inventory-digest.txt` |
| CUST-08 | Unresolved holds/unknowns preserved; dispatch stays disabled; no production activation/cutover without separate PORT-11/#478 gate and fresh-generation authorization/receipt; no Cloudflare dependency added | Fixture hold/unknown data only; no production dispatch surface; clean-host/standalone gates separate | [ ] | [ ] | [x] | `gates-check.txt`, `dispatch-disabled.txt` |

### B. Channel separation and key custody

| ID | Check and expected | Known locally/fixture only (synthetic; does not qualify) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CUST-09 | Encrypted archive + manifest and non-secret export records delivered through channel 1 from A/archive to B; transfer receipt, destination digest and custodian/time recorded; archive path contains no per-archive archive key, recovery key or floor signing key; destination not shared with key/head storage | Fixture files written in local temp archive directory; not separate channels | [ ] | [ ] | [x] | `channels-attestation.txt`, `channel-1-receipt.txt`, `export-digests.sha256` |
| CUST-10 | Per-archive archive key delivered through channel 2 genuinely distinct from channel 1 (different medium/account/courier/device); fixture key file strictly `keyID` + base64 32-byte per-archive archive key, mode 0600, outside `$EVIDENCE`; production #461 key envelope wraps the per-archive data key under the separately held recovery key, never held by runtime/archive/A; key material absent from archive/manifest/receipt/floor/head/log/argv/environment | Fixture local raw archive-key/wrong-key temp files on one test host; #461 wrapping/recovery key not implemented; CLI reads only `--key-file` and source scan shows no env use | [ ] | [ ] | [x] | `channels-attestation.txt`, `channel-2-receipt.txt`, `key-handling-attestation.txt` |
| CUST-11 | Verifier-owned floor signing key and monotonic head live only on B's independent host/offline device; runtime/archive/A receive only public verification anchors or contract; trust anchors distinct across four roles; head private 0700 owned B; no shared key/head path | Fixture signing keys live in test source and head store in temp dir; duplicate-anchor refusal is covered by fixture test; `openFloorHeadStore` enforces owned private 0700 regular head directory in code, but no fixture negative test covers wrong mode/owner/symlink head directory | [ ] | [ ] | [x] | `channels-attestation.txt`, `verifier-preflight.txt`, `trust-anchor-hashes.txt` |
| CUST-12 | Signed floor/freeze/mapping/lineage/authorization, distinct trust anchors and external head sequence/digest pin delivered via trusted channel 3 out of band; hashes and channel recorded; pin not taken from an untrusted/replaced local head | Fixture records written to local archive temp dir and trusted anchors in verifier temp dir; not out-of-band | [ ] | [ ] | [x] | `channels-attestation.txt`, `trust-anchor-hashes.txt`, `head-pin.txt` |

### C. Offline verification and refusal matrix

| ID | Check and expected | Known locally/fixture only (synthetic; does not qualify) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CUST-13 | Offline verify on B with network/Cloudflare denied accepts the authorized cut: exit 0, verified report with sequence/digest/bounds/checkpoint/keyID/reconciliation; head appends once (or idempotent same floor with `headUpdated: false`); empty stderr; no key in output; no Cloudflare symbols | Fixture verifier/CLI tests verify synthetic cuts and head append; CLI labels every report `synthetic: true` | [ ] | [ ] | [x] | `verify-report.json`, `network-isolation.txt`, `head-before-after.txt` |
| CUST-14 | Absent-head/TOFU and pin conditionality: empty head without explicit `--trust-on-first-use` refuses with zero writes; pin flags on absent head refuse `external head pin requires an existing verifier floor head` even with TOFU; genuine first use omits both pin flags with `--trust-on-first-use` and recorded explicit first-use decision/out-of-band root attestation; subsequent existing-head invocation supplies both pin flags; TOFU joint-rollback/truncation residual recorded; no silent reset/re-TOFU after first use | Fixture tests cover absent-head/no-pin refusal, explicit TOFU acceptance, one-of-two pin refusal and unpinned truncated/replaced head boundary; pin-on-absent-head refusal is enforced in `custody-floor.mjs` but not exercised by a fixture test | [ ] | [ ] | [x] | `verify-first-use.json`, `verify-report.json`, `refusals/tofu-root.json`, `refusals/pin-without-head.json`, `first-use-attestation.txt` |
| CUST-15 | Signature/root/timeline negatives: tampered floor/mapping/lineage/authorization signatures, duplicate trust anchor across roles, future-issued/checked timestamps, missing chain root, freeze/stop/mapping ordering violations, late-lineage ordering and early authorization all refuse with zero writes | Fixture tests cover tampered signatures, duplicate anchor, future-issued/checked timestamps, missing-chain-root, late freeze/stop/mapping and early authorization with zero destination writes; late-lineage ordering (`key lineage issued after floor record`) is enforced in `custody-floor.mjs` but not exercised by a fixture test | [ ] | [ ] | [x] | `refusals/signature-root-timeline.json` |
| CUST-16 | Key negatives: wrong key material, wrong key ID, inactive/revoked lineage, malformed/extra-fields key file, key ID mismatch across mapping/lineage/manifest/authorization refuse with zero writes; no key in report/head | Fixture tests cover wrong key/keyID/revoked lineage/key mismatch; key stays out of head/report | [ ] | [ ] | [x] | `refusals/wrong-key.json` |
| CUST-17 | Scope negatives: wrong tenant, workspace, ledger scope, archive namespace or restore principal refuses with zero writes | Fixture tests cover wrong tenant/workspace/scope/namespace/principal | [ ] | [ ] | [x] | `refusals/wrong-tenant.json` |
| CUST-18 | Expiry negatives: expired floor/retention bound, expired authorization or tenant mapping, and not-yet-valid timestamps refuse with zero writes | Fixture tests cover expiry and future timestamps | [ ] | [ ] | [x] | `refusals/expired.json` |
| CUST-19 | Content/integrity negatives: missing export part, altered part, manifest/archive digest mismatch, tampered/truncated ciphertext, unsupported schema/version, unknown extra fields, checkpoint/snapshot mismatch refuse with zero writes | Fixture tests cover missing/corrupt part, digest/tamper/truncation, schema/version, checkpoint/snapshot | [ ] | [ ] | [x] | `refusals/missing-part.json`, `refusals/tamper.json` |
| CUST-20 | Freeze/fence negatives: missing/mismatched freeze receipt/cut, stop-evidence digest mismatch, stale writer-stopped generation, empty/old-fence/future stop evidence, old-generation write and receipt refused; zero writes and head unchanged | Fixture tests cover freeze/stop/generation refusals and `admitCustodyWriterOperation` old-generation refusal | [ ] | [ ] | [x] | `refusals/wrong-freeze.json`, `old-generation-refusal.txt` |
| CUST-21 | Freshness/rollback negatives: stale floor replay/joint rollback A+A after B, floor sequence gap, broken chain link, ledger/retention/deletion/receipt bound regression refuse with zero writes and head unchanged; unpinned/headless TOFU accepting A+A recorded as non-qualifying boundary | Fixture tests cover stale replay, chain gap/link, bound regression, inventory replacement; monotonic head refuses A replay | [ ] | [ ] | [x] | `refusals/stale-floor.json`, `refusals/joint-rollback.json` |
| CUST-22 | Head integrity/lock/concurrency: wrong external pin, truncated or replaced head under pin, single pin parameter, live head lock all refuse with zero writes and unchanged head; concurrent appends serialize one winner without lost head; near-byte-bound append refuses without corrupting readable head; stale dead-pid lock recovery documented as fixture-only, real recovery manual/fail-closed | Fixture tests cover pin mismatch/truncation/replacement, lock refusal, concurrent append, byte bound, stale-lock serialization | [ ] | [ ] | [x] | `refusals/truncated-head.json`, `refusals/head-lock.json`, `head-concurrency.txt` |
| CUST-23 | Deletion/bounds negatives: deletion omission (resurrection), expiry omission, ledger regression, receipt not covered by floor, same-bound deletion/receipt inventory replacement or drop refuse with zero writes and head unchanged; superset inventory accepted; missing acknowledged receipts stay visible without fabrication | Fixture tests cover deletion/expiry/ledger/receipt omissions, inventory drop/replace refusal, superset acceptance and missing receipt visibility | [ ] | [ ] | [x] | `refusals/deletion-omission.json`, `refusals/inventory-replace.json` |
| CUST-24 | Consolidated zero-write invariant: every refusal in CUST-14..CUST-23 reports refused/non-zero exit with reason, 0 destination creates, 0 puts, destination empty/unchanged, head bytes byte-identical; no key material in any report/head | Fixture harness asserts 0 creates/puts/head changes across refusal matrix; requires real destination/head instrumentation on host | [ ] | [ ] | [x] | `refusals/zero-write-summary.txt`, `head-before-after.txt` |

### D. Staging and readback

| ID | Check and expected | Known locally/fixture only (synthetic; does not qualify) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CUST-25 | Fresh empty destination: non-empty destination refuses before create; staged content writes only after verification/decrypt; every key/byte/digest/ancestry verified; workspace head published last; no restored writer owner/queue, grants/credentials or activation | Fixture in-memory destination tests; no production staging CLI/adapter exists | [ ] | [ ] | [x] | `staging-readback.txt`, `staging-listing.txt` |
| CUST-26 | Interrupted staging/resume: interruption before head leaves no workspace head; one resume completes without duplicate keys or duplicate puts; repeated resume is idempotent; exact round-trip holds; no partial head published | Fixture test interrupts second put and resumes once; synthetic memory destination only | [ ] | [ ] | [x] | `staging-interruption.txt`, `staging-resume.txt` |
| CUST-27 | Exact round-trip/checkpoint: restored revision/checkpoint matches signed floor/cut; re-export equals snapshot; all counts/digests/ancestry recorded; readback from destination independent of source | Fixture exact round-trip assertions only; no real host staging | [ ] | [ ] | [x] | `staging-roundtrip.sha256`, `staging-readback.txt` |
| CUST-28 | Destination isolation and readback: destination fresh/empty and separate from source/archive/key/head; no source rewrite; inventory/count/digest readback recorded; no raw archive or key copied into evidence | Fixture memory destination; no real storage isolation proof | [ ] | [ ] | [x] | `staging-listing.txt`, `redaction-check.txt` |

### E. Holds, deletion and bounds

| ID | Check and expected | Known locally/fixture only (synthetic; does not qualify) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CUST-29 | Hold/unknown reconciliation readback: unresolved holds remain `held` and unknowns remain `unknown` with original operation IDs; no auto-release/resend/settle/zeroing; missing acknowledged receipts remain visible and acknowledged receipts are not fabricated; bounds report ledger/receipt/deletion/retention — **blocked until a hold-bearing standalone release exists** | Fixture reconciliation returns synthetic hold/unknown and missing receipt; no production accounting/hold surface | [ ] | [ ] | [x] | `holds-readback.txt` (blocked note if no hold-bearing release) |
| CUST-30 | Real deletion/expiry/retention (#465): signed floor covers actual authoritative deletion/tombstone inventory and expiry/retention; archive covers floor deletions without resurrection; no unauthorized drop path; measured deletion across indexes/exports recorded — **blocked on #465** | Fixture synthetic deletion/expiry constants only | [ ] | [ ] | [x] | `gates-check.txt`, `deletion-inventory-digest.txt`, `deletion-readback.txt` |

### F. Activation refusal, backout and rollback

| ID | Check and expected | Known locally/fixture only (synthetic; does not qualify) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CUST-31 | Activation refusal: restore/migration does not enable dispatch, restore grants/credentials/writer authority or write an active generation; dispatch stays disabled; any activation during restore is refused; activation requires separate fresh generation, authorization and receipt under approved gate | Fixture asserts writer owner null/queue empty and no restored grant state; no real dispatch surface | [ ] | [ ] | [x] | `activation-refusal.txt` |
| CUST-32 | Backout/reverse gate: fence target first, reconcile externally retained receipts/holds/changes, then restore updated state to source; never reopen a stale source as second writer; old-generation writes/receipts refused; backout before first standalone dispatch recorded; after-dispatch drill only if separately authorized (Not run today) | No production backout; fixture only proves old-generation refusal seam | [ ] | [ ] | [x] | `backout-plan.txt`, `backout-fencing.txt` |
| CUST-33 | Joint rollback/old writer and loss resilience: after B head accepts newer floor, replaying old A archive + held record + old signed floor is refused; stale/partitioned old writer is refused; no Cloudflare tell used; physical host-loss/partition drill recorded or explicitly Not run | Fixture monotonic head refuses A replay; physical loss/partition/backout not tested | [ ] | [ ] | [x] | `refusals/joint-rollback.json`, `stale-source-refusal.txt`, `physical-loss-note.txt` |

### G. Evidence, redaction and closeout

| ID | Check and expected | Known locally/fixture only (synthetic; does not qualify) | Pass | Fail | Not run | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| CUST-34 | Evidence completeness: private 0700 evidence contains UTC timestamps, roles/operators (no private hostnames/account identifiers/local paths in public evidence), commands/outputs/hashes, channel/designation attestations, head before/after, pass/fail/not-run marks, failures/skips and blocked-row limitations | This procedure only; no real evidence yet | [ ] | [ ] | [x] | `evidence-index.txt`, `designation-attestation.txt` |
| CUST-35 | Redaction and key hygiene: `grep -a` scan finds no key material, private-key markers or key/token fields in evidence/logs/reports; key absent from archive/manifest/receipt/floor/head/log/argv/environment; key file outside evidence; binary/archive/key/backup files and dirs rejected from evidence; pre/post scan passes | Fixture CLI tests assert key absent from stdout/stderr/head and source has no network/env; no real host scan executed | [ ] | [ ] | [x] | `redaction-check.txt`, `key-absence-check.txt`, `key-handling-attestation.txt` |
| CUST-36 | Key/head loss/theft and retention handling: documented response for lost/stolen recovery key, per-archive archive key/wrapped envelope, floor signing key, verifier head/offline media; fail closed with no silent head reset/re-TOFU; key rotation/revocation via #461; head backup/offline copy held only by B; near-byte-bound/live-lock manual intervention; key staging retention/destruction recorded; no real loss drill executed | Fixture has no loss/rotation/compaction path; documented limit only | [ ] | [ ] | [x] | `loss-response-plan.txt`, `key-retention-note.txt` |
| CUST-37 | Completion review and gate record: every required row observed Pass with evidence or Fail fixed and rerun; blocked/optional rows remain Not run with reason; Migration + Security and user review/sign-off recorded; register/roadmap updated only from observed real evidence and no gate transition without separate approval; #456 hard hold remains; this procedure grants no qualification/activation/deployment/spending | Document/procedure only; all real rows Not run | [ ] | [ ] | [x] | `review-signoff.txt`, register/roadmap update reference |

## Threat, rollback and explicit limits

**What this model defends against.** Loss or corruption of the primary host or
archive copy; a compromised agent/workspace deleting or rewriting backups; a
compromised or mistaken single operator restoring a stale or foreign archive;
tampered, truncated or missing export parts; wrong key, tenant, scope or key
lineage; replay of an older archive with its own matching old checkpoint and
old signed floor; deletion resurrection from an older export; a stale or
network-partitioned old writer continuing after cutover; and reliance on
Cloudflare to say which copy is current.

**Cannot defend against.** Simultaneous compromise of runtime, all archive
copies, the recovery key and the independent verifier/key; loss of the only key
without retained recovery; a malicious authoritative store that never durably
committed the frozen cut; B's own host/head/offline media being stolen or lost;
correlated admin/SSO/backup compromise between A and B; or a verifier losing its
head on first use without an out-of-band pin (TOFU cannot distinguish a
legitimate first restore from joint rollback). This model has no threshold
quorum: B plus the separate key channel is separation of duties, not 2-of-3
key splitting. Threshold custody remains deferred behind #461.

**Key and head loss limits.** Losing the recovery key or the per-archive
archive key (or its only wrapped envelope copy) makes the archive unrecoverable;
there is no backdoor in the fixture or this procedure. Losing or theft of the
floor signing key requires revocation/rotation and new trust anchors under #461,
with B's head chain preserved. Losing B's head or offline
media fails closed: never silently reset or re-TOFU after first use. The current
fixture has no head compaction/rotation path, so a near-byte-bound head refuses
further append until manual archival; live lock/PID reuse or a leftover recovery
guard fails closed for manual intervention, and inventory drops have no
authorized drop-evidence path. Physical media aging/bit-rot and site loss are
not tested by fixture software checks.

**What a green real run would prove.** That designated A and B were distinct
people/credentials/domains; B's independent host verified offline without
Cloudflare credentials or network; archive and key travelled by separate
channels; the floor signing key and verifier head stayed with B/runtime never
held them; every negative control refused with zero writes; fresh-destination
staging published head last and round-tripped; holds/unknowns stayed visible;
backout refused stale writers; and evidence passed redaction. It would prove
those checklist properties for that run only.

**What it would not prove.** #456 authoritative-store durability (the hard
gate remains and needs its own accepted evidence); real customer data
completeness or tenant-wide behavior; deletion across every index/export beyond
the captured inventory; real host-loss RPO/RTO or measured operator time; two-person
customer authorization beyond the recorded A/B separation; absence of hidden
implementation bugs; physical custody durability; or any roadmap/PORT-11
cutover approval. No production activation, dispatch enablement, deployment,
spending, credential or Cloudflare change is authorized by this document or a
green ceremony.

## Failure and stop rules

- Stop immediately on any independence shortcut (shared admin, person,
  credential, device, backup or host), Cloudflare credential/network/tooling on
  B, key material in archive/log/argv/environment/evidence, failed signature/
  head/tamper/freeze/expiry/bound check, unexpected destination write, or
  published head after interruption. Preserve the head and installation for
  operator review; do not reset, re-TOFU, delete or rerun over an unexplained
  failure.
- Record every failed, skipped, blocked or absent check; an unobserved row is
  **Not run**, never pass. Fixture/synthetic evidence never qualifies a real
  row.
- Only after the designated real ceremony records observed evidence for every
  required row may the owning team update the register and roadmap evidence,
  and only with separate approval for any gate transition or cutover; #456
  remains the hard authority-transfer hold.
