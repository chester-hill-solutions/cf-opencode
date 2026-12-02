# crab-mcp bridge

`crab-mcp` is the stdio bridge between OpenCode and a running CrabScape browser.
It is not part of this repository. Build it from the pinned crab-browser commit
before building the image, or take the private
`crab-mcp-0.1.0-linux-amd64.tar.gz` release asset from CrabScape `v0.1.0`:

```sh
bash scripts/build-crab-mcp.sh ~/WebProjects/crab-browser
```

The binary lands at `vendor/crab-mcp/crab-mcp` with a `.sha256` and `.version`
receipt. `Dockerfile` installs it as `/usr/local/bin/crab-mcp` when present. A
missing binary keeps the browser capability disabled; it does not fail the image
build.

Build on the same platform as the image. The image workflow runs Ubuntu amd64;
a macOS arm64 build is a Mach-O binary and will not run in the Linux container.

Pin `CRAB_BROWSER_COMMIT` when the default commit changes. The image and the
bridge must come from the same crab-browser commit; see
[`rust/crab-headless/INTEGRATION.md`](https://github.com/chester-hill-solutions/crab-browser/blob/ec3c33f4/rust/crab-headless/INTEGRATION.md).
