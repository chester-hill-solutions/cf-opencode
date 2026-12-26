# An owned model-free checker. Build explicitly; the collector never builds or pulls.
# Copy the pinned interpreter and standard library only; no runtime downloads.
FROM python:3.13-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7 AS python
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
LABEL org.aboiteau.check.profile="committed-offline-v1"
LABEL org.aboiteau.setup.profile="bun-offline-fixture-v1"
WORKDIR /opt/aboiteau-check
COPY runtime/check/bootstrap.ts runtime/check/offline-setup.ts ./runtime/check/
COPY runtime/check/setup-fixture/setup-fixture-1.0.0.tgz ./setup-fixture/setup-fixture-1.0.0.tgz
COPY src/workspace-offline-setup.ts ./src/workspace-offline-setup.ts
COPY src/workspace-check-snapshot.ts ./src/
COPY src/blood/api-snapshot-graph.ts src/blood/runtime.ts ./src/blood/
COPY blood/backend/aboiteau_backend.wasm ./blood/backend/aboiteau_backend.wasm
RUN printf '[install]\nauto = "disable"\n' > bunfig.toml
ENV PATH=/usr/local/bin:/usr/bin:/bin BUN_OPTIONS=""
COPY --from=python /usr/local/bin/python3.13 /usr/bin/python3
COPY --from=python /usr/local/lib/libpython3.13.so.1.0 /usr/lib/
COPY --from=python /usr/local/lib/python3.13 /usr/lib/python3.13
RUN /usr/bin/python3 -I -S -B -c 'import json, sys; assert sys.version_info[:2] == (3, 13) and json.loads("[1]") == [1]'
USER 65532:65532
RUN /usr/local/bin/bun --no-env-file --no-install -e 'import "./runtime/check/bootstrap.ts"'
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/bun", "--no-env-file", "--no-install", "--config=/opt/aboiteau-check/bunfig.toml", "/opt/aboiteau-check/runtime/check/bootstrap.ts"]
CMD []
