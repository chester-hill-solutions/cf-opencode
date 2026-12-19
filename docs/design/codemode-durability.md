# CodeMode durability — what it changes here

> Sequencing and gates live in the [master plan](../roadmap.md#hybrid-execution):
> PORT-5b.2 owns bounded first-release recovery; R0-24 owns later interpreter
> resume. This note records those boundaries and the historical experiment.

**Current source status, reconciled 2026-12-18 (#463 P0 upgrade).** The runtime
lockfile pins OpenCode server/core/CodeMode 2.6.4 and Psychoscript 0.20.0; the
candidate image pins Bun 1.4.5. Installed `agents@0.34.1` contains
`OpenCodeHarness`, while the application root still lacks its optional
`@opencode/sdk` peer. Qualify an explicitly aligned SDK/plugin/runtime set
before claiming an operating off-VM harness. The standalone 0.2.1 interpreter
experiment below remains historical; it does not establish current server or
0.20.0 snapshot compatibility.
[Container lockfile](../../runtime/opencode/bun.lock) ·
[Container base](../../Dockerfile) ·
[Current CodeMode source](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/codemode/src/codemode/tool-runtime.ts) ·
[Hybrid source review](../evidence/hybrid-execution-source-review-2026-12-01.md) ·
[Upgrade evidence](../evidence/463-opencode-264-upgrade-2026-12-18.md).

**Server boundary.** The 2.6.4 CodeMode library exposes program/suspend/resume,
stable host-call keys and durable tool phases. The installed core also contains
persisted CodeMode REPL session storage/restore and durable tool-start event
hooks; this is source presence, not a qualified resume path for Aboiteau.
Session restart notices, model-loop continuation and a stored REPL blob do not
by themselves establish matching-build interpreter restoration, permission
reattachment or accounting continuity. R0-24 therefore still needs a supported
server integration proof before claiming full resume, but that proof does not
block bounded first-release recovery. Reuse OpenCode's path first; Cloudflare's separately
implemented Code Mode is not an automatic substitute or another journal to nest.
[Pinned tool execution](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/core/src/codemode/tool.ts) ·
[SDK workerd host](https://github.com/anomalyco/opencode/blob/v2.6.4/packages/sdk/src/workerd.ts).

**Delivery target.** The [master plan's hybrid handoffs](../roadmap.md#hybrid-execution)
keep the model/tool loop outside the task VM, Stow independently durable and
native execution available as a scoped job. On December 2 a local public turn
committed a Stow edit, restarted the OpenCode host between bounded programs,
then ran a granted check in one dedicated VM. A separate run recovered the
original job receipt after a lost acknowledgement with zero additional VM
starts. Both verified the same frozen Git tree. The remaining release gates
and interpreter resume work are tracked in the master plan.
[Local workflow and recovery receipts](../evidence/hybrid-mixed-2026-12-02.json).

## First release — bounded programs and durable receipts

The user selected this boundary on 2026-12-01. Keep programs bounded by declared
CPU/time/output limits, record their attempt identity, and persist tool-effect
intents before dispatch and receipts after acknowledgement. Persist native-job
intent/handle and workspace base/result revisions independently of the interpreter.
Do not assume the upstream library's call key already reaches every production
tool: PORT-5b.2 must prove that propagation or supply it at the trusted boundary.

After loss, recover the same session/turn and reconcile outstanding calls to
committed, not-started, failed or unknown. Acknowledged effects stay acknowledged.
An unknown result needs lookup or explicit reconciliation before another mutation;
blind replay is not recovery. Show the last confirmed boundary and any partial
multi-file edits. Resume work only from a declared safe boundary, with ordinary
permission checks and the existing usage owner. This may require an explicit
recovery action rather than reconstructing an interrupted program's locals.

Approval waits preserve the pending call/attempt and grant scope. After a restart,
reattach to that intent and check its current status; never reissue an uncertain
effect because approval was granted. An adapter that cannot establish a safe
continuation must expose the recovery outcome instead of rerunning the program.

Test replacement between programs, interruption during a call/approval wait,
and loss after commit before acknowledgement. Add a durable native-job handle
that is discoverable after harness replacement. Confirm bounded wakes, no
duplicate effects or prompt submissions, and one workspace/usage authority.
This boundary is required for the first hybrid shipment. The snapshot decisions
below describe the later R0-24 enhancement unless they concern independently
durable job ownership, fencing or bounded recovery, which apply immediately.

## The upstream shape

Long-running CodeMode programs can be snapshotted and resumed in another process
on the same interpreter build. Every tool call carries `<runId>:<callId>`.
Three categories, by what happens to a call that is in flight when a suspend
lands:

| Category | Suspended mid-call | Resumed |
|---|---|---|
| plain | suspend refused | — |
| `Tool.idempotent` | call interrupted | re-executed under the same key. The host must deduplicate the effect. |
| `Tool.durable({ start, wait, cancel })` | job outlives the suspend after `start` returns a handle | `wait` reconnects by handle. `cancel` handles abort or program exit with work still outstanding. |

Psychoscript serializes the interpreter state as bytes. The host owns the
journal for external calls and must reattach durable jobs using their handles.
[Psychoscript suspend and resume](https://github.com/anomalyco/psychoscript#suspend-and-resume).

### Local interpreter experiment

The probe used the published Psychoscript 0.2.1 tarball on macOS arm64 with
Bun 1.4.4 and Node 26.3.1. It saved a 6,336-byte snapshot after an acknowledged
host write, a second write with its acknowledgement withheld, and a durable
job waiting on a stored handle. Each capture process exited before the resume
process opened the snapshot and a separate on-disk host ledger.

| Case | Observed |
|---|---|
| Bun → Bun, Node → Node, Bun → Node | All three resumed to completion. The acknowledged write ran once. The in-flight write ran twice with the same key and the host ledger applied it once. The durable job started once, waited twice on the same handle, and received no cancel. |
| Resume a 0.2.1 snapshot on 0.3.0 | `SnapshotError` before any synthetic host effect. |
| Suspend during a plain in-flight call | `SuspendError`. Releasing the call let the original process finish. |
| Abort during a durable wait | The program rejected with `AbortError` and the job's cancel handler ran once. |

The experiment used a deliberate suspend, a process restart and synthetic
host calls. Aboiteau's OpenCode server, native image, checkpoint restoration,
and hosted Work lifecycle remain unverified for R0-24.

## The harness already has this split — for a different unit of work

| CodeMode | cf-opencode |
|---|---|
| plain tool | dispatched turn: `idle-close` refuses while it runs (`ineligibleReason`, `src/conversation/idle-close.ts`) |
| idempotent tool | lifecycle job: bounded retry fenced by `epoch` + `claimID` (`handoff`, `src/conversation/scheduler.ts`) |
| durable tool | checkpoint in R2 plus the lease that holds the slot (`src/conversation/checkpoints.ts`, `lease.ts`) |

These components give R0-24 existing places to enforce admission, recovery and
accounting. The server must expose the suspended run and its resume hook.

## Decision 1 — a suspend is not a stop

The current native controller keeps active work alive and can close a stalled
turn while retaining its accounting hold. The hybrid must distinguish execution
needs from interpreter and accounting state:

| State | Meaning | Native executor requirement |
|---|---|---|
| Current dispatched native turn | Provider/process state still belongs to the existing container path | Retain current idle-close behavior until the new ownership/recovery path is qualified. |
| Closed (`closedTurn`) | Operator must reconcile accounting | Hold alone does not retain the executor; existing close rules apply. |
| Off-VM interpreter suspended on an independently durable handle | Snapshot and job handle survive harness replacement | No VM merely for the interpreter; reattach by handle with matching contracts and a bounded wake. |
| Suspended run with a live native job/process | Actual native work or required local state still exists | Retain the owning executor until confirmed stop/publication or an explicit unsaved-work disposition. |

Persist suspension and job/runtime ownership separately. Do not reuse
`closedTurn`, and do not release today's native container merely because the
library can serialize an interpreter. The earlier blanket proposal to retain a
container for every suspended program is superseded by verified job ownership.

## Decision 2 — snapshot compatibility and runtime ownership

A snapshot is only valid on the same interpreter build. The repo already pins the
image digest and `@opencode/server` version, and `ConversationImages.clearSnapshot()`
is the precedent for invalidating state when the runtime changes.

A snapshot record must bind the conversation, turn, session/run ID, workspace
revision, host artifact, server and interpreter builds, and host tool contract.
Include a native image/job identity when a native capability is outstanding;
an off-VM run need not invent a container image. Record the original
`runtimeGeneration` for provenance. Claim resume authority against the current
generation so a replacement process running the same build can resume and a
stale process cannot claim the run. Apply an explicit recovery outcome when a
repin makes a snapshot incompatible.

## Decision 3 — a durable wait is patient, not stalled

`pauseSettlement` closes a dispatched turn one hour past dispatch
(`STALLED_SETTLEMENT_MS`, `closedTurn.reason = "settlement_expired"`,
`src/conversation/turn-execution.ts`). That ceiling exists because a turn that
cannot settle will never settle.

A `wait` on a durable tool is different: it is *expected* to be long, and the
work is alive by definition. Without an exemption, the ceiling would kill exactly
the programs this feature exists to preserve. The timeout classification that
feeds it (`staleAction` → `"timeout"`, `src/lifecycle.ts`) has the same problem:
it judges by `runStartedAt` age alone.

A turn blocked in `wait` must persist a verified job handle and a recovery
deadline. Use those fields in the stall and timeout checks. A scheduled wake
must recheck job ownership and enter a terminal recovery state if its bound is
exhausted.

## Acceptance criteria, taken from this week's failures

Each of these looked like a bug in the settlement path and was not. A resume
implementation has the same shapes and must pass all four:

1. **A wake row that never runs.** Rehydration must reconcile work from durable
   state at a point where the runner will actually pick it up (see #110/#112).
2. **A latch that never clears.** An in-memory flag gating every retry must be
   time-bounded; one unanswered read once pinned a slot for an instance's life
   (#114).
3. **Closed work that still holds a container.** A retained reservation and a
   queued message are accounting and admission state, not runtime work (#118).
4. **Polling forever.** Every "keep checking in case it appears" loop needs a
   ceiling and a terminal state (#116).

## Open integration questions

- Where snapshots live: DO storage or R2. R2 already holds checkpoints and is
  portable across instances; DO storage is per-object and simpler.
- Which jobs require a live native process versus an independently reachable
  durable handle. Prove each lifetime rather than infer it from a lease.
- How each supported host effect persists or forwards the stable call key and
  reconciles a lost acknowledgement. Public turn submission and host calls
  have separate identities.
- What a suspend means for an in-flight SSE reader
  (`ConversationTurnExecution.runStream`): today only `recycle` fences one.
- Where the server exposes the suspended program record and how it maps that
  run to Aboiteau's versioned `ConversationState` and lifecycle job claim.

## Implementation order

Follow PORT-5b.1/4a/5b.2 in the master plan. Align the current harness packages
in a disposable candidate, qualify independently durable workspace access, then
prove bounded programs and effect/job recovery with synthetic tools using the
production permission/accounting seams. This is the first-release path; it does
not wait for a snapshot API to be integrated into the server.

For later R0-24 work, exercise a supported current OpenCode server hook on a
disposable build. Prove that it exposes a suspended run and resumes it after
process replacement on a matching build, with an acknowledged external effect
and a reattached job. Only then add the suspended-state marker and fenced
snapshot record and qualify the corresponding package/image repin. Retain the
bounded recovery path for missing or incompatible snapshots.
