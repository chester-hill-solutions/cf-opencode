# Count transform · PORT-5b.2

[#479](https://github.com/chester-hill-solutions/cf-opencode/issues/479) supplies
a local compatibility case for [#468](https://github.com/chester-hill-solutions/cf-opencode/issues/468).

```sh
bun bench/hybrid/compat/run.ts
bun test bench/hybrid/compat/count-transform.test.ts
```

Run from the repository root with `python3` on `PATH`. Missing Python or a
failed assertion stops the run before a passing receipt can be printed.

Both legs use one in-memory Stow revision. JavaScript needs only the product
Code Mode handlers `workspace_head` and `workspace_read_file` to read the
granted JSON and increment 41 to 42 in process. Work requiring a different
interpreter, native packages or a toolchain needs a separate execution grant.
Here `native_check_start` accepts only the revision, and `native_check_result`
reads the scoped receipt. The fixture JobPort binds one call to one fixed
`python3 -I -c` program in disposable scratch. Counts cover the fixture's
transform process boundary (successful child PIDs), excluding CLI Git metadata.

Only `patch.json` is writable. A fixture gate holds the product workspace edit
before forwarding it to Stow. Revoking the first candidate leaves no patch.
Recreated handlers reuse the ledger and job receipt, read the original, check
scratch removal and reconcile the revoked edit as `unknown`. A distinct
approved edit commits once; replay returns its revision without further writes.

This exercises registered handlers directly, not an interpreter restart,
production approval service, VM or security boundary. No hosted run, model
or release qualification. The [upstream comparison](../../../docs/evidence/rivet-agentos-replacement-fit-2026-11-15.md)
distinguishes the released Rivet 0.4.9 baseline from later source APIs.
