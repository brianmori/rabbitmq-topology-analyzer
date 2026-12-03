# RabbitMQ Topology Analyzer

**See where messages can go, find routing gaps, and review what changed
between RabbitMQ captures.** A definitions export opens an interactive map
of exchanges, queues, shovels, and their routes across virtual hosts.
All analysis runs on captured configuration, offline from the broker.

[Run with Docker](#run-with-docker) · [Authentication, authorization, and logging](#authentication-authorization-and-logging) ·
[Deploy on Kubernetes](charts/rabbitmq-topology-analyzer/README.md#install) ·
[Changelog](CHANGELOG.md)

![RabbitMQ topology workbench showing exchanges, queues, and a shovel route between virtual hosts](https://github.com/user-attachments/assets/4668ea03-0bb8-4e39-ba4d-48c1f43b6066)

*Follow the `forward-orders` shovel from `storefront` to the `fulfillment.in`
exchange in this sample order-processing topology.*

- **Trace a route.** Follow bindings, dead-letter routes, and shovel hops to see
  where a publication can go.
- **Compare captures.** Find changed declarations, bindings, and policy
  selections. Check whether the same publication still has a route to its queue.
- **Model broker loss.** Select captured brokers to see which quorum queues
  would fall below their required majority.

<details>
<summary>See comparison and quorum screenshots</summary>

**Compare captures.** Removing a binding changes the routing verdict for the
`orders.audit` queue.

![Capture comparison showing a removed binding and a routing expectation that changes from satisfied to violated](https://github.com/user-attachments/assets/a9468127-ca7c-4c12-8c65-37825c0233d2)

**Quorum resilience.** Losing two brokers would leave one queue below its
required majority. The other queue has incomplete placement evidence.

![Quorum resilience report showing that a queue falls below the required majority after two brokers are selected for hypothetical loss](https://github.com/user-attachments/assets/1fba8562-44b6-4df5-bd10-628f54a37cfb)

</details>

## Run with Docker

You need Docker and a Bash-compatible terminal. The Linux amd64 and arm64
image includes the web UI and analysis engine and runs on Docker Desktop.
The sample below lets you try it without a RabbitMQ broker or a capture of your own.

Pull the image from [Docker Hub](https://hub.docker.com/r/brianmori/rabbitmq-topology-analyzer).

```bash
IMAGE=brianmori/rabbitmq-topology-analyzer:0.3.0
docker pull "$IMAGE"
```

The `0.3.0` tag selects the release used in this guide. Use `latest` to try
the newest stable release. For repeatable deployments, [pin the image by digest](docs/docker.md#pin-the-image-by-digest).

<details>
<summary>Build the image from source</summary>

Run this from the root of the v0.3.0 checkout.

```bash
IMAGE=rabbitmq-topology-analyzer:0.3.0-local
docker build --tag "$IMAGE" .
```

</details>

Start the container in the same terminal. This example binds to localhost
because anyone who can reach it can upload and analyze captures. For a shared
deployment, choose an [authentication mode](docs/docker.md#authentication-modes).

```bash
docker run --detach --name rabbitmq-topology \
  --publish 127.0.0.1:8000:8000 --cpus 2 --memory 2g \
  --env RABBITMQ_DEPLOYMENT_MODE=production \
  --env RABBITMQ_AUTH_MODE=none \
  --env RABBITMQ_ANALYSIS_WORKERS=1 \
  --env RABBITMQ_ANALYSIS_RESULTS_DIR=/tmp/rabbitmq-topology-analyzer/results \
  --env RABBITMQ_ANALYSIS_RESULTS_MAX_BYTES=268435456 \
  "$IMAGE"
```

### Explore your first capture

1. Open the [sample definitions file](frontend/e2e/fixtures/static/cycle.definitions.json)
   on GitHub and choose **Download raw file**. If you have a checkout, you can
   use that file directly.
2. Open <http://localhost:8000> and choose **Manage captures**. The catalogue
   starts empty. Enter `demo` in **Analysis ID**, choose the JSON file under
   **Definitions export**, then click **Upload capture**. After the upload succeeds,
   click **Close**.
3. Follow the binding from exchange `loop-x` to queue `loop-q`. The queue’s
   dead-letter route points back to `loop-x`. Click **Run cyclic components**.
   The result should read **1 cyclic component found.**

To explore your own cluster, export its cluster-wide definitions as JSON and
upload the file under a new ID. For observed policy selections and quorum
placement, also supply both the queue and exchange observation exports from
the same cluster and capture window. [How to export RabbitMQ definitions](https://www.rabbitmq.com/docs/definitions)

To preload captures for your team, put the dumps in a shared read-only directory
with a `manifest.json`. Give each cluster capture its own manifest entry. Users
can then choose a cluster from the **Capture** menu as soon as the app starts.
[Docker directory layout and two-cluster manifest](docs/docker.md#read-only-static-captures) ·
[Kubernetes volume setup](charts/rabbitmq-topology-analyzer/README.md#preload-static-captures)

When you finish, stop and remove the container. Restarting clears uploads
and analysis results.

```bash
docker stop rabbitmq-topology
docker rm rabbitmq-topology
```

## Authentication, authorization, and logging

| Guide | Docker | Kubernetes (Helm) |
| --- | --- | --- |
| Authentication | [No auth, HTTP Basic, and OIDC](docs/docker.md#authentication-modes) | [Configure authentication and Secrets](charts/rabbitmq-topology-analyzer/README.md#authentication) |
| Authorization | [Viewer and analyst permissions, capture ownership](docs/docker.md#authorization) | [Assign application roles through Helm-mounted Secrets](charts/rabbitmq-topology-analyzer/README.md#authorization) |
| HTTPS and TLS certificates | [Configure the reverse proxy](docs/docker.md#https-and-authentication-behavior) | [Configure Ingress with a TLS Secret](charts/rabbitmq-topology-analyzer/README.md#ingress-and-tls) |
| Logging | [View container logs and set the log format](docs/docker.md#backend-logging) | [View Pod logs and configure logging](charts/rabbitmq-topology-analyzer/README.md#logging) |

## Deployment and development

- **Docker operators** can mount [read-only captures](docs/docker.md#read-only-static-captures),
  size [workers and storage](docs/docker.md#capacity-writable-storage-and-restart-behavior),
  and [troubleshoot startup or upgrades](docs/docker.md#health-troubleshooting-and-upgrades).
- **Kubernetes operators** can install the repository’s Helm chart. It deploys
  one application pod with a ClusterIP Service and supports Ingress, existing
  authentication Secrets, and a read-only capture volume. [Helm installation and values](charts/rabbitmq-topology-analyzer/README.md#install)
- **Contributors** can [run the development servers and tests](docs/development.md)
  or follow the [maintainer reading path](docs/README.md).

