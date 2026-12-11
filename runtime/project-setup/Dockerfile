FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
LABEL org.aboiteau.setup.profile="bun-project-offline-v1"
ENV PATH=/usr/local/bin:/usr/bin:/bin BUN_OPTIONS=""
WORKDIR /opt/aboiteau-project-setup
COPY runtime/project-setup/bootstrap.ts ./runtime/project-setup/bootstrap.ts
COPY src/workspace-project-setup.ts ./src/workspace-project-setup.ts
RUN mkdir -p /workspace && chown 65532:65532 /workspace
USER 65532:65532
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/bun", "--no-env-file", "--no-install", "/opt/aboiteau-project-setup/runtime/project-setup/bootstrap.ts"]
CMD []
