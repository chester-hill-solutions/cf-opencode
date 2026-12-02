# Hybrid execution source review — 2026-12-01

This records source research and design validation for the user's hybrid-first
direction. The [master plan](../roadmap.md#hybrid-execution) owns sequencing,
acceptance and status. No dependency was installed, prototype run, model called,
VM started or service deployed during this review.

**Same-day follow-up:** the user selected bounded execution with durable
effect/job receipts and explicit recovery for the first release, leaving full
interpreter resume for later R0-24 work. The subsequent
[local storage comparison](hybrid-storage-comparison-2026-12-01.md) records
native/embedded object checks and a workerd Wasm boot probe. The
[master plan](../roadmap.md#hybrid-execution) incorporates those results and owns
the revised acceptance; snapshot integration is no longer a first-release
dependency. Persistent embedded storage remains unqualified.

## Plan validation summary

**Adjust.** Reuse an off-VM OpenCode harness/model loop, qualified CodeMode and
Stow-backed tools, then expose native execution as a durable job. The existing
PORT direction already separates supervision and execution, but its chat-only
provider-loop proposal and blanket VM retention for interpreter suspension would
undermine that split. Stow needs an independently durable lifetime and a
qualified file/publication contract; object APIs do not themselves provide POSIX.

## What the plan already covers well

The current application already has durable turn/admission/usage ownership,
bounded wake jobs, public questions and replay, remote execution control and
split encrypted recovery. PORT retains those policies and OpenCode/Stow/Vault.
Source inspection found these concrete reuse points:

| Inspected source | Supported conclusion | Boundary / missing proof |
|---|---|---|
| Installed `agents@0.34.1`, `agents/harness/opencode` | Harness owns namespaced OpenCode storage, stable operation IDs, wake jobs, submit/wait/abort, sessions and permission/event projection. | SDK/plugin are optional peers; the application root has no installed SDK. Not a wired Aboiteau hybrid. |
| Installed runtime server/core/CodeMode 2.4.2; [SDK workerd source](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/sdk/src/workerd.ts) | Workerd host uses durable storage and the OpenCode application graph with precompiled plugins/instances; server profile has persisted events and idle alarms. | Bare workerd lacks native process, PTY, npm and local VCS behavior. Tools/environment overrides must supply qualified workspace/search/native capabilities. |
| [CodeMode runtime API](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/codemode/src/codemode/codemode.ts), [tool runtime](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/codemode/src/codemode/tool-runtime.ts), [tool definitions](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/codemode/src/codemode/tool.ts) | Current library exposes program/suspend/resume, stable host-call keys and idempotent/durable tool categories; lockfile uses Psychoscript 0.3.0. | [Normal core execution](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/codemode/tool.ts) still calls `runtime.execute()`. Interpreter snapshot support is not integrated server recovery. |
| [Existing benchmark worker](../../bench/comparison/baseline/worker.ts), [task plugin](../../bench/comparison/baseline/task-plugin.ts), [frozen manifest](../../bench/comparison/baseline/package.json) | Off-VM harness plus remote Linux tools and journal already exist as a disposable diagnostic baseline. | Frozen on agents 0.33.0 and SDK/plugin 2.2.5; fixture tools use `codemode: false` and native tools eagerly require Linux. Prior receipts do not prove current CodeMode, Stow tools or lazy escalation. |
| Cloudflare agents commit `6201c11ea5a4020fd14a99f89560c64cea7cc40a`: [server](https://github.com/cloudflare/agents/blob/6201c11ea5a4020fd14a99f89560c64cea7cc40a/examples/next/harnesses/opencode/src/server.ts), [workspace plugin](https://github.com/cloudflare/agents/blob/6201c11ea5a4020fd14a99f89560c64cea7cc40a/examples/next/harnesses/opencode/src/workspace.ts) | Working source pattern for OpenCodeWorkerd + OpenCodeHarness, precompiled file tools and a confined JavaScript backend. | Example uses Computer's workspace, not Stow. Reuse the tool/harness seams without adding a second writable filesystem. Its individual tool choices do not prove CodeMode snapshot or Aboiteau accounting compatibility. |

The installed [harness](../../node_modules/agents/dist/harness/opencode/index.js),
[server profile](../../runtime/opencode/node_modules/@opencode/server/dist/workerd.js),
[environment driver](../../runtime/opencode/node_modules/@opencode/core/dist/types/environment/driver.d.ts)
and [workspace driver](../../runtime/opencode/node_modules/@opencode/core/dist/types/workspace/driver.d.ts)
were also inspected directly. These installed paths are evidence for the local
dependency state, not files to vendor into application source.

Stow inspection used clean local checkout `140829f0` (package 0.4.3) and public
main `a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0` (package 0.4.4). Relevant sources:

- [Native workspace](https://github.com/chester-hill-solutions/stow-s3/blob/a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0/pkg/stow/workspace.go)
  serves one real directory/bucket. Its
  [session lock](https://github.com/chester-hill-solutions/stow-s3/blob/a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0/internal/storage/workspace/session.go)
  is local liveness, not cross-host fencing.
- [Wasm host bridge](https://github.com/chester-hill-solutions/stow-s3/blob/a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0/packages/stow-s3/src/wasm-bridge.ts),
  [content host](https://github.com/chester-hill-solutions/stow-s3/blob/a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0/packages/stow-s3/src/content-object-host.ts)
  and [content adapter](https://github.com/chester-hill-solutions/stow-s3/blob/a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0/packages/stow-s3/src/content-types.ts)
  provide asynchronous object calls, chunk staging, protections and
  generation-checked publication. No qualified workerd/DO persistence adapter
  or Aboiteau integration was found; browser/Node worker support is distinct.
- [Project storage](https://github.com/chester-hill-solutions/stow-s3/blob/a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0/packages/stow-s3/src/project-storage.ts)
  and [project sync](https://github.com/chester-hill-solutions/stow-s3/blob/a86ff6c1e69ea84b3182e00eae47e0cc3f6cf1e0/packages/stow-s3/src/project-sync.ts)
  have versioned manifests, conditional publication and lost-ack reconciliation.
  Full executable-mode, symlink, directory and Git/session recovery equivalence
  still requires a declared contract and tests.

## Gaps, conflicts, or redundancies to fix

1. **A separate chat loop duplicates OpenCode.** PORT-7a now adapts the supported
   harness/provider and durable usage path instead. Aboiteau retains admission,
   grants, accounting and external effect authority; OpenCode retains its loop.
2. **A suspended interpreter is not a reason to hold every VM.** Persist the
   matching snapshot/job identity and retain an executor only for actual native
   work or state that has not been safely externalized. Current native behavior
   must remain until that new recovery path is verified.
3. **Stow currently lives with task execution in Aboiteau.** Extract authority
   first. Qualify an independent native service as a reference and a bounded
   host-backed workerd adapter as the non-VM candidate. Choose one qualified
   storage authority. Do not create a Computer tree and reconcile two heads.
4. **S3/FUSE is not full-machine filesystem compatibility.** The local FUSE
   spike is throwaway and does not establish the required rename, links, modes,
   fsync or mmap semantics. Start cross-host execution with fenced revision
   materialization/publication, not an assumed live remote POSIX mount.
5. **CodeMode has multiple implementations.** Cloudflare's Code Mode pattern
   separates executor, connectors and durable runtime. OpenCode's interpreter
   is a different stack. Reuse the current OpenCode path first; selecting a
   different executor must name one approval/replay/effect owner and qualify
   compatibility rather than nesting runtimes. [Official explanation](https://developers.cloudflare.com/agents/tools/codemode/how-it-works/).

The platform explicitly supports applications that combine confined known-method
JavaScript with Linux execution for tools that need an OS. Dynamic Workers do
not supply arbitrary child processes or native add-ons. This supports the split
as a design, not a performance claim for Aboiteau. [Sandbox selection](https://developers.cloudflare.com/sandbox/concepts/).

## Existing code/product references to reuse or extend

Extend `ConversationStore`, admission/reservation/usage services, the existing
job scheduler, `runtime-access`, checkpoint/review/publication fences and public
question/turn/event contracts. Reuse benchmark construction, synthetic provider,
tool plane and journal as a starting fixture while keeping the frozen comparison
reproducible. The production hybrid candidate needs its own explicit aligned
dependencies and receipt rather than silently repinning historical trials.

Use Stow's host/content/project contracts and native workspace service before
inventing a new object catalogue or filesystem. Keep archive storage and master
keys outside agent-facing workspace capabilities. The embedded loader, durable
adapter, startup/memory limits and service authorization are qualification work.

## API impact and validation notes

No public route changes are made by this design update. Preserve public turn,
question, cancellation and reply semantics. Internally, the integration needs
versioned capability/native-job records, stable effect IDs, job/workspace writer
generations, base/result revisions and correlation to OpenCode operation/message
and Aboiteau usage ownership. Do not put Wasm/isolate artifacts into the existing
OCI `targetImage` field; planned runtime changes retain explicit versioning.

Native creation is a persisted intent before a remote start. A lost start reply
requires lookup/reconciliation of that original attempt before any replacement.
Status and cancellation distinguish interpreter suspension, model execution,
native process stop, workspace publication and accounting settlement. An unknown
cost/result remains unknown; escalation does not erase prior usage or grant new
authority. There remains one FIFO/admission authority.

## Final adjusted plan, summarized

The [canonical hybrid handoffs](../roadmap.md#hybrid-execution) now require an
aligned off-VM harness, independent Stow, useful CodeMode and a lazy native-job
bridge, followed by shared accounting and operational shipment. The first proof
uses deterministic model/tool fixtures. Compare declared all-native and hybrid
light/mixed/native tasks only after their actual tool support is recorded.
PORT's standalone cutover and G0/G1/G1-C remain separate gates.

## Handover items for engineering, enumerated

1. Prove state-only operations use no model/VM and light file/API/CodeMode tasks
   use zero task VMs. Record process/native-start counters, not UI labels.
2. Recreate the harness and Stow service; verify one session, exact committed
   bytes/revision, retained approval and usage/effect identities.
3. Perform one native-only check at a fenced base revision, reconcile lost
   create/publication replies, publish one result and return to light work
   without another native start. Reject stale writers and conflicting heads.
4. Fault snapshot compatibility, plain/idempotent/durable calls, approval,
   controller death, VM death, descendant cancellation, storage publication and
   credential/egress boundaries. Name unsupported cases and orphan stages.
5. Freeze workload, resource and latency/cost thresholds before measurements.
   Report first useful output, cold/warm/memory, Stow calls/bytes, native active
   time, failures/interventions and accepted-task cost; no fabricated p95 from
   small samples and no paid/live run implied by this source review.
