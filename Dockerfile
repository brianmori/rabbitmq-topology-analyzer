FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS frontend-builder

WORKDIR /workspace/frontend
RUN corepack enable && corepack prepare pnpm@12.30.1 --activate
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY frontend/index.html frontend/tsconfig.app.json frontend/vite.config.ts ./
COPY frontend/src/ src/
COPY frontend/public/favicon.svg frontend/public/icons.svg public/
# Compile only the shipped application; repository CI also checks test tooling.
RUN pnpm exec tsc -p tsconfig.app.json && pnpm exec vite build

FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv

FROM python:3.14.11-slim-bookworm@sha256:4d84f2ac464feeb211ba2fdc3e8766446938404b01ab71b16171404119d20b85 AS backend-builder

COPY --from=uv /uv /bin/uv
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy
WORKDIR /workspace/backend
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --locked --no-dev --group build --no-install-project --no-build
COPY backend/src/ src/
# Never package operator-provided static data, even if it exists in the checkout.
RUN mkdir -p static/definitions \
    && printf '{"schemaVersion":1,"analyses":[]}\n' > static/definitions/manifest.json \
    && uv build --wheel --no-build-isolation --python /opt/venv/bin/python --out-dir /wheels \
    && uv sync --locked --no-dev --no-install-project --no-build \
    && uv pip install --python /opt/venv/bin/python --no-deps /wheels/rabbitmq_topology_analyzer_backend-*.whl \
    && uv pip check --python /opt/venv/bin/python

FROM python:3.14.11-slim-bookworm@sha256:4d84f2ac464feeb211ba2fdc3e8766446938404b01ab71b16171404119d20b85

ARG VERSION=0.4.0
ARG REVISION=unknown
ARG CREATED
LABEL org.opencontainers.image.title="RabbitMQ Topology Analyzer" \
    org.opencontainers.image.description="Offline RabbitMQ capture visualization and SDK topology analysis" \
    org.opencontainers.image.source="https://github.com/brianmori/rabbitmq-topology-analyzer" \
    org.opencontainers.image.version="${VERSION}" \
    org.opencontainers.image.revision="${REVISION}" \
    org.opencontainers.image.created="${CREATED}"

COPY --from=backend-builder /opt/venv /opt/venv
# The installed application needs neither the system pip nor its bundled seed.
RUN python -m pip uninstall --yes pip \
    && rm -r /usr/local/lib/python3.14/ensurepip \
    && useradd --create-home --uid 10001 app
WORKDIR /app
COPY --from=frontend-builder /workspace/frontend/dist /app/frontend
RUN /opt/venv/bin/python -c 'import os; from importlib.metadata import version; assert version("rabbitmq-topology-analyzer-backend") == os.environ["VERSION"], "VERSION must match installed package metadata"'

ENV PATH="/opt/venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    RABBITMQ_FRONTEND_DIST_DIR=/app/frontend

USER 10001:10001
EXPOSE 8000

CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
