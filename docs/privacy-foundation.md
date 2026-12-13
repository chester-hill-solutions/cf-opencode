# What the service retains

**No hosted nonretention option is available.** These boundaries describe the code and local synthetic tests. They do not establish a provider, infrastructure or end-to-end zero data retention guarantee.

| Surface | What survives the request |
| --- | --- |
| Work, Slack, automations and saved goals | Product data needed for conversations, delivery, decisions and recovery. This can include prompts, tool output, replies, repository changes, review text, OpenCode SQLite and checkpoints. Choosing a disposable workspace still permits recovery until explicit discard. Delivery to another system creates another copy. |
| Existing [provider API](provider-channel.md) | Its private durable job records input until dispatch or terminal failure and may keep the response for replay for 24 hours. `store: false` disables retrieval. It leaves replay behavior intact. |
| Diagnostic metadata | Worker application logs allow known counters, flags, operational labels, opaque correlation IDs and scoped security audit fields. Explicit span attributes omit conversation names, raw routes and exception text. Platform-generated request logs, automatic spans, third-party SDKs and container output require separate review. |
| Private synchronous test path | The application retains access, admission and accounting metadata. No conversation, workspace, durable job, prompt hash, message, reply or tool payload is written by this handler. The requester receives the result once if authority and settlement checks succeed. |

## OpenCode diagnostics

The [control server](../control-lifecycle.ts) discards OpenCode stdout and stderr at launch, including writes by code that bypasses JavaScript logging. The [runtime](../runtime/opencode/server.ts) suppresses default Effect logs, which can otherwise contain failed request paths and event bodies. Local tools can still observe a ready line. OpenCode sessions, user-visible tool results, durable event replay and accounting keep their existing behavior.

| Supervisor event | What to check |
| --- | --- |
| `opencode.ready` | Time in milliseconds to confirm readiness. A warm request can repeat this event. |
| `opencode.failed` | `launch_failed` points to process creation. `early_exit`, `timeout` and `workspace_unavailable` distinguish child death, the readiness deadline and workspace health. |
| `opencode.exit` | Lifetime in milliseconds, reason (`exit`, `signal` or `wait_failed`) and numeric exit code when available. The runtime wrapper uses 72 for paths, 69 for dependencies, 78 for configuration and 70 for runtime failures. Other programs can return the same codes. Check the surrounding lifecycle events. |

Run `bun --no-env-file test tests/runtime-diagnostics.test.ts tests/control-readiness.test.ts tests/repository-broker-runtime.test.ts` with loopback access and synthetic inputs. The tests check startup failures, a failed HTTP request, missing vault key file, direct writes to both descriptors, signal termination and persisted tool history. [Linux smoke](../scripts/smoke-container.sh) checks the running OpenCode descriptors before and after state restore.

This guard covers the supervised child's standard streams. It cannot prevent an agent from writing to other files or destinations. Before hosted privacy qualification, inspect platform request and crash logs, native workspace and Git error responses, archive utilities, plugin output and earlier checkpoints. Repeat marker checks on the actual deployment and backups. Preserve required security and accounting records.

## Private synchronous path

[ephemeralChat](../src/provider-channel/ephemeral.ts) is an internal handler exercised directly in tests. No Worker route or production qualification issuer calls it. Existing keys cannot select it through public request fields. It accepts a model-only key, a matching alias, bounded text Chat Completions messages and explicit `store: false`. It rejects tools, background work, streaming, attachments, other endpoints, agent credentials and unknown options. It bypasses the durable provider jobs, conversation runtime, memory review, delivery and recovery paths.

The host must independently verify the infrastructure and exact provider account for the approved model, endpoint and feature set. A trusted callback supplies that decision before admission, dispatch and delivery. The decision binds tenant, agent, channel key, upstream credential fingerprint and expiry within 24 hours. The key store checks current ownership, grant validity and provider revision. A changed credential or missing decision blocks use. The final checks narrow the race with revocation. They cannot retract a request already sent or a result already delivered. The model still sees the text and service memory contains plaintext during processing.

Each attempt needs a UTC date and fresh random UUIDv4 joined with a dot. The existing daily key cap stores a scoped digest of that ID independent of the body. Duplicate attempts conflict, even with changed input. Previous dates are rejected. A failed budget check after admission consumes a request slot. A fresh ID can spend again. Clients must never generate a new ID automatically to recover a lost reply.

The service reserves budget against an opaque execution ID before sending. It records token counts and cost before releasing the reservation and returning the reply. A rejected dispatch releases its hold. A disconnect or uncertain usage can leave an outstanding hold for operator reconciliation. If the ledger commits but its acknowledgement is lost, the charge and hold may coexist. Reconcile the exact reservation before releasing it. The service does not recover or replay the text. Existing metadata retention and accounting rules still apply.

## Evidence required for release

Run `node_modules/.bin/vitest run test/provider-channel.test.ts test/privacy-diagnostics.test.ts test/privacy-stateless-canary.test.ts test/scheduled-alerts.test.ts` using test bindings and stubbed outbound inference. The local checks inspect synthetic markers in Worker logs, outbound Settings requests, durable rows, denied responses and checkpoint inventory. They exercise authority changes, concurrent retries, disconnects, lost charge acknowledgements and failed diagnostics. They also verify that the public path remains unavailable.

Before any activation, qualify a separate ingress with bounded requests and abuse protection, trusted proof issuance, deployment-specific log and tracing controls, and reviewed provider eligibility covering the exact account, caching, model and endpoint. Verify expiry and revocation. Run independent canaries through failure, abort, crash, eviction, key rotation, retry and backup restoration. Inspect every platform sink including request URLs, proxy and error telemetry, temporary disk, queues, storage versions and exports. A missing observation is a gap. Do not allow fallback to the durable API.

Display the scope, recipient, lack of retrieval, retry costs, retained metadata and limits before first use. Keep incompatible controls unavailable with a reason. An explicit opt-in to save work, send feedback, share artifacts or switch to a history-backed workflow must identify the destination and retention consequences. A new setting cannot retroactively erase previous history.

## Encrypted history and customer custody

[Archive encryption](../src/conversation/archive-keys.ts) uses deployment secrets and supports old keys for recovery. The current archive workspace identifier comes from deployment configuration. Encrypted, restorable content is still retained. The current archive design does not provide independent customer key custody.

The [offline trace tool](customer-trace-bundles.md) supports customer-held decryption for separately approved bundles. It leaves the existing archive system unchanged. Hosted [trace capture](roadmap.md#customer-held-data) still needs these gates before accepting any payloads.

1. Use metadata by default. Require a distinct authorized tenant policy for payload capture, with purpose and expiry. Redact before indexing, spooling or exporting. Keep support, training and ordinary diagnostics separate.
2. Generate a fresh data key for each bundle. Authenticate tenant, workspace, run, purpose, schema and key version with the ciphertext. Wrap keys under a distinct tenant key outside agent access. Deny plaintext fallback. A customer-controlled decrypt grant allows service access while valid. For customer-only offline decryption, seal to a customer public key without retaining a service-readable copy.
3. Export a separately verifiable manifest of versions, capture gaps, policy, signatures and ciphertext hashes. Keep any plaintext hashes and sensitive labels inside the encrypted bundle. Verify origin with an independently trusted public key. Test wrong tenant, purpose substitution, corruption, revocation, old-key restore, retention expiry, deletion and backup replay on a second system.
4. Verify that trace deletion leaves required accounting receipts intact and that expired or revoked content cannot return through an index rebuild, backup, queued export or old key. Document any recovery window and copies outside service control.
