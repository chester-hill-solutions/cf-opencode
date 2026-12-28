# CHS credential broker

Pinned from [CHS at 9efa3f3](https://github.com/chester-hill-solutions/chester-hill-solutions/tree/9efa3f31b20a1a98c86a7612c085075f99f80471/blood/packages/credential-broker)
under the [MIT license](LICENSE) so public builds work offline.

Make changes and run the upstream tests in CHS first. To refresh, copy
`package.blood` and `operations.blood` unmodified from the same reviewed
revision, refresh the repository license and update the link above.
Run `bun run build:blood`, `bun run check:blood`, `bun run test:blood` and
`bun test tests/credential-broker.test.ts`, and commit the rebuilt Wasm.
