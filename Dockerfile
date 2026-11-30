# syntax=docker/dockerfile:1.7.1
# OpenCode harness container.
#
# Trust split: the control server runs as root for the synthetic empty Workspace
# prepare and state coordination. Native Stow serving, OpenCode and user-file
# operations run as `agent`. Harness state lives outside the agent workspace.
#
# Hot workspace: stow-s3 serves the native /workspace as a local S3 endpoint.
# Cold storage: the Durable Object streams tar checkpoints to R2.
#
# Pins:
#   base image       — oven/bun:1.3-slim pinned by manifest-list digest
#   @opencode/server — locked to the client contract the Worker is built against
#   Stow archives    — GitHub v0.4.3 release with fixed SHA-256 for each Linux target
#
# OpenCode's event-persistent server is installed as an isolated, locked runtime
# package. The control plane remains in the root Bun application.

FROM oven/bun:1.3-slim@sha256:d56a2534ffd262e92c12fd3249d3924d296d97086da773f821d7d0477435ea04

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq openssl ripgrep sqlite3 tar util-linux \
      python3 python3-openpyxl csvkit unzip zip xz-utils less file tree \
    && groupadd --gid 1001 agent \
    && useradd --uid 1001 --gid agent --create-home --shell /bin/bash agent \
    && rm -rf /var/lib/apt/lists/*

ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) digest=723da977e44aeaab18f3d8a4fb8749ccf88b591cd5734947693033190c7a772a ;; \
      arm64) digest=0ce31d492b2df9a04cba937f54b22dbbe920d48b379fcea2e82a879b6d021a32 ;; \
      *) echo "unsupported Stow architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    archive="/tmp/stow-linux-${TARGETARCH}.tar.gz"; \
    curl --fail --silent --show-error --location --retry 3 \
      "https://github.com/chester-hill-solutions/stow-s3/releases/download/v0.4.3/stow-linux-${TARGETARCH}.tar.gz" \
      --output "$archive"; \
    printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --strict; \
    tar -xOf "$archive" stow-s3 > /usr/local/bin/stow-s3; \
    chmod 0755 /usr/local/bin/stow-s3; \
    rm "$archive"

WORKDIR /app
COPY control-server.ts entrypoint.sh ./
COPY workspace-preflight.ts ./workspace-preflight.ts
COPY workspace-repository.ts ./workspace-repository.ts
COPY workspace-sync.ts ./workspace-sync.ts
COPY workspace-check-snapshot.ts ./workspace-check-snapshot.ts
COPY workspace-patch.ts ./workspace-patch.ts
COPY workspace-source-checkpoint.ts ./workspace-source-checkpoint.ts
COPY runtime/opencode/package.json runtime/opencode/bun.lock ./runtime/opencode/
# Install and prune in one layer: a later RUN cannot shrink an earlier layer, and
# Bun hardlinks node_modules to its install cache. Removing the cache here leaves
# only the pruned runtime files. Types, source maps, package docs and Effect's TS
# sources are not read by the server; musl prebuilds are dead on this glibc base.
# This measured 416 MB -> ~217 MB of runtime files with the server still booting.
RUN cd /app/runtime/opencode \
    && bun install --production --frozen-lockfile \
    && cd node_modules \
    && find . -type f \( -name '*.d.ts' -o -name '*.map' -o -name '*.md' \) \
         ! -iname 'license*' ! -iname 'copying*' ! -iname 'notice*' -delete \
    && rm -rf effect/src effect/ai-docs \
    && find . -type d \( -name '*-musl' -o -name '*-musl-*' \) -prune -exec rm -rf {} + \
    && rm -rf /root/.bun/install/cache /root/.bun/install/global
COPY runtime/opencode/server.ts runtime/opencode/options.ts ./runtime/opencode/
COPY runtime/opencode/harness-feedback ./runtime/opencode/harness-feedback
COPY runtime/opencode/agent-capabilities ./runtime/opencode/agent-capabilities
COPY runtime/opencode/repository-inspection/server.ts runtime/opencode/repository-inspection/files.ts ./runtime/opencode/repository-inspection/
# The whole tree: the control server's imports are transitive, and a fixed file
# list ships an image that cannot resolve a newly imported module.
COPY src ./src
COPY stow-workspace.ts ./stow-workspace.ts
COPY control-lifecycle.ts ./control-lifecycle.ts
RUN chmod +x entrypoint.sh

# State paths are fixed here and exported by entrypoint.sh. They are deliberately
# not under /workspace, so a repo checkout cannot overwrite harness config.
# Stow's own defaults (64 MiB / 10k objects) are smaller than a normal
# repository checkout, so the served-workspace accounting limits are raised.
ENV ABOITEAU_STATE_DIR=/var/lib/aboiteau/state \
    ABOITEAU_RUN_DIR=/var/lib/aboiteau/run \
    AGENT_UID=1001 \
    AGENT_GID=1001 \
    STOW_MAX_BYTES=1073741824 \
    STOW_MAX_OBJECTS=200000

RUN mkdir -p /workspace "${ABOITEAU_STATE_DIR}" "${ABOITEAU_RUN_DIR}" \
    && chown -R agent:agent /workspace \
    && chown -R root:agent "${ABOITEAU_STATE_DIR}" \
    && chmod 0770 "${ABOITEAU_STATE_DIR}" \
    && chmod 0700 "${ABOITEAU_RUN_DIR}"

EXPOSE 4000 4001
CMD ["./entrypoint.sh"]
