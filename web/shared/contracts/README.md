# Browser contracts

Browser-only policy previews and response readers are derived from [`src` at b7039e5e](https://github.com/chester-hill-solutions/cf-opencode/tree/b7039e5e/src).
Pure schemas, patterns, limits and validators live in `src/` and are imported
by both sides. For example, `src/work-run-transfer.ts` and `src/objective-record.ts`
are browser-safe; `src/work-order-contract.ts` shares types and limits while
`src/work-order.ts` keeps the authoritative Blood calls. Import their types with
`import type` and keep using shared runtime modules directly when they have
no server dependencies. The build rejects Blood anywhere in a page's graph.

Local checks support input feedback, response parsing and offline review.
The Worker rechecks inputs and owns authorization. Receipt review derives
only the frozen pilot's fingerprint and branch identities; it never reads
a grant or prepares work for dispatch.

When a wire contract changes, compare both implementations in
`tests/client-bundle.test.mjs` and the relevant `tests/ui-*.test.ts` tests.
