# Development, builds, and releases

## Architecture

The RabbitMQ Management SDK parses captures and supplies the topology and
analysis results. FastAPI serves captures and runs analyses in background
processes. React Flow draws the graph, with ELK running layout in a browser
worker. See the [Docker deployment guide](docker.md) for runtime configuration.

## Local development

The backend and frontend run as two processes. The SDK is a Python library
dependency of the backend, not a third process to start.

### Prerequisites

- just 1.54.0 or newer to run the repository recipes. [Install just](https://just.systems/)
- Python 3.14 and [uv](https://docs.astral.sh/uv/)
- Node.js 24 LTS and pnpm 12.30.1
- [Helm 4.3.3](https://helm.sh/docs/intro/install/) for chart checks

### Start both servers

From the repository root, run:

```bash
just dev
```

This installs the locked dependencies and starts both
servers with automatic reload. Open <http://localhost:5173> and press **Ctrl+C**
in the terminal to stop both servers. Ports 8000 and 5173 must be available.
For Vite's terminal shortcuts, start the frontend separately as shown below.

The terminal combines Vite's frontend messages with Uvicorn's server and HTTP
access logs. Use the [backend logging configuration](docker.md#backend-logging) to add
timestamps to Uvicorn and application log records.

To run each server in a separate terminal, use the commands below.

### Start the backend

In one terminal:

```bash
cd backend
uv sync --locked
uv run uvicorn main:app --app-dir src --reload --port 8000
```

The health endpoint is available at <http://localhost:8000/api/health>.

### Start the frontend

In a second terminal:

```bash
cd frontend
pnpm install --frozen-lockfile
pnpm dev
```

Open <http://localhost:5173>. Vite proxies every `/api/*` request to the
backend at port 8000, so no frontend API URL configuration is needed for local
development.

## SDK dependency source

The [backend project](../backend/pyproject.toml) pins the exact published
`rabbitmq-management-sdk` version used for canonical ordering, worker transfer,
and capture-envelope validation.

Development, CI, and the Docker image all use `backend/uv.lock`, which records
exact published package versions and distribution hashes. No adjacent SDK
checkout or local source override is used. `uv sync --locked` installs the
recorded dependencies and fails if the requirements and lock disagree.

An SDK upgrade requires changing the exact dependency and refreshing the lock
together, followed by SDK integration and installed-image verification. Repeat
the [checks below](#checks) on the final committed candidate before publication.

## Checks

Install [just](https://just.systems/), Helm 4.3.3, and the pinned Chromium
browser described below. Before committing or pushing changes to application
code or tests, run the full CI suite from the repository root.

```bash
just ci
```

GitHub Actions runs static checks, frontend tests, and one group of backend
tests in a job that runs alongside the topology and report backend tests.
The two pytest groups use complementary filters. Two more jobs run the
full-stack Playwright spec and all remaining browser tests with independent
servers. The required **Build and test** check passes when all four jobs
succeed. `just ci` runs the full suites locally without filters.

While iterating, run the individual parts with `just check` for static checks,
`just test` for the backend and frontend test suites, and `just e2e` for the
browser suite. `just check` also runs strict Helm lint and rendered configuration
tests through `just chart-check`. These checks do not contact a Kubernetes cluster.

After building a production image, `just image-smoke` uses its default command
in two fresh containers: upload-only and read-only static captures, both in
unauthenticated `none` mode. One focused smoke checks readiness, all bundled UI
assets (including ELK workers), installed dependency/OpenAPI metadata, real SDK
uploads and SCC/cycle jobs, basic owner isolation, and result-file cleanup.
It also verifies UID/GID 10001, one ASGI worker, and writable temporary storage.

The containers run offline with read-only roots and bounded writable `/tmp`.
Only the smoke driver, dependency metadata, and synthetic captures are mounted;
application source is not mounted. Authentication, capacity/limits, and restart
behavior retain their comprehensive coverage in the existing `just ci` suites.
Run the image checks with:

```bash
just image-build
just image-smoke
```

The individual backend and frontend commands remain available when needed:

```bash
cd backend
uv run ruff check src
uv run ruff format --check src
uv run mypy src
uv run pytest

cd ../frontend
pnpm build
pnpm lint
pnpm test
```

`just ci` also builds the production frontend and runs the pinned Chromium
acceptance journeys, including separate `none`, `oidc`, and `basic` deployments.
Authenticated journeys use local HTTPS test origins and a deterministic
loopback provider; no enterprise identity service or internet access is needed.
Test-only controls are not part of the application wheel. The
[Playwright configuration](../frontend/playwright.e2e.config.ts) defines the
three projects. Install the pinned browser after `pnpm install`:

```bash
cd frontend
pnpm exec playwright install chromium
```

Performance budgets are deliberate release gates rather than part of every
unit-test run. `just benchmark-backend` runs the server-side medians;
`just benchmark-layout-container` runs the canonical four-CPU, 8-GiB browser
environment and requires Docker.

### Reproducible local image builds

The image uses the standard `backend/pyproject.toml` and `backend/uv.lock` for
exact published dependency versions and distribution hashes, including the SDK.
The optional `build` dependency group locks Hatchling and its dependencies;
the image installs that group only while building the application wheel and
omits the `dev` group. No duplicate production project or lock is needed.
Frontend installation uses its frozen pnpm lock. Node and Python base images
are pinned by digest. Docker and CI use uv 0.14.0, with a digest pin in Docker.

`just check` starts with uv's native lock check. After intentionally changing
dependencies, refresh the shared lock explicitly and review the diff:

```bash
uv lock --project backend
just backend-lock-check
just image-build
just image-smoke
```

Image builds use `uv sync --locked`, so stale requirements/locks, unavailable
locked wheels, or artifact hash mismatches fail rather than silently upgrading
packages. The builder installs
locked build tools, builds the application wheel without a second build-tool
resolution, and removes build tools before copying the installed environment
into the final image. No runtime installer or repository source is required.

To build Python wheel/source artifacts with those same locked build tools:

```bash
cd backend
uv sync --locked --group build
uv build --no-build-isolation
```

`just image-build` adds OCI source, application version, commit revision, build
time, and description labels. A dirty checkout marks the revision `-dirty`.
Direct `docker build` also works; supply `VERSION`, `REVISION`, and `CREATED`
build arguments to record release metadata (`VERSION` must match the installed
backend). Without those arguments the revision is `unknown` and creation time
is empty. No image is pushed by these commands.

The production-specific `Dockerfile.dockerignore` permits only required source
and build configuration. The backend wheel contains an empty static manifest;
mount operator captures read-only or package them in a private derived image.
For either deployment, set `RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR` to the
directory containing the [capture manifest and exports](docker.md#read-only-static-captures).
The final image contains the compiled frontend and installed backend, runs as
UID/GID `10001:10001`, and starts exactly one ASGI worker. The separate
benchmark Dockerfile retains its
required frontend/test tooling and generated topology fixture through
`benchmarks/browser.Dockerfile.dockerignore`. The root `.dockerignore` excludes
everything as a fallback. Both Docker builds use pnpm `12.30.1` and copy
`frontend/pnpm-workspace.yaml` before installing from the frozen lockfile.
The benchmark image also copies the production build's pinned Node.js 24
binary so the browser image's bundled Node version cannot change it.

These controls make dependency selection and base images repeatable. Build
timestamps, architecture, and OCI attestations can still change image digests;
this is not a promise of byte-for-byte identical images.

CI builds and smoke-tests `linux/amd64` and `linux/arm64` on separate
[native GitHub runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners),
using the same `just image-build` and `just image-smoke` commands. These jobs
run on pull requests, pushes to `main`, and manual CI runs alongside the
existing whole-repository `just ci` gate. They use read-only repository
permissions, no registry login, and no shared build cache.

### GitHub Actions

`.github/workflows/ci.yml` runs `just ci` on pull requests, pushes to `main`,
and manual dispatch. It installs Python from `backend/.python-version`, Node.js
24, and the lockfile-pinned Chromium, then builds the backend wheel/source
distribution and retains them alongside the production frontend bundle.
It also builds and smoke-tests both container architectures. The separate
release benchmarks remain manual release checks.

CI installs the committed backend lock with `uv sync --locked` and never
rewrites it. Its artifact-build step installs the locked `build` group and
builds the wheel/source distribution without resolving build tools again.
The backend and frontend dependency locks are retained with the build outputs.
Browser failure artifacts contain traces/context only, not
the test harness's uv cache. No credentials or enterprise provider are needed.

### Release images on GHCR

The release workflow publishes `linux/amd64` and `linux/arm64` images to
Docker Hub and `ghcr.io/brianmori/rabbitmq-topology-analyzer`.

`.github/workflows/publish.yml` accepts `vMAJOR.MINOR.PATCH` and
`vMAJOR.MINOR.PATCH-(alpha|beta|rc).N`. It first checks backend/frontend package,
installed backend, OpenAPI, and Helm `appVersion`, then calls the complete CI workflow,
including both native container smokes. Once those checks pass, the publishing job
waits for approval from a required reviewer on the `release` environment before
logging in to either registry.

In GitHub **Settings → Environments**, configure `release` with the release
owner as a required reviewer and allow deployments from `v*` tags. GitHub reads
the reviewer rule from the environment settings.

Set `DOCKERHUB_IMAGE` as an Actions variable with the Docker Hub image name and
`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` as Actions secrets. The publishing job
uses the token after approval.

| Git tag | Application versions | Published image tags |
|---|---|---|
| `v0.4.0` | Backend/frontend `0.4.0` | `0.4.0`, `sha-COMMIT`, `latest` |
| `v0.4.0-rc.1` | Backend `0.4.0rc1`, frontend `0.4.0-rc.1` | `0.4.0-rc.1`, `sha-COMMIT` |

Prepare the metadata for a proposed tag from the repository root:

```bash
just release-prepare v0.4.0
```

The command updates the backend package and its lock entry, frontend version,
Helm `appVersion`, and Docker build default. It runs `release-check`, which
verifies the installed backend and OpenAPI version too. Review and commit
the changes before tagging that commit.
Use `just release-check TAG` to verify an existing candidate.

`COMMIT` is the full commit SHA. Push an unused version tag to start release
validation. After CI passes, open the workflow run, select **Review deployments**,
and approve the `release` environment to publish. Prereleases publish version and
SHA tags. Releases without an alpha, beta, or rc suffix also update `latest`.

The workflow summary records version, commit-SHA, and digest references. Use
`ghcr.io/brianmori/rabbitmq-topology-analyzer@sha256:DIGEST` with the actual
digest from that summary to pin the exact image. A SHA tag identifies the source
commit; rebuilding can change the digest because timestamps and attestations
are included.

The publisher rebuilds the validated commit using Buildx, with arm64 build
emulation on the amd64 publishing runner. Acceptance tests execute natively on
both architectures before publication. The final OCI index includes source,
version, revision, creation, and description metadata plus
[BuildKit provenance and an SPDX SBOM](https://docs.docker.com/build/ci/github-actions/attestations/).
These attestations are unsigned build records, not a vulnerability scan. The
image SBOM covers installed packages; the frozen frontend lock remains the
dependency reference for bundled browser code. Builds do not restore or export
a shared registry/GitHub build cache.

For anonymous public pulls, a maintainer must check GHCR **Package settings**
after the first approved publication: connect this repository, grant it write
access under **Manage Actions access** if necessary, and explicitly set package
visibility to **Public**. A public repository does not by itself make the
container package public. If the package already exists, grant repository
Actions access before attempting publication. Repository/organization policy must allow the
publishing job's `packages: write` permission. Verify a pull with an empty
Docker credential configuration after changing visibility. See
[GitHub's container registry permissions](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
