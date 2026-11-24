# CLI work-order model selection on the isolated Worker

The `cf` candidate `eccd71f2-6482-4a43-90d9-faae7bf3c126` used the existing
isolated OpenCode container image. A public cf-opencode repository binding held
a synthetic first turn at a question while the reference CLI submitted a
Markdown file and `--model opencode/deepseek-v4.1-flash` behind it.

The queue receipt recorded the requested model and had no applied model yet.
After a controller restart, the isolated default changed to
`opencode/deepseek-v4.1-flash-free`. The original submission key and model
returned the same queued turn. Changing the model under that key returned
`409 idempotency_conflict`. The fixture answered the first turn's question,
allowing the queued turn to start through the normal admission path.

The pinned turn completed with a settled reservation. Turn status and the
live OpenCode session both identified `opencode/deepseek-v4.1-flash`. The next
CLI turn, submitted without `--model`, completed and settled with the new
default `opencode/deepseek-v4.1-flash-free` in the same bound workspace.

Local CI passed 1,444 tests. Local coverage includes a clean Durable Object
restart, a changed default, replay with a changed or omitted model, and an
unavailable model that fails before prompt dispatch or reservation.

The fixture ended idle with all three reservations settled. The temporary
default, capacity and admission budget were restored, the fixture runtime was
confirmed stopped, and `cf` returned isolated traffic to the previous Worker
version.
