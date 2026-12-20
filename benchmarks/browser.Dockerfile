FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node-toolchain

FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199

# Use the same Node 24 toolchain as production; the browser image ships Node 26.
COPY --from=node-toolchain /usr/local/bin/node /usr/local/bin/node

WORKDIR /workspace

RUN npm install --global pnpm@12.30.1

COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml frontend/
RUN cd frontend && pnpm install --frozen-lockfile

COPY frontend frontend
COPY benchmarks/.artifacts/representative-topology.json \
    benchmarks/.artifacts/dense-topology.json benchmarks/.artifacts/

WORKDIR /workspace/frontend

CMD ["pnpm", "benchmark:layout"]
