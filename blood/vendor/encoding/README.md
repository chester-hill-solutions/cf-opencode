# CHS encoding: text subset

Source: [chester-hill-solutions, `blood/packages/encoding`](https://github.com/chester-hill-solutions/chester-hill-solutions/tree/9efa3f31b20a1a98c86a7612c085075f99f80471/blood/packages/encoding)
at `9efa3f31b20a1a98c86a7612c085075f99f80471`. See [LICENSE](LICENSE).

Aboiteau compiles the unmodified `javascript.blood` and `utf16.blood` files
under the upstream package manifest. Keeping these files here lets public
builds run offline without access to the private CHS repository. The other
codecs and constant-time comparisons are outside this subset.

Make changes in CHS first. To refresh from a reviewed commit, set `rev` to
the full SHA and run from the Aboiteau root:

```sh
chs=../chester-hill-solutions
for file in package.blood javascript.blood utf16.blood; do
  git -C "$chs" show "$rev:blood/packages/encoding/$file" > "blood/vendor/encoding/$file"
done
git -C "$chs" show "$rev:LICENSE" > blood/vendor/encoding/LICENSE
bun run build:blood && bun run check:blood && bun run test:blood
```

Update both revision references above, review the diff and commit the rebuilt
Wasm with the source update.
