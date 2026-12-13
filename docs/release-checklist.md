# Application 0.4.0 release checklist

[Maintainer documentation](../docs-internal/README.md) · [Verification history](../docs-internal/history/release-verification.md)

**Audience:** Maintainers and the release owner.

**Candidate:** Application `0.4.0`, published SDK `0.8.0`.

**Status reviewed:** 2026-12-07. The working-tree candidate is prepared on
`release/v0.4.0`. The release owner records the final commit and publication.

The approved [v1 design baseline](../docs-internal/design-spec.md) supplies the
[acceptance criteria](../docs-internal/design/verification.md#19-initial-release-acceptance-criteria).
See the [changelog](../CHANGELOG.md#040---2026-12-07) for the changes since 0.3.0.

## Remaining gates for the final candidate

Record the exact commit and evidence for each gate after verification.

| Gate | Evidence to record | Current state |
|---|---|---|
| Final source and metadata | Identify the candidate commit and run `just ci` and `just release-check v0.4.0` from a clean checkout using the committed locks. | Pending for the committed candidate. |
| Hosted native containers | Record passing `Build and test`, `Container (linux/amd64)`, `Container (linux/arm64)`, and `PR Title Check` for the candidate PR or SHA. Both container jobs build and smoke-test installed images. | Pending. |
| Performance | Run `just benchmark-backend` and `just benchmark-layout-container` on the candidate. Record the environment, fixture, samples, and medians. The browser recipe supplies the canonical four-CPU/8-GiB limits. | Pending for the committed candidate. |
| Dependency and image review | Record the dependency and container security review against the candidate's artifacts. | Pending. |
| Target deployment acceptance | Validate production configuration, capacity and storage limits, ingress and TLS, mounted-file permissions, and the selected authentication provider. | Pending. |
| Publication setup and approval | Confirm Docker Hub settings, GHCR access and visibility, version-tag protection, and the `release` environment reviewer. See the [publication instructions](development.md#release-images-on-ghcr). | Pending. |

## Working-tree verification for 0.4.0

Verified on 2026-12-07 from the `release/v0.4.0` working tree based on
`09e8fd9`, with Python 3.14.10 and published SDK 0.8.0.

| Check | Result |
|---|---|
| `just release-check v0.4.0` | Backend, frontend, installed package, OpenAPI, and Helm `appVersion` agree. |
| `just check` and `just test` | Static checks, 25 Helm tests, 996 backend tests, and 303 frontend tests pass. |
| Chromium acceptance | All 112 tests pass after correcting the Exchange routing coverage resize measurement. The corrected journey also passed three focused runs. |
| Locked Python packaging | Built the 0.4.0 wheel and source distribution. |
| `just image-build` and `just image-smoke` | Native Linux arm64 image builds and passes offline upload-only and static-capture smoke tests. |
| `just benchmark-backend` | Median topology API latency was 14.4 ms, job admission 324.4 ms, and post-transfer upload processing 359.7 ms. All meet their budgets. |
| `just benchmark-layout-container` | Five Chromium benchmark tests pass. Median full layout was 1,709.4 ms, SCC-filtered layout 287.8 ms, and cycle-filtered layout 146.8 ms. All meet their budgets. |

The backend benchmark used one worker on macOS arm64 with 18 logical CPUs and
64 GiB RAM. The browser benchmark used Chromium 158.0.8127.18 on Linux arm64
with a 4-CPU quota and 8 GiB memory limit. The representative fixture contains
50 vhosts, 600 nodes, and 1,200 edges. Each measured phase used five recorded
samples after one warm-up.

## Historical 0.3.0 working-tree verification

Verified on 2026-12-03 from the `release/v0.3.0` working tree based on
`750a56f`, with Python 3.14.10 and published SDK 0.7.0.

| Check | Result |
|---|---|
| `just release-check v0.3.0` | Backend, frontend, installed package, OpenAPI, and Helm `appVersion` agree. |
| `just ci` | Static checks, 25 Helm tests, 963 backend tests, 302 frontend tests, and 104 Chromium tests pass. |
| `just image-build` and `just image-smoke` | Native Linux arm64 image builds and passes offline upload-only and static-capture smoke tests. |
| `just benchmark-backend` | Medians of 12.4 ms for topology API, 247.6 ms for job admission, and 275.8 ms for post-transfer upload processing. All three meet their budgets. |

The backend benchmark used one analysis worker on macOS arm64 with 18 logical
CPUs and 64 GiB RAM. The fixture contains 50 vhosts, 600 nodes, and 1,200 edges.
Each phase records five runs after one warm-up.

## Historical 0.1.0 working-tree verification

The [2026-11-18 release review follow-up](../docs-internal/history/release-verification.md#release-review-follow-up--2026-11-18)
records application `0.1.0` with SDK `0.5.0` on the updated `initial-release`
working tree based on `5e28574`.

| Check | Recorded result and limit |
|---|---|
| `just ci` | Static checks, 25 Helm render checks, 906 backend tests, 272 frontend tests, and 72 Chromium tests pass. The new browser test loads the catalogue and runs both operations over plain HTTP on a private hostname. |
| `just release-check v0.1.0` | Backend, frontend, installed package, OpenAPI, and Helm `appVersion` agree. |
| `just image-build` and `just image-smoke` | Offline upload-only and static-capture smoke tests pass on native Linux arm64 and emulated Linux amd64. |
| Dependency and image scans | OSV reports zero advisories for the locked Linux Python dependencies. Docker Scout reports zero critical and 17 high findings per image. It lists no fixed Bookworm version for the remaining findings. |
| Backend and browser benchmarks | All representative budgets pass, including a 2.50-second median for full-graph layout under the four-CPU and 8-GiB limits. |

## Immutable SDK release gate

The application consumes the exact published `rabbitmq-management-sdk` version
pinned in `backend/pyproject.toml` through `backend/uv.lock`, without a sibling
checkout or local source override.
The dependency tests guard the registry hashes and installed import origin;
the image smoke checks the installed SDK and application distributions against
the lock. The SDK is already published; publishing it again is not a release task.

Use the existing recipes from the repository root:

```bash
just check
just test
just e2e
just release-check v0.4.0
just image-build rabbitmq-topology-analyzer:0.4.0-local
just image-smoke rabbitmq-topology-analyzer:0.4.0-local
just benchmark-backend
just benchmark-layout-container
```

`just ci` combines `check`, `test`, and `e2e`; it does not run the local image
or performance recipes. GitHub's separate container jobs supply native
architecture verification. Prerequisites and browser installation are in the
[development checks guide](development.md#checks), and test scopes are explained in
[maintenance and debugging](../docs-internal/implementation/maintenance-and-debugging.md#choose-the-right-check).
Keep result records tied to the exact source revision, application/SDK versions,
and execution platform. The historical
[SDK 0.4.0 installed-image checks](../docs-internal/history/release-verification.md#current-sdk-040-installed-image-verification--2026-10-18)
include emulated amd64 and do not establish current native amd64 acceptance.

## Publication handoff

After the release candidate has passed pre-publication verification:

1. Validate the proposed `v0.4.0` tag against the candidate commit's metadata.
2. Push the version tag. The [publisher](../.github/workflows/publish.yml)
   validates the tag and reruns release acceptance.
3. After the checks pass, the release owner reviews the commit and CI results
   and approves the `release` environment in the workflow run. A version
   without an alpha/beta/rc suffix, including `v0.4.0`, also updates Docker's
   `latest` tag.
4. Record the published version/SHA tags, multi-platform digest, platforms,
   provenance, and SBOM references from the workflow output.
5. Verify registry visibility and anonymous digest-pinned pulls as described
   in the [operator/release instructions](development.md#release-images-on-ghcr).
6. Add a dated verification/publication record to the history and update this
   page's candidate status with links to the exact evidence.

## Historical evidence

The [release verification history](../docs-internal/history/release-verification.md) preserves
Milestone 6 completion, older source/image/benchmark runs, artifact hashes,
release-workflow iterations, and the
[A01–A38 test coverage table](../docs-internal/history/release-verification.md#preserved-checklist-snapshot). The
[implementation roadmap](../docs-internal/implementation-roadmap.md) supplies milestone context;
[implementation guides](../docs-internal/README.md#recommended-reading-order) explain the code.
Neither replaces the current gates above.
