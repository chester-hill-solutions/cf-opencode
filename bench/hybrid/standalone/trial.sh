#!/usr/bin/env bash
# From the repo root at the evidence revision, with the three frozen baseline
# graphs installed. Stage tracked build inputs only. Never install over a baseline.
set -euo pipefail
export WRANGLER_SEND_METRICS=false
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
harness=bench/hybrid/harness
probe=bench/hybrid/standalone
runtime=runtime/opencode
case "${1:-}" in
  agents)
    git archive HEAD package.json bun.lock packages/ui/package.json tools/vendor src "$runtime/package.json" "$runtime/provider-catalog.ts" "$harness" | tar -x -C "$scratch"
    for root in "$harness" .; do
      (
        cd "$scratch/$root"
        bun --no-env-file --no-install -e '
          const pkg = await Bun.file("package.json").json()
          if (pkg.dependencies.agents !== "0.34.1") throw Error("wrong baseline")
          pkg.dependencies.agents = "0.37.1"
          await Bun.write("package.json", JSON.stringify(pkg, null, 2) + "\n")
        '
        bun install --ignore-scripts
      )
    done
    node "$probe/agents-upgrade/run.mjs" "$scratch"
    node "$probe/agents-upgrade/run.mjs" "$scratch" --handoff
    node "$harness/verify.mjs" "$scratch/$harness"
    ;;
  opencode)
    git archive HEAD package.json bun.lock packages/ui/package.json tools/vendor \
      Dockerfile .dockerignore vendor/crab-mcp entrypoint.sh 'control-*.ts' 'workspace-*.ts' stow-workspace.ts \
      src "$runtime" runtime/stow "$harness" bench/hybrid/vm/run.ts "$probe"/{controller-paths.ts,event-contract.mjs,event-contract.test.ts,event-transcript.ts,portable-joined-accounting.ts,portable-joined-hooks.mjs,portable-opencode-plugin.ts,portable-opencode-verify.mjs} \
      scripts/portability 'scripts/standalone-*.ts' 'scripts/managed-*.ts' scripts/importer-scope.ts \
      scripts/smoke-provider-boundary.sh scripts/provider-egress-qualification | tar -x -C "$scratch"
    (
      cd "$scratch"
      for root in . "$runtime" "$harness"; do
        (
          cd "$root"
          bun --no-env-file --no-install -e '
            const pkg = await Bun.file("package.json").json()
            for (const deps of [pkg.dependencies, pkg.devDependencies ?? {}]) {
              for (const name of Object.keys(deps).filter(x => x.startsWith("@opencode/"))) {
                if (deps[name] !== "2.6.4") throw Error("wrong baseline")
                deps[name] = "2.6.6"
              }
            }
            await Bun.write("package.json", JSON.stringify(pkg, null, 2) + "\n")
          '
          bun install --ignore-scripts
        )
      done
      bun --no-env-file --no-install -e '
        const file = "scripts/portability/matrix.json"
        const graphs = await Bun.file(file).json()
        for (const graph of graphs.filter(g => [".","runtime/opencode","bench/hybrid/harness"].includes(g.root))) {
          for (const key of Object.keys(graph.allowed)) if (key.startsWith("@opencode/")) graph.allowed[key] = "2.6.6"
          graph.lockSha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(graph.root+"/bun.lock").arrayBuffer()).digest("hex")
          console.log(graph.root, graph.lockSha256)
        }
        await Bun.write(file, JSON.stringify(graphs, null, 2) + "\n")
        for (const path of process.argv.slice(1)) {
          const source = await Bun.file(path).text()
          await Bun.write(path, source.replaceAll("2.6.4","2.6.6").replaceAll("2\\.6\\.4","2\\.6\\.6"))
        }
      ' "$probe/event-contract.mjs" "$probe/event-contract.test.ts" scripts/smoke-provider-boundary.sh
      bun --no-env-file --no-install test "$probe/event-contract.test.ts"
      if [[ "${2:-}" == --image ]]; then
        image="$(docker build --quiet --platform linux/amd64 .)"
        [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
        AGENT_IMAGE="$image" bash scripts/smoke-provider-boundary.sh
      fi
    )
    bun --no-env-file --no-install "$probe/doorbell.mjs" "$scratch"
    ;;
  *) echo "usage: $0 agents | opencode [--image]" >&2; exit 2 ;;
esac
