# Conversation image recovery, December 12

**Source recovery passed. Registry qualification remains open.** The local
Docker client returned `unauthorized` for all four digest manifest reads.
The pins below come from Git. Live serving state was not inspected.

| Role | Configured or proposed digest for both base and evented | Source commit |
| --- | --- | --- |
| [Configured by #298](https://github.com/chester-hill-solutions/cf-opencode/pull/298) | `sha256:86d9b9d79f00fcd5537900ddf6af86020681e9b01f080662a8afe240c027cfd9` | `166432da30b4ee329d18ca7dc6c09047dc2c9e15` |
| [Proposed by #358](https://github.com/chester-hill-solutions/cf-opencode/pull/358) | `sha256:c6ce7e74264004183e4d5a2501982dac46a815010028d6336e00031e9de4381d` | `76ff1f2d0f20e1c609ffb40a186a27c4c4b78457` |

Proposal `202f7b133c9d610ae8092086f7fabbf5518855df` changes only the two
image digests in `wrangler.jsonc`. The source [Image workflow](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49037815846)
built crab-mcp and pushed both images. [Source CI](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49037815858)
passed its Linux x64 smoke, transitions from the preceding main revision
and offline composite restore. The [repin workflow](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/49037991065)
reported `action_required` at inspection.

## Isolated source builds

Each source above was built with `git archive "$source" | docker build --platform linux/arm64 --iidfile "$idfile" -`
on native Linux ARM64 Docker. These rebuilds omit the optional external crab-mcp
binary. Their local IDs identify those runs only.

| Source | Local Docker ID | Bytes |
| --- | --- | ---: |
| Configured | `sha256:1b0d9822feaa582cf7b72939762cf6681fcc0fd35872793b68725840ea6bb2f3` | 653,203,599 |
| Candidate | `sha256:ec9d8d1bd54b95b8680fec21d47ae953af761a8bbec7fc19389da5bb23aa537c` | 597,804,296 |

With `current` and `candidate` set to those local IDs, the following passed
using disposable containers, loopback ports and generated test credentials.

```bash
SMOKE_PLATFORM=linux/arm64 CONTROL_PORT=49540 CONTROL_TOKEN="$(openssl rand -hex 32)" \
  bash scripts/smoke-container.sh --existing-image "$candidate"
SOURCE_EVENTED=1 LEGACY_IMAGE="$current" EVENTED_IMAGE="$candidate" bash scripts/smoke-evented-runtime.sh
SOURCE_EVENTED=1 LEGACY_IMAGE="$candidate" EVENTED_IMAGE="$current" bash scripts/smoke-evented-runtime.sh
```

The candidate passed the 600,000,000-byte gate and cold restore of the
workspace and state archives. The smoke rejected a missing workspace registry,
recovered the original identity with the valid archive, and verified a
separate identity for the account seed. Each transition recovered the original
workspace marker, database, session, synthetic credential and six durable
events. A second checkpoint and restart replayed ten events in both directions.

The [registry gate](../testing.md#verify-an-image-repin-before-release)
requires both remote image pairs on Linux x64. No source build or successful
workflow substitutes for that check. No image pin, workflow approval or
deployment was changed in this exercise.
