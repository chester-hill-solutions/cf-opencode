# syntax=docker/dockerfile:1.7.1
# Container/PaaS profile (#475): synthetic offline fixture only.
#
# Build context is this directory (Dockerfile, entrypoint.sh, probe.ts).
# Image build fetches the reviewed source revision and locked dependencies over
# the network; runtime makes no outbound calls. State lives on the mounted
# /data volume, owner-only under unprivileged uid/gid 10001. No tokens are
# baked into the image; entrypoint.sh generates an ephemeral synthetic profile
# inside the volume at first boot and never logs it.

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS builder

ARG SOURCE_REPOSITORY=https://github.com/chester-hill-solutions/cf-opencode.git
ARG SOURCE_REVISION=1c5770439b7ccf3ae9e2c1ddc411942100b8b36a
ARG RELEASE_VERSION=0.1.0

RUN apt-get update && apt-get install -y --no-install-recommends \
      binutils ca-certificates coreutils git \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 aboiteau \
    && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/aboiteau --shell /bin/bash aboiteau

WORKDIR /src
# Pinned public source revision; clean tree is asserted again by build.ts.
RUN git init -q /src \
    && git -C /src remote add origin "$SOURCE_REPOSITORY" \
    && GIT_TERMINAL_PROMPT=0 git -C /src fetch -q --depth 1 origin "$SOURCE_REVISION" \
    && git -C /src checkout -q --detach FETCH_HEAD \
    && test "$(git -C /src rev-parse HEAD)" = "$SOURCE_REVISION" \
    && test -z "$(git -C /src status --porcelain)" \
    && chown -R 10001:10001 /src

USER 10001:10001
ENV HOME=/home/aboiteau
RUN bun install --frozen-lockfile --ignore-scripts
RUN bun --no-env-file --no-install scripts/standalone-install/build.ts /home/aboiteau/bundle "$RELEASE_VERSION" \
    && test -f /home/aboiteau/bundle/manifest.json \
    && test -f /home/aboiteau/bundle/provenance.json \
    && test "$(stat -c %u /home/aboiteau/bundle)" = 10001

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl procps sqlite3 util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 aboiteau \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /data --shell /usr/sbin/nologin aboiteau

WORKDIR /opt/aboiteau
COPY --from=builder --chown=10001:10001 /home/aboiteau/bundle /opt/aboiteau-bundle
COPY --chown=0:0 entrypoint.sh /usr/local/bin/aboiteau-entrypoint
COPY --chown=0:0 probe.ts /opt/aboiteau-probe/probe.ts
RUN chmod 0755 /usr/local/bin/aboiteau-entrypoint \
    && chmod 0755 /opt/aboiteau-probe \
    && chmod 0644 /opt/aboiteau-probe/probe.ts

ENV STATE_DIRECTORY=/data/aboiteau/state \
    ABOITEAU_FIXTURE_BINDING=1
EXPOSE 8787
USER 0:0
ENTRYPOINT ["/usr/local/bin/aboiteau-entrypoint"]
