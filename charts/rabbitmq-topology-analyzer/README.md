# RabbitMQ Topology Analyzer Helm chart

This chart installs the combined frontend/API image as one Deployment and one
ClusterIP Service. Ingress and a read-only static-capture PVC are optional.
It creates no Secrets, identity provider, RabbitMQ server, or persistent
application state. Helm 4.3.3 is the version used for chart checks in this repository.

## Install

Run from the repository root after the desired image has been published:

```bash
helm lint --strict charts/rabbitmq-topology-analyzer
helm template topology charts/rabbitmq-topology-analyzer -f /path/to/values.local.yaml
helm upgrade --install topology charts/rabbitmq-topology-analyzer \
  --namespace topology --create-namespace -f /path/to/values.local.yaml
```

The default image is `ghcr.io/brianmori/rabbitmq-topology-analyzer`, tagged with
the `appVersion` from [Chart.yaml](Chart.yaml).
Repository metadata does not mean this image has been published. Override
`image.tag` for another release or set `image.digest: sha256:...` to pin an
exact image; digest takes precedence. Use `imagePullSecrets: [{name: registry-auth}]`
for an existing private-registry pull Secret in the release namespace.

The default `auth.mode: none` grants anonymous analyst access. Use it only
inside a trusted network boundary. Defaults expose only the ClusterIP Service;
Ingress requires an explicit host and controller configuration.

## Authentication

Keep credentials out of values files and Git. Create/manage provider Secrets
outside Helm in the release namespace. Only the selected provider's keys are
projected into a read-only volume, readable by UID/GID 10001. See the
[application guide](https://github.com/brianmori/rabbitmq-topology-analyzer/blob/main/docs/docker.md#http-basic-example) for the users-file and
role-mapping JSON formats, Argon2 requirements, and provider behavior.

Basic values reference an existing Secret containing the `users.json` key:

```yaml
auth:
  mode: basic
  publicOrigin: https://topology.example.com
  existingSecret: topology-basic
```

OIDC values reference a Secret with `client-secret` and `role-mapping.json`:

```yaml
auth:
  mode: oidc
  publicOrigin: https://topology.example.com
  existingSecret: topology-oidc
  oidc:
    issuer: https://identity.example.com/realms/topology
    clientId: topology
    roleClaim: roles
```

Register `https://topology.example.com/api/auth/oidc/callback` at the provider.
The chart derives that URI from `auth.publicOrigin`, lowercasing the host and
removing the default `:443` port. The origin must have no path or trailing slash.
TLS must terminate at the Ingress or another trusted reverse proxy. Preserve
`Origin`, cookies, and the application's CSRF header. OIDC uses secure cookies,
the default `openid offline_access` scopes, and RS256; configure
`auth.oidc.scopes`, `acceptedAlgorithms`, or `discoveryUrl` for your provider.
The application validates provider files/configuration before readiness.

Override `auth.basic.usersKey`, `auth.oidc.clientSecretKey`, and
`auth.oidc.roleMappingKey` if the existing Secret uses different key names.
The chart never reads Secret contents during rendering. After rotating a Secret,
restart the Deployment with `kubectl rollout restart deployment/NAME -n topology`;
provider files are loaded at process startup. ConfigMap changes automatically
change the pod-template checksum and trigger replacement.

## Authorization

Grant `viewer` to people who inspect topologies and run analyses. Grant
`analyst` to those who also need to upload, replace, delete, or compare
captures. Both roles can see shared static captures. Uploads, runs, and
comparison reports belong to the session that created them.

Configure roles in the files mounted from `auth.existingSecret`:

- **Basic:** Set each user’s `roles` in the file selected by `auth.basic.usersKey`.
- **OIDC:** Set `auth.oidc.roleClaim` to the ID-token claim your provider supplies.
  In the file selected by `auth.oidc.roleMappingKey`, map claim values to
  application roles. An unmapped user who signs in has no topology access.

With `auth.mode: none`, every caller has analyst access.
[Application roles and session ownership](https://github.com/brianmori/rabbitmq-topology-analyzer/blob/main/docs/docker.md#authorization)

## Logging

The application and Uvicorn write to stdout and stderr. For the example
release, read them with Kubernetes timestamps:

```bash
kubectl -n topology logs --timestamps --follow \
  deployment/topology-rabbitmq-topology-analyzer -c application
```

For OIDC, set `UVICORN_ACCESS_LOG=false` in the application container and
configure the ingress to omit query strings for `/api/auth/oidc/callback`.
For an existing release using the default format, apply the environment
setting with:

```bash
kubectl -n topology set env deployment/topology-rabbitmq-topology-analyzer \
  --containers=application UVICORN_ACCESS_LOG=false
```

Keep the setting in your Deployment overlay for future Helm upgrades. This
change recreates the Pod. The server and application logs stay available.

### Custom log format

Prepare a Uvicorn `logging.json` on your workstation. The
[backend logging example](https://github.com/brianmori/rabbitmq-topology-analyzer/blob/main/docs/docker.md#backend-logging) generates one
with timestamps and logger names. From the directory containing that file,
create a ConfigMap in the release namespace.

```bash
kubectl -n topology create configmap topology-logging \
  --from-file=logging.json=./logging.json \
  --dry-run=client -o yaml | kubectl -n topology apply -f -
```

Save the following strategic merge patch as `topology-logging-patch.yaml`.
It mounts the ConfigMap read-only and sets the log level to `info`. This OIDC
example also disables HTTP access logs.

```yaml
spec:
  template:
    spec:
      containers:
        - name: application
          env:
            - name: UVICORN_LOG_CONFIG
              value: /etc/topology-logging/logging.json
            - name: UVICORN_LOG_LEVEL
              value: "info"
            - name: UVICORN_ACCESS_LOG
              value: "false"
          volumeMounts:
            - name: logging
              mountPath: /etc/topology-logging
              readOnly: true
      volumes:
        - name: logging
          configMap:
            name: topology-logging
```

Apply the patch to the example release.

```bash
kubectl -n topology patch deployment topology-rabbitmq-topology-analyzer \
  --type=strategic --patch-file topology-logging-patch.yaml
```

Keep the ConfigMap and patch in your deployment configuration and apply the
patch to the Helm-rendered Deployment on future releases. Uvicorn reads the
logging file at startup, so changing this separate ConfigMap requires a
Deployment restart. The chart recreates its single Pod and clears uploads,
running jobs, and sign-ins on replacement. Use your cluster's log collector
for retention across Pod replacements.

## Static captures and Ingress

### Preload static captures

Create and populate a persistent volume claim (PVC) in the release namespace.
Put `manifest.json` at the **root of the volume**, with the definitions and
optional paired queue and exchange dumps in the subdirectories named in the
manifest. One PVC can serve several RabbitMQ clusters. Use a separate manifest
entry for each selectable capture. [Directory layout and two-cluster manifest](https://github.com/brianmori/rabbitmq-topology-analyzer/blob/main/docs/docker.md#read-only-static-captures)

Set the name of your existing claim in the values file used for the Helm install.

```yaml
captures:
  existingClaim: topology-captures
```

The chart mounts the claim read-only at `/captures` and points the analyzer at
that directory. UID/GID 10001 needs to read the files and traverse the
directories. Without a claim, the image starts with an empty static catalogue
and accepts session uploads. After updating the mounted files, restart the
Deployment to reload the catalogue. Pod replacement clears session uploads,
jobs, and results.

### Ingress and TLS

To serve HTTPS through an Ingress controller, provide an existing TLS Secret
in the release namespace containing the certificate for `ingress.host` and
its matching private key. Reference the Secret by name in your values file.

```yaml
ingress:
  enabled: true
  className: your-ingress-class
  host: topology.example.com
  tlsSecretName: topology-tls
  annotations: {} # Controller-specific body/concurrency/buffering settings.
```

Manage TLS outside the chart. Match the externally visible host to
`auth.publicOrigin`. Configure the selected proxy/controller's aggregate upload
body limit above `captures.maxUploadBytes` to allow multipart overhead, bound
concurrent requests, and avoid buffering large uploads ahead of the application's
authentication boundary. The chart does not install or choose an ingress
controller; empty annotations do not enforce these outer limits.

## Capacity and lifecycle

One replica, one ASGI worker, and `Recreate` are fixed. Additional compute
children use `analysis.workers`; there is no replica/autoscaling/command/env
override. Sessions, uploads, jobs, and results belong to one process. Pod
replacement, upgrades, and restarts discard that state and cause downtime;
static files remain on the externally managed PVC. Do not scale this workload
outside Helm.

The [annotated values](values.yaml) list all settings; [the schema](values.schema.json)
rejects unknown settings and invalid types/ranges. The main capacity groups are:

| Values | Purpose/default |
|---|---|
| `analysis.*` | Two compute children, two queued jobs, 120-second heartbeat, four-hour result TTL |
| `captures.*` | 50 MiB aggregate file upload limit; 5 uploads per owner, 25 globally; eight-hour topology TTL |
| `storage.*` | Integer byte quantities for the application quota, two disk-backed `emptyDir` volumes, and container ephemeral-storage request/limit |
| `resources.requests` / `resources.limits` | CPU/memory requests `2`/`2Gi` and limits `4`/`8Gi` |
| `service.port` | ClusterIP HTTP port, default `80`; application listens on `8000` |

Defaults reserve a 4 GiB results volume with a 3,000,000,000-byte application
quota, a 512 MiB temporary volume, and a 5 GiB/8 GiB ephemeral-storage
request/limit. Rendering requires the quota below the results-volume size,
both volumes together below the container limit, and request no greater than
limit. Leave headroom for logs, upload spooling, and filesystem overhead. Resource
requests/limits and admission policies still need review for the target cluster.

## Maintainer verification

`just chart-check` runs strict Helm lint and real-render tests for the defaults,
Basic/OIDC Secret references, static captures, Ingress, image digest overrides,
release isolation, and rejected scale/auth/storage values. It is included in
`just check` and CI; `just deployment-check` remains an alias. No cluster is
contacted by these checks. Validate the rendered resources against your target
cluster's admission policies before installation.

Run `just release-prepare TAG` from the repository root to set the chart's
`appVersion` alongside the other application versions. Chart `version` is
independent and changes when shipping a chart release. The image workflow
publishes container images only.
