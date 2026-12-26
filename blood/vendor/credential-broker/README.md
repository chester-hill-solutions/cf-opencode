# CHS credential broker

Pinned from [CHS at f040975](https://github.com/chester-hill-solutions/chester-hill-solutions/tree/f0409758dbd76ffd79bda48347958c737cdbed44/blood/packages/credential-broker)
under the [MIT license](LICENSE) so public builds work offline.

Make changes and run the upstream tests in CHS first. To refresh, copy
`package.blood` and `operations.blood` unmodified from the same reviewed
revision, refresh the repository license and update the link above.
Run `bun run build:blood`, `bun run check:blood`, `bun run test:blood` and
`bun test tests/credential-broker.test.ts`, and commit the rebuilt Wasm.
