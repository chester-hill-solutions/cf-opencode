# Local repository broker rehearsal

After the frozen Bun installs in the root and `runtime/opencode`, run
`bun --no-env-file scripts/smoke-repository-runtime.ts` from the root.
CI runs the same command. It needs loopback access, Git, Node and Bun.
It needs no cloud account, container daemon, provider key or live service.

The [Worker test](../../test/repository-runtime.spec.ts) grants one synthetic
owner a single repository slot for a fresh objective. The grant binds the
frozen Git fixture, task digest and branch to a Work turn and OpenCode session.
It uses the pilot's fixture files and a separate $0.798 synthetic allocation.
A disposable OpenCode home and checkout are created for every case.

OpenCode sends actual model request bodies through a private loopback bridge.
The bridge checks the temporary grant and relays each body to the private
repository broker at its expected host. The synthetic upstream model reports 100 input tokens and 20 output tokens per known response.
The test observes the actual file and cold session log for one read and one
patch. On interruption it kills OpenCode while the last request is outstanding.
It reopens the same session without submitting another prompt, aborts the local
Conversation Durable Object, then checks replay denial and repeated recovery
against its stored slot and the local Settings ledger.

| Last step after patch | Model sends | Known USD | Final held USD | Expected result |
| --- | ---: | ---: | ---: | --- |
| Finish normally | 3 | 0.00006 | 0 | One successful execution |
| Cancel before final send | 2 | 0.00004 | 0 | No third inference |
| Cancel with final send in flight | 3 | 0.00006 | 0 | Charge settles, output withheld |
| Drop usage acknowledgement | 3 | 0.00006 | 0 | Replay settles the known charge once |
| Lose provider response | 3 | 0.00004 | 0.266 | Broker and failed Work receipt both show unknown cost |

The trusted fixture supplies the Work admission, checkout, container labels
and startup acknowledgements. It invokes the cancellation controller with
runtime delivery unavailable. The recorded cancellation remains requested.
Process termination in this test comes from the fixture. No public Work
launch, hosted checkout, native traffic interception, sandbox confinement,
real model quality, live billing or cross-machine restore is established here.
