# Harness decisions and open questions

**First review, 2026-12-12.** A job can stop cleanly, leave a committed edit,
fail its acceptance check and still have unknown cost. Record those facts
separately. A second model can help find defects. Its opinion should never
be the only evidence that the work succeeded.

The [November comparison](r0-23-harness-edge-comparison-2026-11-15.md) covers
peer capabilities. This record tracks decisions that could change Aboiteau.
Each entry separates upstream evidence from our interpretation and proposes
a local test. Source links pin the inspected revisions. Product documentation
reflects the review date. The Aboiteau baseline is `f251ba6`. We did not run
peer products or measure performance.

## What counts as finished?

### Anthropic changed how often it evaluated work

**Experiment.** In [Anthropic’s March 2026 harness study](https://www.anthropic.com/engineering/harness-design-long-running-apps),
Sonnet 4.5 sometimes stopped early as context filled. Restarting with a handoff
helped but added cost and latency. With Opus 4.5 the author dropped resets.
With Opus 4.6 the author removed fixed sprints and moved evaluation to the
end. The benefit of extra critique depended on task difficulty.

**Documented beta.** [Managed Agents outcomes](https://platform.claude.com/docs/en/managed-agents/define-outcomes)
(`managed-agents-2026-04-01`) use a separate context to reduce the influence
of the implementation on rubric grading. A satisfied rubric, a failed
evaluation and an exhausted iteration budget can all leave the session idle.
The evaluation event identifies the outcome and iteration.

[Anthropic’s retention table](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)
warns that a feature outside a zero data retention agreement may still
execute. Hosted Managed Agents keep transcripts until deletion. Self-hosted
Managed Agents have a limited exception under Legacy ZDR.

**Aboiteau.** Keep one agent sufficient. A [saved Objective](../objectives.md#reading-the-decision)
currently has no trusted Work result attached. An [independent check](../../src/objective-acceptance.ts)
can establish that a command passed on specific bytes. Neither an idle session
nor that command proves every acceptance criterion. Defer mandatory model
critique unless it catches additional defects at an acceptable cost.

**Test.** Feed the [acceptance fixture](../../tests/objective-acceptance.test.ts)
one passing check for two criteria. Pair it in turn with idle, failed and
iteration-limit reports. Fail if any report converts the unchecked criterion
to accepted, reports an unknown cost as zero or starts another job.
For a separate privacy check, model an ineligible hosted grader that
would accept the request. A strict policy must block it before transmission.

### Cleanup and evidence have different failure rules

**Draft specification.** [OpenAI Symphony v1](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L37-L58)
allows a successful handoff to human review. Its tracker and workspace support
restart without a scheduler database. [Before launch](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L424-L434),
a failed preparation hook stops the attempt. After success, failure, timeout
or cancellation, a failed `after_run` is logged and ignored. [Retry handling](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L790-L817)
refreshes eligibility after one second on clean exit or exponential backoff
on failure.

**Documented CLI behavior.** In [Claude Code](https://code.claude.com/docs/en/hooks#stop),
an interrupt bypasses `Stop` and API errors trigger `StopFailure`.
[PostToolUse](https://code.claude.com/docs/en/hooks#posttooluse-after-an-interrupt)
also depends on how a user intervenes. The reference describes a change
in v2.1.319 and immediate cancellation with Escape.

**Aboiteau.** Keep cleanup best effort where safe. Require a durable receipt
before treating an effect as confirmed. The [file tools](../../src/conversation/workspace-file-tools.ts)
record intent before dispatch. A fresh eligibility check alone cannot say
whether a previous edit committed.

**Test.** Extend [file recovery](../../test/hybrid-file-recovery.test.ts)
by taking the receipt writer offline after Stow commits and allowing cleanup
to succeed. Evict the coordinator. Require an unknown result until inspection
proves the exact revision, one write in total and no automatic acceptance.
In the reverse case, a lost cleanup acknowledgement must not invalidate
valid evidence or release an unverified running machine. For the
[turn retry path](../../src/conversation/turn-retry.ts), simulate a user stop
followed by a retryable API error. Expect zero new attempts.

## What crosses the start or resume boundary?

### Codex shortens the instructions it loads

**Documented behavior and team practice.** [Codex](https://developers.openai.com/codex/guides/agents-md/)
builds a bounded instruction chain at startup. The default project limit is
32 KiB and nearer directories can override earlier guidance. [OpenAI’s engineering team](https://openai.com/index/harness-engineering/)
replaced a long instruction file with a short index because it crowded out
task context and was hard to keep current. That layout is a team choice.

**Aboiteau.** Keep [dispatch facts](../../runtime/opencode/startup/brief.ts)
short and show where to inspect current state. Treat repository guidance as
context. It cannot grant a tool or override workspace policy.

**Test.** Give the [startup fixture](../../tests/startup-request.test.ts)
a restored workspace, Internet Off and oversized repository instructions
claiming Internet access. Check that the first request retains the restore
warning and actual network policy, and offers no unavailable tool.

### OpenCode separates an unattended action from its follow-up prompt

**Experimental API, [OpenCode 2.4.2](../../runtime/opencode/package.json).**
[Prompt, Code Mode and shell](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/plugin/skill/opencode/api/automation.md#L13-L24)
are distinct choices. For a code action, [creation](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/automation/code.ts#L86-L132)
checks capabilities while the user is present and avoids a project-wide
allow. [Execution](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/automation/code.ts#L193-L255)
rechecks current restrictions and passes event data separately. A program
can finish without sending a prompt. [Separate identities](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/automation.ts#L517-L564)
distinguish tool calls from that prompt. [Restart recovery](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/automation.ts#L740-L750)
looks for the last recorded admission still in the inbox because a crash can
lose the wake.

**Aboiteau.** Our [scheduler](../../src/conversation/automations.ts)
already commits the queue entry, receipt, processed date and next wake
together. Keep that ownership. Consider a bounded check before an expensive
turn. Defer arbitrary saved code until the owner can review its scope and
revoke it. A [task schedule](../../src/workspace-automation.ts) alone grants no such authority.

**Test.** In the [webhook fixture](../../test/automation-webhook.test.ts),
admit two deliveries, drop the first wake, evict, then redeliver both.
Require two distinct receipts, at most one turn per delivery and no stranded
admission. A later revoked scope must prevent further privileged calls.

### Pi preserves context when changing conversation branches

**Source, [Pi 1.10.0](https://github.com/earendil-works/pi/blob/a6cc73ba2d5a09d20a311cd3aa6be8014d76095e/packages/coding-agent/package.json#L1-L4).**
[SessionManager](https://github.com/earendil-works/pi/blob/a6cc73ba2d5a09d20a311cd3aa6be8014d76095e/packages/coding-agent/src/core/session-manager.ts#L988-L999)
moves the active leaf in an append-only conversation tree. An [optional summary](https://github.com/earendil-works/pi/blob/a6cc73ba2d5a09d20a311cd3aa6be8014d76095e/packages/coding-agent/docs/compaction.md#L171-L181)
preserves context from the departing branch back to the common ancestor
within a token budget.

**Aboiteau.** Summaries can help a reader resume. Keep the [branch receipt](../../src/conversation/branch-receipt.ts)
bound to its turn, digest and repository. A transcript branch cannot establish
which files were restored or authorize a publication.

**Test.** Give two [fixture branches](../../tests/branch-review.test.ts) the same summary and different source
hashes. Switch branches after an eviction. Fail if the prior branch’s
review evidence or publication permission follows the summary.

## After release

[Google Labs’ Stitch Loop experiment](https://blog.google/innovation-and-ai/models-and-research/google-labs/stitch-loop/)
continues monitoring metrics after reaching a goal to catch regressions.
An opt-in impact review could link the deployed revision and
measurement window to the [Objective revision](../../src/objective-record.ts). A metric can move for reasons
unrelated to the patch. Test a synthetic dip that predates the release and
a later dip with stale data. Neither should establish causation, reopen an
accepted revision or trigger spend.

## Next questions

| Topic | Evidence to collect | What would change our choice? |
| --- | --- | --- |
| Portability | Replay the same receipts on local SQLite and an emulated Durable Object after a lost wake. | Require identical ownership, unknown states and effect counts before claiming parity. |
| Tool exposure | Compare actual request bytes and first useful calls with a small index and full tool descriptions. | Reject a smaller surface if it conceals a necessary tool or causes more failed calls. |
| Permissions | Trace a scoped approval through policy changes, expiry and webhook redelivery in a local fixture. | Reject unattended execution if any revoked action still starts. |
| Hybrid cost | Account for checks, retries, idle waits and native starts using the [frozen comparison](../../bench/hybrid/acceptance.json). | Keep comparisons unmeasured while any required cost is missing. |

When revisiting a question, add a dated finding with a source revision,
the choice it challenges and a counterexample. Link measured evidence
separately and retain earlier conclusions when a new version reverses them.
