# An owned model-free checker. Build explicitly; the collector never builds or pulls.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
LABEL org.aboiteau.check.profile="committed-offline-v1"
LABEL org.aboiteau.setup.profile="bun-offline-fixture-v1"
WORKDIR /opt/aboiteau-check
COPY runtime/check/bootstrap.ts runtime/check/offline-setup.ts ./runtime/check/
COPY runtime/check/setup-fixture/setup-fixture-1.0.0.tgz ./setup-fixture/setup-fixture-1.0.0.tgz
COPY src/workspace-offline-setup.ts ./src/workspace-offline-setup.ts
COPY src/workspace-check-snapshot.ts src/workspace-repository.ts src/log.ts ./src/
RUN printf '[install]\nauto = "disable"\n' > bunfig.toml
ENV PATH=/usr/local/bin:/usr/bin:/bin BUN_OPTIONS=""
USER 65532:65532
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/bun", "--no-env-file", "--no-install", "--config=/opt/aboiteau-check/bunfig.toml", "/opt/aboiteau-check/runtime/check/bootstrap.ts"]
CMD []
