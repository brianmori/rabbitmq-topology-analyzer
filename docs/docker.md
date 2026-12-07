# Docker deployment and operations

For a first run, follow the [Docker quick start](../README.md#run-with-docker)
to start the container and explore a sample capture. The examples below use
the same `IMAGE` shell variable. Stop any container already using port 8000
before starting another example on that port.

- To preload one or more RabbitMQ clusters, [mount their capture files and manifest](#read-only-static-captures).
- To share the service with a team, [choose an authentication mode](#authentication-modes) and [configure HTTPS](#https-and-authentication-behavior).
- If the page fails to open, [check readiness](#health-troubleshooting-and-upgrades) and [read the container logs](#backend-logging).

## Pin the image by digest

Copy the Docker Hub digest reference from the release workflow summary into
`IMAGE` to deploy the same image on every pull.

```bash
IMAGE=brianmori/rabbitmq-topology-analyzer@sha256:DIGEST
docker pull "$IMAGE"
```

Replace `DIGEST` with the actual 64 hexadecimal characters. Version and SHA
tags identify releases/source; the digest identifies the exact artifact.

## Read-only static captures

Use one manifest entry per capture. For example, a team that operates Payments
and Warehouse can preload both clusters in one analyzer and switch between
their separate graphs using the **Capture** menu.

On the Docker host, arrange the files under a directory such as `./captures`.
Each capture needs a cluster-wide RabbitMQ definitions export. To include
observations, supply **both** the complete queue dump and the complete exchange
dump from that same cluster and capture window. Here Payments has both
observation files and Warehouse has definitions only.

```text
captures/
├── manifest.json
├── payments-prod/
│   ├── definitions.json
│   ├── queues.json
│   └── exchanges.json
└── warehouse-prod/
    └── definitions.json
```

Save this as `./captures/manifest.json`. Give each entry in `analyses` a unique
`analysisId` and a label users will recognize. Each entry’s `clusters` array
must contain exactly one capture. To add a third cluster or a second snapshot
of Payments, add another entry to `analyses`.

```json
{
  "schemaVersion": 1,
  "analyses": [
    {
      "analysisId": "payments-prod",
      "label": "Payments production",
      "clusters": [
        {
          "definitionsPath": "payments-prod/definitions.json",
          "queuesPath": "payments-prod/queues.json",
          "exchangesPath": "payments-prod/exchanges.json"
        }
      ]
    },
    {
      "analysisId": "warehouse-prod",
      "label": "Warehouse production",
      "clusters": [{"definitionsPath": "warehouse-prod/definitions.json"}]
    }
  ]
}
```

Manifest paths are relative to the directory containing `manifest.json` and
must stay inside it. From the parent of `captures/`, mount the **whole
directory** read-only at `/captures` and set `RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR`
to that container path. UID/GID `10001:10001` needs read access to the files
and traversal access to the directories.

```bash
docker run --detach --name rabbitmq-topology-static \
  --publish 127.0.0.1:8000:8000 --cpus 2 --memory 2g \
  --env RABBITMQ_DEPLOYMENT_MODE=production \
  --env RABBITMQ_AUTH_MODE=none \
  --env RABBITMQ_ANALYSIS_WORKERS=1 \
  --env RABBITMQ_ANALYSIS_RESULTS_DIR=/tmp/rabbitmq-topology-analyzer/results \
  --env RABBITMQ_ANALYSIS_RESULTS_MAX_BYTES=268435456 \
  --env RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR=/captures \
  --mount "type=bind,src=$(pwd)/captures,dst=/captures,readonly" \
  "$IMAGE"
```

Open <http://localhost:8000>. Both **Payments production** and **Warehouse
production** should appear in **Capture**. All viewers can explore these
read-only captures, and analysts can still upload private captures.

The app loads only the entries listed in the manifest, once at startup. If
any entry is invalid or a referenced file is unreadable, the entire catalogue
fails to load. Check `docker logs rabbitmq-topology-static` for startup errors.
After updating the files or manifest, run `docker restart rabbitmq-topology-static`
to reload them. Restart also clears session uploads and analysis results.

For shovel locality, the optional `inClusterAmqpHosts` field lists hostnames
that belong to that entry’s cluster. Set it on the cluster object alongside
`definitionsPath`.

The cluster object can also include an optional `metadataPath` pointing to a
JSON file with `"schemaVersion": 1` and optional `description` and
`ownerContact` strings. The same relative-path rules apply to that file.
Metadata describes the capture and does not affect topology analysis.

## Mounted files and permissions

The application runs as **UID/GID 10001:10001**. Mount captures and provider
files read-only, with directory traversal and file read permission for that
identity. Keep credential files outside source control. Environment files below
contain settings and file paths, never a password, hash, or client-secret value.
There is no general `_FILE` substitution: only the documented provider file
settings read secrets from files.

The repository ignores local `auth/` and `captures/` directories, environment
files (including `basic.env` and `oidc.env`), private key files, and browser
authentication state. Keep the committed `backend/static/definitions/manifest.json`
empty; place operator captures and their populated manifest in a separate local
directory such as `captures/`. The synthetic test fixtures remain in Git.

For example, on a Linux host where the operator owns `./auth`, assign its group
to the container GID after provisioning the selected provider's files:

```bash
sudo chgrp -R 10001 ./auth
chmod 0750 ./auth
chmod 0640 ./auth/*
docker run --rm --network none \
  --mount "type=bind,src=$(pwd)/auth,dst=/run/secrets/topology,readonly" \
  "$IMAGE" python -c 'from pathlib import Path; files=list(Path("/run/secrets/topology").iterdir()); assert files; [p.read_bytes() for p in files]; print("Provider files readable as UID 10001")'
```

Use equivalent ACLs/secret-manager permissions on other hosts; Docker Desktop
may map bind-mount ownership differently. Apply the same read/traverse rule to
captures without making their contents world-readable. Verify access using the
image on the target host. Configuration, captures, and provider files are read
at startup; replacing a file requires restarting the sole application process.

## Authentication modes

Set `RABBITMQ_AUTH_MODE` explicitly in production. Each deployment uses one mode.

- **No authentication (`none`).** Anyone who can reach the service has analyst
  access. The [Docker quick start](../README.md#run-with-docker) binds to localhost.
- **[HTTP Basic (`basic`)](#http-basic-example).** The browser prompts for
  credentials. A mounted users file supplies Argon2id password hashes and roles.
- **[OpenID Connect (`oidc`)](#oidc-example).** Users sign in through your
  identity provider. The application maps an ID-token claim to roles and keeps
  provider tokens on the server.

Basic and OIDC deployments require [HTTPS in production](#https-and-authentication-behavior).

## Authorization

The analyzer enforces two application roles.

| Role | What it allows |
| --- | --- |
| `viewer` | Inspect and export accessible topologies. Read Users and permissions on shared static and same-session private captures. Start analyses, read their results, and cancel runs started in the same session. |
| `analyst` | All viewer actions, plus uploading, replacing, and deleting the session’s captures. Submit two captures for comparison and read the resulting private report. |

Mount a static capture when everyone with viewer access should see it.
Static captures are read-only. Uploads, analysis runs, and comparison reports
are private to the session that created them, including when the same user
signs in from another browser.

With [Basic](#http-basic-example), assign `viewer` or `analyst` in each
user’s `roles` array in `users.json`. With [OIDC](#oidc-example), map values
from the configured ID-token claim to roles in `role-mapping.json`. A user
who signs in without a matching role has no topology access. With `none`,
every caller has the analyst role and session ownership still applies.

## HTTP Basic example

Select Basic alone. Generate `./auth/users.json` interactively using the image;
the password stays out of command arguments, shell history, and environment:

```bash
mkdir -p auth
docker run --rm -it --network none --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$(pwd)/auth,dst=/provision" \
  "$IMAGE" python -c '
import getpass, json, os
from pathlib import Path
from argon2 import PasswordHasher, Type
password = getpass.getpass("New password for alice: ")
if not password or password != getpass.getpass("Repeat password: "):
    raise SystemExit("Passwords must be non-empty and match")
hasher = PasswordHasher(time_cost=3, memory_cost=65536, parallelism=1,
                        salt_len=16, hash_len=32, type=Type.ID)
os.umask(0o077)
Path("/provision/users.json").write_text(json.dumps({"schemaVersion": 1,
    "users": [{"username": "alice", "passwordHashes": [hasher.hash(password)],
               "roles": ["analyst"]}]}) + "\n")
'
```

This provisions one analyst and replaces an existing `users.json`. Apply the
[file permissions above](#mounted-files-and-permissions). Save `basic.env`:

```dotenv
RABBITMQ_DEPLOYMENT_MODE=production
RABBITMQ_AUTH_MODE=basic
RABBITMQ_PUBLIC_ORIGIN=https://topology.example.com
RABBITMQ_ANALYSIS_WORKERS=1
RABBITMQ_ANALYSIS_RESULTS_DIR=/tmp/rabbitmq-topology-analyzer/results
RABBITMQ_ANALYSIS_RESULTS_MAX_BYTES=268435456
RABBITMQ_BASIC_USERS_FILE=/run/secrets/topology/users.json
RABBITMQ_BASIC_VERIFICATION_LIMIT=2
```

```bash
docker run --detach --name rabbitmq-topology-basic \
  --publish 127.0.0.1:8000:8000 --cpus 2 --memory 2g \
  --env-file ./basic.env \
  --mount "type=bind,src=$(pwd)/auth,dst=/run/secrets/topology,readonly" \
  "$IMAGE"
```

Serve it through the [HTTPS proxy below](#https-and-authentication-behavior),
then open `https://topology.example.com`. The browser provides the native Basic
challenge; the application has no password form. Use `roles:["viewer"]` for
read/analysis access without upload management. Usernames are case-sensitive
ASCII matching `[A-Za-z0-9][A-Za-z0-9._@-]{0,127}`.

The file schema is exactly `schemaVersion:1` and a `users` array with
`username`, `passwordHashes`, and `roles`. Unknown fields, duplicate users or
roles, and invalid hashes fail startup. Argon2id v19 hashes require at least
64 MiB memory, three iterations, one lane, 16 salt bytes, and 32 output bytes.
For rotation, provision a new hash securely, put it first in `passwordHashes`,
optionally retain the previous hash for an overlap period, and recreate the
container. Remove the old hash and recreate again to end overlap. Files are
never rewritten or automatically rehashed by the application.

`RABBITMQ_BASIC_VERIFICATION_LIMIT=2` admits two concurrent verifications,
including unknown-user checks and overlap hashes. Saturation returns retryable
`503`, with no waiting queue. Size this against hash memory/cost; it is not
brute-force rate limiting. Logout removes this browser owner's uploads/jobs
and requests browser cache/storage cleanup. Browsers may retain and immediately
resend Basic credentials; logout cannot revoke a password. Password rotation
and removal from the verifier file require a restart.

## OIDC example

Select OIDC alone and register a confidential web client with your provider:
Authorization Code with PKCE S256, `client_secret_basic`, and refresh-token
support for `openid offline_access`. Register the exact callback
`https://topology.example.com/api/auth/oidc/callback`. Discovery/JWKS must be
reachable by the container with trusted HTTPS certificates.

Provision one UTF-8 client secret at `./auth/client-secret` using your secret
manager (one non-empty line, optional final newline). Save
`./auth/role-mapping.json` and apply the file permissions above:

```json
{
  "schemaVersion": 1,
  "values": {
    "rabbitmq-topology-viewers": ["viewer"],
    "rabbitmq-topology-analysts": ["analyst"]
  }
}
```

Save `oidc.env`, replacing the origin, issuer, and client ID with your actual
registration. The issuer must match the discovery document exactly:

```dotenv
RABBITMQ_DEPLOYMENT_MODE=production
RABBITMQ_AUTH_MODE=oidc
RABBITMQ_PUBLIC_ORIGIN=https://topology.example.com
RABBITMQ_ANALYSIS_WORKERS=1
RABBITMQ_ANALYSIS_RESULTS_DIR=/tmp/rabbitmq-topology-analyzer/results
RABBITMQ_ANALYSIS_RESULTS_MAX_BYTES=268435456
RABBITMQ_OIDC_ISSUER=https://identity.example.com
RABBITMQ_OIDC_CLIENT_ID=rabbitmq-topology-analyzer
RABBITMQ_OIDC_CLIENT_SECRET_FILE=/run/secrets/topology/client-secret
RABBITMQ_OIDC_REDIRECT_URI=https://topology.example.com/api/auth/oidc/callback
RABBITMQ_OIDC_ROLE_CLAIM=groups
RABBITMQ_OIDC_ROLE_MAPPING_FILE=/run/secrets/topology/role-mapping.json
```

```bash
docker run --detach --name rabbitmq-topology-oidc \
  --publish 127.0.0.1:8000:8000 --cpus 2 --memory 2g \
  --env-file ./oidc.env \
  --env UVICORN_ACCESS_LOG=false \
  --mount "type=bind,src=$(pwd)/auth,dst=/run/secrets/topology,readonly" \
  "$IMAGE"
```

Open the HTTPS public origin through your proxy. Configure the provider to emit
the selected top-level ID-token claim as a string or array of strings. Matching
mapping entries grant their combined roles; `analyst` includes `viewer`.
Missing/unmapped claims grant no product access. Nested claims and access-token
role mapping are unsupported. Client-secret or mapping rotation requires file
replacement and container recreation. OIDC is never combined with Basic as a
fallback.

## HTTPS and authentication behavior

Configure the server certificate and its matching private key on the reverse
proxy. Serve the UI and `/api/*` at the HTTPS origin set in
`RABBITMQ_PUBLIC_ORIGIN`. Forward requests to `127.0.0.1:8000` on the
Docker host; for a containerized proxy, use a private Docker network and the
application's container port instead. The application itself speaks HTTP.
Restrict direct backend access, preserve `Authorization`, cookies, `Origin`,
and CSRF headers, and avoid logging credentials or OIDC callback query strings.
The application reads its trusted public origin from configuration, never
from forwarded headers. No separate frontend API URL is needed.

The configured public origin uses browser serialization: DNS names become
lowercase, IPv6 is compressed and bracketed, default ports (`:443` for HTTPS,
`:80` for development HTTP) are omitted, and nondefault ports remain distinct.
For example, `https://TOPOLOGY.EXAMPLE:443/` becomes `https://topology.example`.
Set and register `RABBITMQ_OIDC_REDIRECT_URI` using that canonical origin plus
`/api/auth/oidc/callback`; startup reports the expected URI if it differs.

OIDC gives the browser an opaque host-only HttpOnly, Secure, SameSite=Lax cookie
at `/`; provider tokens remain on the server. The UI obtains a session CSRF
value from `/api/auth/session` and sends `X-CSRF-Token` plus the exact public
`Origin` on unsafe API requests. The callback instead uses browser-bound state,
nonce, and PKCE; keep its registered URI exact. OIDC logout cleans local state
and attempts advertised token revocation, but does not end the upstream SSO
browser session. A subsequent login may be immediate.

In none/Basic mode the browser's UUIDv4 `X-Session-Token` scopes private
resources; it is not authentication. Basic uses the verified username as the
other owner component. OIDC ownership comes from the server session and
survives token refresh. Authenticated production requires HTTPS; loopback HTTP
and insecure OIDC cookies are permitted only by the explicit development
exception. See the [runtime configuration reference](#runtime-configuration-reference)
for provider settings and defaults.

## Runtime configuration reference

These settings come from the actual startup loaders. **All settings and mounted
configuration changes require a process restart/container recreation** (the
frontend path is read when the app imports). No hot reload or persistent
session migration is provided. Numeric intervals below are inclusive; `>0`
means a positive integer with no additional application upper bound. Defaults
are loader defaults unless an image default is explicitly stated.

| Variable | Purpose and default | Range / required mode / file handling |
|---|---|---|
| `RABBITMQ_DEPLOYMENT_MODE` | Startup profile; `development` | `development` or `production`; set production for deployment |
| `RABBITMQ_AUTH_MODE` | Credential provider; `none` in development | Exactly `none`, `oidc`, or `basic`; explicit in production |
| `RABBITMQ_PUBLIC_ORIGIN` | Trusted browser origin; no default | Required for Basic/OIDC; HTTPS in production, no path/query/credentials; ignored in none |
| `RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR` | Static manifest/captures; application-root `static/definitions` | All modes; directory readable by UID 10001; image default contains an empty manifest |
| `RABBITMQ_FRONTEND_DIST_DIR` | Compiled UI directory; unset in source runs, image `/app/frontend` | All modes; readable directory containing `index.html`; keep image default |
| `RABBITMQ_CAPTURE_MAX_UPLOAD_BYTES` | Aggregate uploaded capture-file bytes; `52428800` (50 MiB) | `>0` bytes; all modes; excludes multipart overhead |
| `RABBITMQ_SESSION_ANALYSIS_LIMIT` | Retained uploads per owner; `5` | `>0` analyses; all modes; replacement does not add a slot |
| `RABBITMQ_SESSION_ANALYSIS_GLOBAL_LIMIT` | Retained uploads across the process; `25` | `>0` analyses; all modes; excludes static sources and runs |
| `RABBITMQ_SESSION_TOPOLOGY_TTL_SECONDS` | Sliding upload idle retention; `28800` (8 h) | `>0` seconds; all modes; active jobs pin their topology |
| `RABBITMQ_ANALYSIS_WORKERS` | Shared SDK compute/parser capacity; `os.process_cpu_count() or 1` | `>0` child processes; explicit in production; distinct from the single ASGI worker |
| `RABBITMQ_ANALYSIS_QUEUE_CAPACITY` | Global waiting analysis jobs; worker count | `>=0` jobs; all modes; upload parsers never queue |
| `RABBITMQ_ANALYSIS_HEARTBEAT_TTL_SECONDS` | Active-job polling lease; `120` | `>0` seconds; all modes; missed lease cancels work |
| `RABBITMQ_ANALYSIS_RESULT_TTL_SECONDS` | Sliding terminal-run idle retention; `14400` (4 h) | `1..14400` seconds; all modes |
| `RABBITMQ_ANALYSIS_RESULTS_DIR` | Ephemeral result files; temporary directory + `rabbitmq-topology-analyzer/results` | All modes; explicit absolute path in production; UID 10001 needs create/write/delete access |
| `RABBITMQ_ANALYSIS_RESULTS_MAX_BYTES` | Temporary + committed result quota; `1073741824` (1 GiB) locally | `>0` bytes; explicit in production; set below outer disk limits |

Basic-only settings (leave every `RABBITMQ_OIDC_*` setting absent):

| Variable | Purpose and default | Range / required mode / file handling |
|---|---|---|
| `RABBITMQ_BASIC_USERS_FILE` | Verifier JSON file; no default | Required in Basic; mounted UTF-8 strict JSON, absolute production path, readable secret |
| `RABBITMQ_BASIC_REALM` | Challenge realm; `RabbitMQ Topology Analyzer` | Basic only; non-blank printable ASCII, no quotes or backslashes |
| `RABBITMQ_BASIC_VERIFICATION_LIMIT` | Concurrent Argon2 verifications; `2` | Basic only; `>0` checks, no authentication queue |

OIDC-only settings (leave every `RABBITMQ_BASIC_*` setting absent):

| Variable | Purpose and default | Range / required mode / file handling |
|---|---|---|
| `RABBITMQ_OIDC_ISSUER` | Exact trusted issuer; no default | Required; HTTPS in production, no credentials/query/fragment |
| `RABBITMQ_OIDC_DISCOVERY_URL` | Discovery document; issuer without trailing `/` + `/.well-known/openid-configuration` | Optional HTTPS URL; query allowed |
| `RABBITMQ_OIDC_CLIENT_ID` | Confidential client ID; no default | Required non-blank string |
| `RABBITMQ_OIDC_CLIENT_SECRET_FILE` | Client-secret file; no default | Required absolute production path; readable UTF-8 secret, one non-empty line; one final line ending ignored |
| `RABBITMQ_OIDC_REDIRECT_URI` | Registered callback; no default | Required exact public origin + `/api/auth/oidc/callback` |
| `RABBITMQ_OIDC_SCOPES` | Requested scopes; `openid offline_access` | Unique space-separated values; both defaults required; extra provider scopes allowed |
| `RABBITMQ_OIDC_ROLE_CLAIM` | Top-level ID-token role claim; no default | Required non-blank claim name |
| `RABBITMQ_OIDC_ROLE_MAPPING_FILE` | Claim-to-role mapping JSON; no default | Required absolute production path; readable strict UTF-8 JSON |
| `RABBITMQ_OIDC_ACCEPTED_ALGORITHMS` | ID-token algorithms; `RS256` | Unique comma-separated subset of RS256/384/512, PS256/384/512, ES256/384/512 |
| `RABBITMQ_OIDC_CLOCK_SKEW_SECONDS` | Provider time-claim tolerance; `60` | `0..300` seconds |
| `RABBITMQ_OIDC_HTTP_TIMEOUT_SECONDS` | Each provider HTTP request timeout; `5` | `1..30` seconds |
| `RABBITMQ_OIDC_REFRESH_LEEWAY_SECONDS` | Refresh before access-token expiry; `60` | `0..300` seconds |
| `RABBITMQ_OIDC_SESSION_LIFETIME_SECONDS` | Absolute application-session lifetime; `28800` | `300..86400` seconds; refresh/activity never extends it |
| `RABBITMQ_OIDC_SESSION_LIMIT` | Established sessions per process; `1024` | `>0` sessions; full capacity rejects new sessions |
| `RABBITMQ_OIDC_LOGIN_TTL_SECONDS` | Pending login lifetime; `600` | `60..900` seconds |
| `RABBITMQ_OIDC_LOGIN_LIMIT` | Pending login capacity; `256` | `>0` transactions |
| `RABBITMQ_OIDC_JWKS_CACHE_SECONDS` | Signing-key cache lifetime; `300` | `30..3600` seconds; unknown key ID forces one reload |
| `RABBITMQ_OIDC_COOKIE_NAME` | Application cookie name; `rabbitmq_topology_session` | Valid cookie token with consistent security prefixes; login-binding cookie derives from it |
| `RABBITMQ_OIDC_COOKIE_SECURE` | Secure cookies; `true` | `true` or `false` (case-insensitive); false only with development loopback HTTP |

All provider-specific settings belong only to the selected mode, including
optional settings; even an empty setting from the other provider fails startup.
Unknown `RABBITMQ_AUTH_*`, `RABBITMQ_OIDC_*`, and `RABBITMQ_BASIC_*` names are
rejected. JSON provider files reject duplicate keys and unknown fields.

## Capacity, writable storage, and restart behavior

Run **one replica and exactly one ASGI web worker**, using the image's default
command. Compute children use the separate configured worker pool. Upload SDK
parsing takes an immediately available shared slot or returns `503`; SCC/cycle
jobs may wait up to queue capacity, then reject new starts with `503`. An
owner has at most one active analysis job. Polling keeps its heartbeat alive;
closing the tab eventually cancels abandoned work. Unlimited cycle enumeration
(`maxCycles=0`) can consume substantial worker memory.

The default upload limit is 50 MiB of combined JSON file bytes. The proxy must
also limit the entire multipart body (allow room for multipart overhead),
concurrent uploads, request rates, and request timeouts. There is no application
upload-receiver limit or Basic brute-force rate limiter. Give parsing time after
the upload completes. Set container CPU/memory limits for the web process,
verifier threads, and compute children; individual SDK child memory is not
capped by the app.

Writable paths are the process temporary directory (normally `/tmp`) for upload
spooling/staging and `RABBITMQ_ANALYSIS_RESULTS_DIR` for result/index files.
The examples use disk-backed container-layer storage; arrange outer disk quotas
and monitoring with headroom beyond the application result quota for concurrent
uploads, logs, temporary files, and filesystem overhead. For production, mount
a dedicated private, disk-backed ephemeral result directory owned by UID/GID
10001, with an outer size limit above the application quota. Do not share it
between processes. A read-only container root additionally needs writable
mounts for both paths. A `/tmp` tmpfs works for small local smokes but counts
against memory; it is not the production disk-backed result-storage example.

Results crossing their quota fail only the new run with `result_storage_full`;
unexpired results are not evicted to make room. Direct topology/run access
refreshes the relevant idle TTL; listing the catalogue does not. Deleting or
replacing a topology, expiry, or logout can remove results earlier.
A byte-identical re-upload keeps still-valid results; changed inputs invalidate
them.

**Restart loses all uploads, runs, idempotency state, and OIDC logins**, even
when result files survive on a mounted directory. Startup removes orphaned
results; a volume does not turn them into durable sessions. Static captures
reload from the manifest. Re-upload captures and sign in again after restart.
An OOM killing the web process has the same data-loss behavior.

## Health, troubleshooting, and upgrades

`GET /api/health/ready` returns `{"status":"ready"}` only after startup
configuration, provider discovery/JWKS, and static capture loading succeed.
`GET /api/health/live` returns `{"status":"live"}` when the ASGI process can
respond; `/api/health` is the compatibility `{"status":"ok"}` check.
From the Docker host, wait for the quick-start container to become ready.

```bash
curl --fail --retry 20 --retry-all-errors --retry-delay 1 http://localhost:8000/api/health/ready
```

These checks require no credentials and do not measure free worker capacity.
The image does not install curl or configure a Docker HEALTHCHECK. For an
in-container probe using its installed Python:

```bash
docker exec rabbitmq-topology python -c 'import urllib.request; print(urllib.request.urlopen("http://127.0.0.1:8000/api/health/ready", timeout=5).read().decode())'
docker logs rabbitmq-topology
```

| Symptom | Check |
|---|---|
| Pull denied / image unknown | Check the repository name, tag, and pull permissions in the selected registry. [Docker Hub tags](https://hub.docker.com/r/brianmori/rabbitmq-topology-analyzer/tags) |
| Container exits before readiness | Logs for missing production settings, contradictory provider variables, manifest/SDK validation, unreadable files, unwritable directories, or unreachable OIDC discovery/JWKS |
| `401` | Basic credentials or expired OIDC session; sign in again |
| `403` | Viewer/analyst mapping; for OIDC also exact origin and session CSRF header |
| `404` on an old upload/run | Wrong browser owner, expiry, replacement, or process restart |
| `409` | Active work under this analysis ID, changed revision, or per-owner upload capacity |
| `413` | Aggregate file limit or the proxy's whole-body limit |
| `503` | Worker/queue, global upload, Basic-verifier, or OIDC-session/login capacity; respect `Retry-After` |
| `result_storage_full` / disk errors | Result quota and outer free space; wait for expiry/delete owned captures or size storage appropriately |
| Blank/stale UI or callback failure | Use one origin at `/`, preserve `/api` routing, verify callback registration, refresh after replacing the image |

To upgrade, read [release notes](../CHANGELOG.md), pull a selected version/digest,
stop/remove the old container, and recreate it with the same chosen settings
and read-only mounts. This deliberately discards ephemeral work; keep original
captures outside the container. Rollback similarly recreates the previous
digest. There is no rolling multi-replica upgrade or session migration.
See [capacity, writable storage, and restart behavior](#capacity-writable-storage-and-restart-behavior)
for what to expect after recreating the container.

## Backend logging

Uvicorn and the application write to stdout and stderr. For troubleshooting
with Docker's timestamps, run `docker logs --timestamps --follow <container>`.
Set `UVICORN_LOG_LEVEL` to configure Uvicorn verbosity or
`UVICORN_ACCESS_LOG=false` to disable only HTTP access logs.

For timestamps and logger names in the records themselves, generate a Python
logging configuration from the repository root:

```bash
uv run --project backend --locked python - <<'PY'
import json
from pathlib import Path

from uvicorn.config import LOGGING_CONFIG

LOGGING_CONFIG["root"] = {"handlers": ["default"], "level": "INFO"}
for formatter in LOGGING_CONFIG["formatters"].values():
    formatter["fmt"] = "%(asctime)s [api] %(name)s " + formatter["fmt"]
    formatter["datefmt"] = "%Y-%m-%dT%H:%M:%S%z"

Path("logging.json").write_text(
    json.dumps(LOGGING_CONFIG, indent=2) + "\n",
    encoding="utf-8",
)
PY
```

`root.level` controls application logging separately from Uvicorn. Use
`UVICORN_LOG_CONFIG="$PWD/logging.json" just dev` locally. In Docker, mount the
file read-only, set `UVICORN_LOG_CONFIG` to its path inside the container, and
make it readable by UID `10001`. See [Uvicorn logging settings](https://uvicorn.dev/settings/#logging).
