# Bind a fresh workspace root to a repository

Threads start in general workspaces; repository selection is optional. You can
work first, then ask OpenCode to clone/create a repository in a workspace
subfolder and carry selected work into it while retaining originals and history.
See [workspace-first usage](workspace-first.md).

This opt-in shortcut binds a fresh workspace root to one GitHub repository,
base branch and working branch for managed checkout/check evidence. A private
repository is cloned with the GitHub credential from onboarding, used only for
that clone as a one-shot HTTP header; the checkout carries no credential.
OpenCode remains the coding harness. Existing workspaces are not replaced or
retargeted by this API; normal tool-managed repository work can continue in them.

Load a tenant API key through your usual secret-loading mechanism into
`ABOITEAU_API_KEY`. The CLI accepts no token argument. Use a tenant-namespaced
conversation key; the operator token is refused on these tenant routes. Use an
HTTPS service origin; HTTP loopback is allowed for local development. Redirects
are refused.

```sh
CONVERSATION="tenant:default:agent:default:task-123"
bun scripts/workspace-repository.ts get \
  --url https://your-aboiteau-service.example \
  --conversation "$CONVERSATION" --json

bun scripts/workspace-repository.ts select \
  --url https://your-aboiteau-service.example \
  --conversation "$CONVERSATION" \
  --repository https://github.com/octocat/Hello-World \
  --base-branch master \
  --working-branch aboiteau/task-123 --json
```

These commands are examples; running them contacts your configured service.
`get` is passive. `select` saves durable intent only: it does not start a runtime,
clone the repository, create an OpenCode session or call a model provider.
Submit a message through the existing conversation workflow to attempt the
checkout and task. That later operation can execute work and incur provider cost.

## API and response

```text
GET /api/conversations/:key/workspace/repository
PUT /api/conversations/:key/workspace/repository
```

PUT accepts `repository`, `baseBranch` and `workingBranch`. The CLI requires all
three explicitly. The API can default an omitted repository/base branch once
from current settings on first selection; omitted values on identical retries
use the existing binding. The working branch is required.

Repository URLs must be credential-free HTTPS GitHub URLs. Canonical responses
use lowercase owner/repository names without a `.git` suffix. Branch validation
rejects options, ref expressions and unsupported names; the working branch must
differ from the base branch. Private repositories are cloned with the account's
stored GitHub token, which is not written into the checkout and not exposed to
the agent's own Git commands. Saving intent does not prove repository existence,
visibility, clone success or access rights.

Successful responses contain only the binding envelope:

```json
{
  "workspaceRepository": {
    "repository": "https://github.com/octocat/hello-world",
    "baseBranch": "master",
    "workingBranch": "aboiteau/task-123",
    "schemaVersion": 1,
    "bindingID": "11111111-1111-4111-8111-111111111111",
    "status": "pending",
    "baseCommit": null
  }
}
```

GET returns `workspaceRepository: null` when nothing is selected. Initial PUT
returns HTTP 201; an identical selection returns HTTP 200 and retains the same
binding ID, even after work has started. Conflicting selections or existing
work return HTTP 409. Keep working in the same workspace and request a child
checkout/file transfer through the agent. A new conversation is needed only if
you specifically want a different managed root binding.

`pending` means the selection is saved and its original base commit has not yet
been acknowledged. `bound` includes the actual resolved original `baseCommit`.
That commit remains immutable; it is not the task's latest working commit.
Neither status means dependencies were installed, checks passed or the task
finished. Global default changes do not switch an explicitly selected task.

### Importing into a hybrid workspace

On a host running the embedded OpenCode session, the first message resolves
the saved selection through the private `WORKSPACE_IMPORTER` service binding.
The Conversation sends the stored selection and its tenant and conversation ID.
Before the model can use a file tool, the Conversation records the verified Git
base, tree, snapshot digest and immutable Stow root together. A retry of the
same message can recover an import whose acknowledgement was lost. A 503 with
`WORKSPACE_REPOSITORY_IMPORT_UNAVAILABLE` means to retry with the original message
key. The ordinary Cloudflare container still uses its existing checkout path.

The standalone workspace host serves one tenant and conversation per process. It
can start its own persistent Stow service and create the bucket on first launch.
Install Bun and Git on the host. Give the service account a private directory
for workspace scopes. Save the repository selection command's `--json` response
and the Git read credential as owner-only files. A restored, verified checkout
can start without the Git credential.

Build the Linux workspace package from the source checkout and the platform's
Stow release archive. The build reads the archive locally, verifies it against
the qualification lockfile and writes the Bun bundle, native executable and a
manifest to a new directory. This example uses Linux arm64 and Stow 0.4.4.

```sh
bun --no-install scripts/package-workspace-host.ts linux-arm64 \
  /path/to/stow-s3-linux-arm64-0.4.4.tgz /path/to/new-workspace-host
```

On the Linux machine, install those three files in a root- or service-owned
directory, preserving the executable bit. Read the pin from the trusted
package manifest. Run setup and the foreground service as the service account.

```sh
package=/opt/aboiteau/workspace-host
scope=/var/lib/aboiteau/workspaces/task-123
stow_sha=$(jq -er '.files["stow-s3"].sha256' "$package/manifest.json")
bun --no-install "$package/import-host.js" init-managed "$scope" \
  team-a task-123 workspace-123 workspace-123 \
  /path/to/selection.json "$package/stow-s3" "$stow_sha" /path/to/github-token
bun --no-install "$package/import-host.js" "$scope" 4003
```

The managed service accepts connections on loopback after it verifies the
pinned executable, signs a bucket request and confirms that the storage belongs
to this scope. It passes fresh Stow credentials through a private pipe on each
start. A single process serves Git import and the named-revision head, file,
edit and inspection calls. Supply the generated `peer-token` only to the
trusted Conversation host. OpenCode tools keep their existing path grants and
durable edit receipts. The storage service continues across lightweight calls.

When the importer and Stow have separate supervisors, use the existing
`init` command. Provision a dedicated bucket and save the current Stow
readiness record as an owner-only file.

```sh
bun build --target=bun scripts/serve-workspace-import.ts --outfile=import-host.js
bun --no-install import-host.js init /path/to/private-parent/task-123 \
  team-a task-123 workspace-123 workspace-123 \
  /path/to/selection.json /path/to/stow-ready.json /path/to/github-token
bun --no-install import-host.js /path/to/private-parent/task-123 4003
```

The four identifiers are the tenant, conversation, workspace and bucket, in
that order. Setup publishes the scope directory in one rename and prints
`installed`. Repeating the command with the same inputs prints `existing`
and preserves the peer credential. A different selection, bucket or supplied
credential causes setup to fail. Supply the generated `peer-token` through
the Conversation host's private `WORKSPACE_IMPORTER_PEER_TOKEN` binding.
When restoring a previously imported workspace, the Git credential argument
is optional. A saved pending selection can accept its later bound request
when the importer's protected receipt verifies the same base commit.

| File in the scope directory | Purpose |
| --- | --- |
| `scope.json` | Identifies the tenant, conversation, workspace, bucket and server-selected repository binding. |
| `managed-stow.json` | Records the managed executable path and pinned digest. |
| `managed-stow-authority.json`, `stow-data/` | Pair the control directory with its persistent bucket. Preserve them together when backing up or restoring. |
| `stow-cache/` | Holds the verified executable copy and Stow cache. The filesystem must allow execution. |
| `stow-ready.json` | Supplies readiness in externally supervised mode. Refresh atomically after that Stow service restarts. |
| `peer-token` | Authenticates the private Conversation-to-importer request. |
| `github-token` | Supplies the one-shot credential for a fresh clone. |

The host prints its loopback listening address. Point the private service
binding at its `POST /workspace/repository/import` route through the trusted
host transport. Keep the checkout, state, run directory and ownership database
together across restarts. A second listener for the same directory refuses to
start. Use a separate directory and Stow bucket for another workspace.

Managed startup verifies the scope marker and takes the local lock before
serving edits. The first import pins a publisher in `workspace/head`. On
restart, a conditional write rotates its epoch and nonce without changing
the revision, receipts or outstanding reservations. A delayed write against
the previous ETag then fails. If a publication wins the race, startup refuses
the conflicting takeover. Inspect the winning revision and original operation
receipt before restarting; never reissue the edit to discover its outcome.

Keep the raw Stow client private to the trusted host. This fence applies to
one continuing Stow store, not two restored copies or independent holders of
storage credentials. Upgrade readers before opening an existing managed scope:
older strict readers reject the added publisher field. For rollback use a
quiescent matching backup and reconcile later work before resuming admission.

For a managed workspace backup, stop its foreground service and wait for both
processes to exit. Copy the entire scope as one owner-private directory,
including the checkout, Git import receipt, SQLite ownership database,
`peer-token`, authority confirmation and Stow data. Keep a separate trusted
copy of the pinned release. To restore, keep the original host stopped, install
the release at the configured executable path, restore ownership and start
the copied scope. Verify the saved import revision and latest acknowledged
edit before reopening admission. The ownership lock is local to one directory.
A full-system restore must also recover the Conversation and collector records
that authorized the workspace's jobs.

To verify the bundle starts and recovers its ownership lock after process
termination on the pinned local Linux arm64 image, run
`sh bench/hybrid/standalone/verify-import-host.sh`. The check uses a read-only
image, a temporary directory and disabled external networking.
Pass the pinned Linux arm64 Stow archive as the script's argument to exercise
the managed package and its process-failure checks on the same image.
On a macOS arm64 development host with the qualified offline QEMU cache,
`bun --no-install bench/hybrid/standalone/verify-managed-qemu.mjs /path/to/stow-s3-linux-arm64-0.4.4.tgz`
runs the same managed service checks in an unprivileged Linux guest with
loopback and no external network device. It prints the path to its receipt.

Full workspace/state checkpoint and cold restore must preserve binding evidence,
Git data and Stow identity. Account credential seeds must not copy task bindings
between conversations. A mismatch blocks preparation; it does not authorize
overwriting a checkout or silently cloning again. An uncertain copy phase blocks
instead of retrying the copy. A cold restore with a bound mirror cannot upgrade
a still-pending controller binding: it needs the trusted bound controller/base
or the surviving trusted runtime receipt. No binding repair or rebind endpoint
is shipped. Preserve evidence for manual operator recovery or use a new
conversation; do not overwrite the checkout to clear the conflict.

### Granting a native workspace edit

On an embedded host configured with a private writer collector, an authenticated
operator can authorize a native job in the ordinary message request. Send
`POST /api/conversations/:key/messages` with an idempotency key. For example,
this grant permits the repository's offline `bun test` job to update two files.

```json
{
  "text": "Run the native generator and verify its outputs.",
  "delivery": "queue",
  "idempotencyKey": "generate-assets-01",
  "nativeCheckGrant": {
    "scope": "workspace-write-v1",
    "paths": ["assets/icon.bin", "src/generated.ts"]
  }
}
```

The grant applies to one turn, one immutable input revision and the named
paths. The model can request the job and inspect its result. The host selects
the command, workspace, collector and machine profile. Reuse the key for a
message retry and the request ID for a job retry. The existing
`"workspace-test-v1"` grant authorizes verification only.

Revoke the grant with `POST /api/conversations/:key/native-check/grant/revoke`
and `{"turnID":"<owning turn ID>"}`. Revocation before claim prevents launch.
For a job already in flight, the collector must verify the VM has stopped
before it can release the workspace. A revocation received before Stow
accepts publication causes the host to discard the output. If Stow has
already accepted the fenced publication, recovery finishes that same decision.
If the collector loses the workspace reservation reply, it can recover the
original handoff with the same collector ID and claim nonce while authorized.
If the grant is revoked before the coordinator issues the handoff, inspect the
original job again. Its result releases the exact Stow reservation, resumes
queued edits and reports `revoked` once Stow confirms cancellation. A lost
cancellation reply can be retried on the same job. A handoff already issued to
a collector still needs evidence of machine shutdown before releasing its slot.

The host integration supplies a private collector ID, pinned machine hash,
immutable Git snapshot reader and access to the task's Stow workspace. It
keeps collection endpoints private. Give the collector one persistent,
owner-only directory outside the checkout. It stores each launch under its
request ID. With the trusted machine input in an owner-only handoff file, run
`bun scripts/native-writer-collection.ts execute COLLECTOR_ROOT HANDOFF_FILE`
once. After interruption,
`bun scripts/native-writer-collection.ts recover COLLECTOR_ROOT HANDOFF_FILE`
revalidates the saved result and emits the proof for the host. A dispatch
marker without a verified result reports an unknown outcome. Keep that
directory and reconcile the original request before another execution.
[Writer host](../../src/conversation/stow-native-writer.ts) · [Private collector](../../scripts/native-writer-collection.ts)

### Machine identity and usage

On the native collector host, query the pinned local QEMU profile before task
execution. First use may prepare or verify the local image cache.

```sh
bun -e 'import { getOfflineQemuIdentity } from "./bench/hybrid/vm/run.ts"; console.log((await getOfflineQemuIdentity("hvf")).identityHash)'
```

Set `CHECK_RUNNER_MACHINE_IDENTITY_SHA256` to that lowercase SHA-256 value in
the Aboiteau environment that admits read-only checks. Configure the private
writer host's `machineIdentityHash` with the same value. It identifies the QEMU
executable, kernel, runner, guest initializer, prepared filesystem and pinned
image. Give the trusted collector its own `CHECK_COLLECTOR_TOKEN`. Store it
outside the checkout and guest, independently of the operator and Git credentials.

For a metered turn, read `accounting.nativeExecution` through the authenticated
`GET /api/conversations/:key/turns`,
`GET /api/conversations/:key/turns/:turnID`, and a replay of the original
`POST /api/conversations/:key/messages` with the same idempotency key. A
write grant authorizes the named paths. The VM starts when the collector
executes the job.

The public fields are `state`, `starts`, `activeMs` and `costUSD`.
`not_started` records zero for a lightweight turn admitted without a native
grant or a job confirmed unissued. `pending` leaves the three numbers unknown
until the collector supplies evidence. `measured` records one start and the
elapsed milliseconds between the verified QEMU start and stop. The host
retains the timestamps and proof digests privately. An omitted field on an
older or uncovered turn means usage is unknown. The dollar amount covers the
task VM only. It is zero for `not_started` and `null` for a local measured run
without a verified price.

## Limits and exit codes

The CLI validates success metadata, bounds response consumption and request time,
and prints generic errors without raw server bodies, credentials or Git stderr.
`--json` emits the validated success envelope; errors go to stderr. Exit codes
are 0 for a successful API operation, 2 for HTTP 409 binding conflict and 1 for
invalid arguments, authentication, transport or invalid response metadata.

Authentication remains the existing shared operator bearer token. This is not
per-user or per-repository authorization and does not close G1 strict tenancy or
the outstanding credential/egress gates. Setup execution and trusted check
execution remain separate slices. Branch publication is implemented as its own
operation (`POST /api/conversations/:key/workspace/publish`, `!publish`): it
verifies the bound checkout, refuses a branch with no commits beyond the base,
pushes without force and opens a draft pull request, recording a receipt so a
retry with the same request ID returns the first one. Local CLI/tests do not
constitute deployment or live checkout qualification.

## Download a review handoff

Open **Review workspace** while the bound workspace is running. Choose the
retained **Work turn** whose acceptance criteria belong in the handoff, or
clear the selection to export the revision without a work order. Choose
**Download review summary** for the text file and **Download patch** for the
committed changes. Both downloads use the base, commit and tree shown in
Review. The summary identifies the selected criteria as the request and lists
up to eight retained results for that exact commit and tree. It reports the
number of results omitted and shows each included result's cleanup status.
If Review has a GitHub Actions observation for the same commit and tree, the
summary also includes its observation time, reported run outcomes and GitHub
links. Previous commits' runs stay in Review.

If either download reports that the workspace changed, refresh Review and
download the pair again. If a selected turn is unavailable, select another
retained turn or clear the selection. For a cold workspace with a usable
checkpoint, use **Restore workspace** explicitly before exporting.

To apply the patch, use a separate clean checkout of the same repository at
the recorded base. The CLI checks the base and working tree, applies the patch
to the index, and verifies the resulting tree against the patch metadata.
Compare that tree with the one in the summary.

```sh
bun scripts/workspace-patch.ts ./aboiteau-0123456789ab.patch /path/to/clean-checkout
```

## Inspect readiness and changes in Work

Select a repository in **Repository binding (optional)** before the first Work
request if the conversation needs a managed checkout. **Inspect workspace**
reads metadata from a running workspace. **Inspection details** shows the
observed branch and commit, dependencies, tools and suggested commands. An
inspection may return findings before any setup or project checks have run.
The suggestions are text. For a cold bound workspace with a saved checkpoint,
use **Restore workspace** in **Review workspace** when you want to bring the
checkout back explicitly.

**Review workspace** labels retained checks by recorded base and observed
commit and tree. The comparison appears when both results used matching
execution inputs and their completion and cleanup are confirmed. A changed
result helps direct the review. It does not establish what caused the change.

In the configured Slack check channel, use `!check --base` to run the default
Bun check against the binding's saved base, or add the ordinary JSON argument
array to choose a check. The workspace must already be running and idle. The
existing collector authorization and image configuration apply. The server
chooses the commit and verifies its tree. It leaves the working branch and
checkout in place, including when the current working commit is ahead of the
base. The collector records the base result separately for Review.
Use a matching Worker, controller image and collector runner for base checks.
An older controller lacks the base source route, and an older collector cannot
read the exact-base request. Existing hosted head-check evidence applies to
head checks. Base checks have local Git and signed-flow evidence and require
their own hosted qualification.

Open **Changed files** to list paths between the recorded base and the exact
observed commit and tree. It reads up to 128 KiB of Git change records and
displays up to 100 paths, with tests and configuration paths first. The groups
use common filename and directory conventions. The list covers committed files.
Refresh Review if the checkout moves. This surface requires a Worker and
runtime image that both support changed-file inspection.

### Read GitHub Actions evidence

In **Review workspace**, use **Refresh GitHub Actions** to look up the reviewed
commit in the bound GitHub repository. This reads push-triggered runs and
shows each reported status and conclusion with a link to its run attempt.
Private repositories need a connected GitHub credential with Actions read
access. Opening Review or downloading the handoff uses retained observations
without contacting GitHub.

Check the observation time if a run might have finished or been rerun since
the last lookup. An empty result leaves the commit unverified. If GitHub
cannot be reached, try the refresh again. After the checkout advances, find
the previous runs under **Previous commits** and refresh for the new commit.
GitHub identifies the commit associated with a push run. The workflow decides
what it actually checks. Use the local check receipts and the requested task
criteria when reviewing the patch.

## Verify the pinned offline setup fixture

Use a warm, idle, bound workspace whose observed HEAD contains the two exact
[setup fixture files](../../src/workspace-offline-setup.ts). Build the owned
offline checker from `runtime/check/Dockerfile` and supply its inspected local
image ID. A tenant API key in `ABOITEAU_API_KEY` authenticates export of the
committed source from Work for a tenant-namespaced conversation key. The setup runner uses a disposable checker with
networking disabled and lifecycle hooks skipped. It verifies the pinned Bun
fixture package inside that checker.

```sh
bun scripts/workspace-check.ts setup \
  --url https://your-aboiteau-service.example --conversation tenant:default:agent:default:task-123 \
  --binding-id "$EXPECTED_BINDING_ID" --commit "$OBSERVED_COMMIT" \
  --image "$LOCAL_CHECKER_IMAGE_ID" --timeout-ms 30000 \
  --out ./offline-setup-evidence --json
```

Save the output beside the private evidence directory. The metadata includes
the exact committed tree, manifest and lockfile digests, image and fixture
artifact digests, observation freshness, outcome and cleanup. Use
`bun scripts/workspace-check.ts observe --out ./offline-setup-evidence --json`
to read historical evidence. A verified pass describes that disposable
fixture install. Project checks, live workspace dependencies and general
lockfiles need their own verification. Work readiness continues to show its
passive observations. Save the original setup receipt in the operator's
private evidence directory.

### Report retained setup evidence to Work

From the trusted collector host, supply its configured `CHECK_COLLECTOR_ID`
and `CHECK_COLLECTOR_TOKEN`. Enable reports for the existing collector scope
by setting `CHECK_SETUP_IMAGE_ID` to the qualified Docker checker image ID.
The report must use the collector's configured `CHECK_RUNNER_PLATFORM`.
Use the private output directory from the original setup run.

```sh
bun scripts/workspace-check.ts report-setup \
  --url https://your-aboiteau-service.example --conversation tenant:default:agent:default:task-123 \
  --out ./offline-setup-evidence --json
```

Reporting verifies the saved receipt and the deployment's retained committed
source for that conversation. It sends the receipt and its identities without
raw logs. Repeating the same report recovers the original acknowledgement.
Keep the local evidence for recovery if the response is lost.

In **Review workspace**, open **Setup evidence** for the fixture outcome and
details. A verified current pass requires the observed commit and tree, an
exact checkout observation before and after setup, the currently pinned
checker, successful exit, and confirmed cleanup. Review keeps the recorded
identity visible if the checkout moves, becomes unavailable, or the setup
checker changes. Project checks and the live checkout's dependency state
have their own evidence.

## Qualify a project from an approved Bun cache

Use the local project setup command with an approved profile and a sealed
Bun cache. The profile binds the repository URL, commit, Git tree, manifest
and lockfile SHA-256 digests. It also pins the checker image ID, Linux
platform, Bun version, registry, and cache byte length and SHA-256 digest.
Stage the cache from a trusted builder using the same tool, platform, and
registry. In a clean builder workspace, copy the approved committed root
manifest and lockfile and configure the pinned registry. Use an empty Bun
cache and run `bun install --frozen-lockfile --ignore-scripts --no-env-file`.
After the install succeeds, export the cache with
`bun pm cache pack /path/to/approved-bun-cache.pack`. Keep the pack and
the profile together. The fixture setup command uses its own image-owned
tarball.

Build the checker from the Aboiteau checkout. Record the image ID in the
profile and replace the placeholders with the approved values. Derive the
Git tree and file digests from the committed objects in the project
checkout. In `<project checkout>`, `git rev-parse "$commit^{tree}"` returns
the tree, and `git show "$commit:package.json" | shasum -a 256` and
`git show "$commit:bun.lock" | shasum -a 256` return the input digests.
Use `shasum -a 256 approved-bun-cache.pack` and
`wc -c < approved-bun-cache.pack` for the sealed archive.

The project profile currently supports one Bun project root with a flat
registry lockfile. Use the canonical HTTPS GitHub URL from the checkout's
origin and the npm registry used by the trusted builder.

```json
{
  "schemaVersion": 1,
  "source": {
    "repository": "https://github.com/example/project",
    "commit": "<commit object ID>",
    "tree": "<tree object ID>",
    "manifestSHA256": "<package.json SHA-256>",
    "lockfileSHA256": "<bun.lock SHA-256>"
  },
  "checker": {
    "imageID": "sha256:<checker image ID>",
    "platform": "linux/amd64",
    "bunVersion": "1.4.5"
  },
  "registry": "https://registry.npmjs.org",
  "cache": { "sha256": "<sealed cache SHA-256>", "bytes": 12345 }
}
```

```sh
docker build --platform linux/amd64 -f runtime/project-setup/Dockerfile -t aboiteau-project-setup .
docker image inspect --format '{{.Id}}' aboiteau-project-setup

bun --no-env-file scripts/workspace-project-setup.ts inspect \
  --profile ./approved-project.json --source /path/to/checkout \
  --cache ./approved-bun-cache.pack

bun --no-env-file scripts/workspace-project-setup.ts run \
  --profile ./approved-project.json --source /path/to/checkout \
  --cache ./approved-bun-cache.pack --out ./project-setup-evidence
```

Inspect verifies the local origin setting, committed objects, dependency
graph, and cache bytes. Docker availability and whether the cache can
satisfy the install are checked during Run. Run stages the committed root
manifest and lockfile, restores the sealed cache, and installs the locked
dependencies inside a disposable checker with no network and with lifecycle
hooks skipped. The private output directory must be new.

Exit code 0 means verified inputs for Inspect or a pass for Run. Exit code 1
means the command failed before it could return a result. Exit code 2 means
Run returned a non-pass result. Read `project-setup-evidence/evidence.json`
for the outcome and cleanup confirmation. After an interruption or unknown
cleanup, preserve the output and use `attempt.json` to match the container
name and ownership labels before handling the leftover container. Use a new
output directory when retrying. The live checkout's dependencies, build,
tests, and authenticated Work reporting remain separate verification steps
for this profile.

### Repeat the RatchetStrap qualification

The **RatchetStrap offline setup qualification** workflow runs on Linux
amd64. Its public source checkout is pinned to commit
`8ba656a6aa6f951838437f57bacb4fea80a3c9a3`. The builder stages that
commit's root manifest and lockfile and downloads its dependencies from the
public npm registry. It seals a fresh Bun cache and passes its size and digest
to the disposable checker. The checker verifies the artifact and installs
with networking disabled. Both stages skip lifecycle hooks.
[Bun install integrity and offline options](https://bun.com/docs/pm/cli/install).

On Linux amd64 with Bun 1.4.5, build the checker from the Aboiteau checkout
as above. Use a clean RatchetStrap clone at the pinned revision with no
`node_modules` directory.

```sh
RATCHET_SOURCE=/path/to/ratchet-strap \
PROJECT_SETUP_IMAGE_ID="$(docker image inspect --format '{{.Id}}' aboiteau-project-setup)" \
RATCHET_EVIDENCE_OUT=/path/to/new-private-evidence \
  bun --no-env-file scripts/qualify-ratchet-setup.ts
```

Read `qualification.json` for the completed stage and outcome.
`checker/evidence.json` records what the disposable checker observed when
it started. In CI, report a verified install only after the job and both
results pass and the checker confirms cleanup. Expect 44 locked Linux
dependencies for this revision. If a stage fails, review
`builderFailureStage` or `checkerFailureStage` when present. The checker
distinguishes input staging, runtime verification, unpacking, installation,
and output verification. On an interrupted local run, keep the private
output and reconcile the owned container as described above. The workflow
uploads the qualification and checker evidence and discards the cache and
package files with the runner.

### Report a project setup run from Work

Enable project setup for one approved profile on the Work server with
`CHECK_PROJECT_SETUP_APPROVAL`. Supply that same approval JSON to the
local runner. For the pinned RatchetStrap revision, generate the approval
from the verified project profile and the committed blob IDs in its clone.

```sh
commit=8ba656a6aa6f951838437f57bacb4fea80a3c9a3
inventory_sha=720a470f51c8168a0cea264ad89af35ab7c3a09ab05e3fde1375f3df3f1524f7
jq --arg manifestOID "$(git -C "$RATCHET_SOURCE" rev-parse "$commit:package.json")" \
  --arg lockfileOID "$(git -C "$RATCHET_SOURCE" rev-parse "$commit:bun.lock")" \
  --arg sha256 "$inventory_sha" \
  '{schemaVersion: 1, profile: ., inputs: {$manifestOID, $lockfileOID}, inventory: {count: 44, $sha256}}' \
  ./approved-project.json > ./approved-work-project.json
```

The bound Work checkout must be warm and on the approved commit and tree.
Set `ABOITEAU_API_KEY` to a tenant API key with `conversations:read` and
`conversations:submit` for the tenant-namespaced conversation and set
`OPERATOR_TOKEN` for the operator-only project-setup intent export. The script
uses the tenant key for repository/source/freshness and the operator token only
for that intent route.

```sh
bun --no-env-file scripts/workspace-project-setup-work.ts run-work \
  --url "$ABOITEAU_URL" --conversation "$WORK_CONVERSATION" \
  --binding-id "$EXPECTED_BINDING_ID" --profile ./approved-work-project.json \
  --cache ./approved-bun-cache.pack --out ./work-project-setup-evidence --json
```

On the collector host, supply the registered `CHECK_COLLECTOR_ID` and its
separate `CHECK_COLLECTOR_TOKEN`. Use the same private directory to report
the result. Retrying the same report returns the original acknowledgement.

```sh
bun --no-env-file scripts/workspace-project-setup-work.ts report-work \
  --url "$ABOITEAU_URL" --conversation "$WORK_CONVERSATION" \
  --out ./work-project-setup-evidence --json
```

In **Review workspace**, open **Project setup** under **Setup evidence**.
A verified current result requires the matching export, observed commit and
tree, current approval, freshness before and after setup, and confirmed
cleanup. A result for another commit or tree stays visible as history.
Keep the private evidence directory if progress or reporting is interrupted.
The collector accepts evidence tied to the Work export. The standalone
qualification JSON stays with its native run.

## Sync a published working branch

Open **Review workspace** on a bound checkout. **Manual Sync** is the default.
Use **Sync branch** to fetch and fast-forward to the latest GitHub working branch
tip. Choose **Keep synced** and save the mode to let the controller check about
once a minute while the workspace is running and idle. The saved preference
applies to this binding across browser sessions and controller restarts.

Both modes preserve dirty and diverged checkouts, keep local commits, and defer
to active or queued work. Automatic sync resumes after the workspace runs again.
The GitHub credential stays in the controller's isolated fetch. Review updates
to the new commit after a successful sync. Checks remain associated with their
recorded commit and tree, so review the new head before requesting a revision.

The authenticated HTTP interface uses `GET /api/conversations/:key/workspace/sync`
for the saved mode and last result, `PUT` with `{"mode":"manual"}` or
`{"mode":"keep-synced"}` to save a mode, and `POST` to sync once.
## Recover source after a checkpoint failure

Work shows the latest verified source checkpoint and the last full checkpoint
separately. You can download the source checkpoint even when the runtime is
cold and Review has no head. Activity recorded after the capture time means
the checkpoint may predate later edits.

With `CF_OPENCODE_URL` and `ABOITEAU_API_KEY` (a tenant API key) set, inspect or download the saved source.
Pin `--sha256` to the digest from status if you need that exact snapshot.

```sh
bun run cli source-checkpoint --conversation WORK_KEY
bun run cli recover-source --conversation WORK_KEY --sha256 PATCH_SHA256 --output recovered.patch
bun scripts/workspace-patch.ts recovered.patch /path/to/clean/checkout
```

Start with a clean checkout at the reported `base`. The apply command verifies
the resulting Git tree before staging the files. The patch contains full Git
blob IDs for content changes and the download has a SHA-256 digest. The source
commit ID can identify a snapshot created for recovery. The live branch stays
at its existing commit.

To preserve current edits from a responsive, idle bound workspace, run
`bun run cli capture-source --conversation WORK_KEY`. It uses the running
container without stopping it. The source capture includes tracked working-tree
changes and untracked files eligible for `git add`, with a 4 MiB patch cap.
Ignored files, generated databases covered by Git ignore rules, and harness
runtime state remain outside the source patch. Full workspace archives retain
their own capture and restore process. Older full archives still require the
operator restore procedure.

If a queued request reports `session_start_retry_limit` or `queue_entry_lost`,
resolve the startup failure before submitting with a new key. The original key
returns the original disposition. A `wait` response with `attention` set to
`approval` or `settlement` tells you what needs action before the turn can proceed.
