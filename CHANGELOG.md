# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Check effective quorum delivery limits, delayed retry, consumer acknowledgement
  timeouts, and dead-letter strategy on a captured queue or in Compare captures.
- Inspect captured consumer acknowledgement and disconnected consumer
  timeouts in the Quorum delivery disclosure in Queue limits and stream retention.
- Compare captured initial offset and maximum segment size evidence for shared
  streams, with separate pages for changed inputs, conflicts, and unavailable inputs.
- Inspect stream initial log offsets in Queue limits and stream retention.
  See separate declared and observed arguments, applied status, and conflicts
  for stream initial offsets and segment sizes.
- Compare quorum delivery limits, counting basis, delayed retry, consumer
  timeouts, and effective dead-letter strategy in Effective queue settings.
- Inspect stream segment size at creation in Queue limits and stream
  retention, with applied size status and captured argument or policy evidence.
- Inspect captured shovel acknowledgement timing and per-leg TLS configuration
  in an explicit Topology findings category.
- Expand captured quorum delivery limits, configured and effective retry,
  and dead-letter strategy evidence by queue and virtual host in Queue limits
  and stream retention.
- Accept separately captured RabbitMQ quorum placement defaults in static
  entries and Manage captures. Quorum resilience distinguishes an uncaptured
  default, an explicitly unset default, and a captured tag key.
- Group quorum replicas by offline broker tag observations and model each
  placement-domain loss independently of manual failure scenarios.
- Show the SDK's current RabbitMQ 4.4 placement tag key in expanded Quorum
  resilience rows, with captured sources, selected policy names, and evidence gaps.
- Check captured topic binding keys against an exact target RabbitMQ release
  in Declaration compatibility. Filter bindings that exceed the target's
  wildcard cap or have indeterminate evidence.
- Check which initial queues a captured principal can reach with one publish
  example. Compare reachable queues and inspect routing evidence in private reports.
- Explain offline AMQP publish, consume, and queue bind permissions for a
  captured principal, and compare one example across two private uploads.
- Compare captured quorum placement and one optional shared broker and domain
  loss scenario, with independent Before and After assignments and paged evidence.
- Assign failure domains to captured quorum brokers and model simultaneous
  domain and broker loss with signed majority margins and unmapped evidence.
- Check one queue's selected policies, byte ceiling, and configured dead-letter
  exchange on both captures, with independent verdicts and evidence.
- Compare virtual host queue and connection caps, captured queue counts, and
  signed queue-cap differences in the private Compare captures report.
- Compare captured ordinary grants, topic grants, and management tags in
  the private Compare captures report. Page principal changes and their
  evidence, including literal wildcard transitions, conflicting declarations,
  and missing sections.
- Filter principals by confirmed literal wildcards or conflicting grant
  declarations in Users and permissions. Open a principal's distinct grant
  counts to inspect virtual hosts, topic exchanges, wildcard fields, and
  conflicting candidates for the selected capture.

### Changed

- Rename the RabbitMQ 4.3 compatibility tab to Declaration compatibility.
- Use the published `rabbitmq-management-sdk` 0.11.0 release in existing reports.
  Offline publish permission checks cover RabbitMQ 4.3.9 and 4.4.0 through 4.4.2.
  Snapshot revisions advance to v5 because the SDK can remove false stream
  dead-letter edges from identical captures.
- Show declared and observed stream segment size arguments when both are captured.
- Refresh the backend dependency lock, including Authlib 1.10.0 and HTTPX2 2.18.2.

### Fixed

- Keep capture comparisons readable when quorum consumer timeout defaults are
  unavailable, including comparisons submitted without a quorum scenario.
- Withhold sensitive queue setting evidence before retaining comparisons.
- Recover quorum runs when reload reaches the lookup before admission, and
  restore the validated inputs of failed or cancelled runs without storing
  observation text in the browser's recovery record.
- Verify OIDC ID tokens with Authlib and require refreshed tokens to keep the
  original audience set.
- Preserve a confirmed loss of quorum majority when known failures already
  rule out a majority, even if the exact online margin is unknown.
- Use Authlib for OIDC code exchange, token refresh, and revocation over
  HTTPX2, with strict provider response validation.
- Withhold known captured password hashes repeated in comparison grant text,
  scope grant conflicts to the relevant principal, and keep keyboard focus in
  the report on page retries.
- Upgrade to the published `rabbitmq-management-sdk` 0.9.0 release. Routing
  checks distinguish omitted bindings from an empty section. Dead-letter
  coverage retains known exchanges and destinations when routing keys
  conflict. Queue limits can use observed quorum TTL and expiry when
  definitions omit queue arguments.

### Security

- Update the Python runtime image to 3.14.11, the Node.js build image to
  24.24.0, Authlib to 1.9.12, and CI's Helm to 4.3.3.

## [0.4.0] - 2026-12-07

Inspect captured users, permissions, and vhost caps. Check configured queue
policies, investigate shadowed policies and redundant topic bindings, and
compare effective queue settings across captures.

### Added

- Open Users and permissions on a readable shared or uploaded capture. Search
  captured principals and inspect management tags, ordinary grants by virtual
  host, and topic grants by virtual host and exchange, including in captures
  with no routing resources. Scroll the list and detail independently.
  Principal searches and lookups keep names and search text out of request URLs.
- Open By vhost in Users and permissions to search captured vhosts, page
  ordinary and topic grants, and inspect configured queue and connection caps.
  Follow a grant to its exact principal and return to the selected vhost.
  The report distinguishes omitted grants from zero captured grants and
  blocked caps from unavailable evidence.
- Check policy from a captured queue’s details. Choose policy selection,
  effective byte-limit, or configured dead-letter exchange conditions and
  review the overall verdict and SDK evidence for each condition.
- Find redundant topic bindings in Topology findings. Review the literal key
  and its covering wildcard for the same exchange and destination, then open
  either exact binding in Inspection.
- Open Findings in Policy inventory to review declared dead-letter and alternate
  exchange targets, including missing or undetermined targets. Inspect potential
  priority ties with supported setting differences, eligible resource types, and
  broker-observed selections. Open captured exchange targets in the graph.
- Review full and partial Policy shadowing in Policy inventory Findings, including
  the higher-priority declarations and eligible resource types they cover.
  Catch-all coverage lists broker-observed selections and unavailable selection
  evidence for literal `.*` policies, with links to captured queues and exchanges.
- Page effective queue setting changes in Compare captures. Review Before and
  After values with captured evidence for TTL, expiry, length and byte limits,
  overflow, stream retention, and the configured dead-letter exchange.
  Incomplete comparisons are labeled separately from confirmed changes.

### Changed

- Choose reports from Topology analysis below the graph. Run cyclic components
  beside the report heading and choose RabbitMQ 4.3 compatibility rules from a
  compact selector.
- Search virtual hosts in Exchange routing coverage and Topology findings
  using the same picker as Routing expectation. The picker shows only All
  vhosts until you type, then offers up to 20 matching captured names.
- Fit routing, findings, comparison, and cycle selectors to their choices,
  with compact numeric fields for cycle limits and length filters. Group
  report filters in compact, aligned rows, including the Virtual Host and
  Queue name searches in Queue limits and stream retention.
- Use the published `rabbitmq-management-sdk` 0.8.0 release.

### Fixed

- Treat Ctrl+C in `just dev` as a normal exit and release both ports if a
  development server hangs during shutdown.
- Keep terminal input from suspending the frontend server during `just dev`.
- Keep the full Routing expectation choice readable at laptop widths.
- Separate analysis introductions from the controls that follow them.
- Keep the previous exchange coverage rows visible while filtering so typing
  in the search box keeps its place on the page.
- Keep permission patterns and wildcard labels readable without overlapping
  adjacent grant rows in Users and permissions.

## [0.3.0] - 2026-12-03

Compare captures before and after a RabbitMQ change, inspect the routing
evidence behind each verdict, and model quorum loss on captured broker placement.

### Added

- Compare Before and After captures from the same RabbitMQ cluster. Page
  declaration, binding, and observed policy-selection differences, and check
  how an optional routing expectation changes between captures.
- Review captured quorum replica and leader placement, required majority, and
  reported online loss margins in Quorum resilience. Evaluate simultaneous loss
  of selected brokers, see below-majority and unknown outcomes, and open the
  exact queues in the graph.
- Review RabbitMQ 4.3 declaration compatibility for non-durable classic
  queues and inspect SDK binding durability classifications. Missing
  exclusivity evidence produces an indeterminate verdict, and each finding
  links to its exact queue or binding in the graph.
- Browse regular and operator policies by vhost and name in Policy inventory.
  Review declaration headers, open queues and exchanges with confirmed selections,
  and distinguish observed absence from unavailable evidence.
- Search the Queue limits and stream retention report by vhost and queue name.
  Review effective TTL, expiry, length, bytes, overflow, and stream retention
  with SDK evidence, including what a definitions-only capture establishes.
- Run the paginated Dead-letter coverage report to review each queue’s effective
  exchange, routing key evidence, possible destinations, and unresolved routing.
  Open the queue and captured destinations directly in the graph.
- Review Topology findings for a captured snapshot. Filter missing route
  endpoints, exchange and queue routing gaps, and shovel evidence by category
  or vhost, then inspect the exact resource or relationship in the graph.
- Run Exchange routing coverage for a concrete or unspecified key. Search and
  filter the paginated exchange results by vhost and status, inspect initial
  queue destinations and uncertainty, and open referenced resources in the graph.
- Run up to 20 named checks together from the Routing expectation tab.
  Review each verdict in input order and expand it to inspect destination
  evidence. The batch supports cancellation and reload recovery.
- Search for Message-loop candidates in the Cycles tab to inspect configured
  cycles with a dead-letter or shovel republishing hop. Set a limit across the
  capture, browse the results, and focus the graph on an exact path.
- Inspect Direct references to queues and exchanges, including missing
  endpoints. See each captured binding, dead-letter route, alternate-exchange
  route, and confirmed-local shovel reference by role, and jump to its related
  resource.
- Jump from established and conditional routing destinations to queue details
  on the canvas. Reveal destinations hidden by graph filters or focus, and
  return to the Routing expectation tab to review the verdict.

### Changed

- Use an exchange branching to two queues as the browser tab icon.
- Separate new uploads, replacements, and deletion in Manage captures. New
  uploads reject existing IDs, and deletion requires confirmation that names
  the capture and explains what happens to its retained results.
- Search by partial virtual host name when choosing a routing expectation
  origin, using the same keyboard controls as exchange search.
- Load dead-letter coverage, captured quorum placement, topology findings,
  policy declarations, declaration compatibility, and queue limits when
  their reports open.
- Apply quorum broker-loss selections automatically and restore captured
  placement when the last broker is unchecked.
- Require release-owner approval after CI passes and before publishing container
  images to Docker Hub and GHCR.
- Update the project README with screenshots of the topology workbench,
  capture comparison, and quorum resilience reports.

### Fixed

- Make report controls readable on light backgrounds, including Direct
  references, routing batch actions, and policy observations.
- Retry a catalogue startup failure in place. Make graph selections easier to
  inspect, add keyboard shortcuts to the graph and results, and keep focus
  within evidence reports when loading or paging.
- Use the same single-vhost cycle limit wording in the sidebar and results
  drawer, and prevent policy patterns from overlapping their labels.
- Align the desktop sidebar with the results drawer and give the declaration
  compatibility setting its own line.

## [0.2.0] - 2026-11-29

### Added

- Check whether a publication to a captured exchange reaches, avoids, or is
  limited to selected queues. View the SDK verdict, established and conditional
  destinations, and any unresolved routing evidence in the results drawer.
  Routing checks run offline.
- Trace captured paths upstream, downstream, or in both directions from a
  resource. Set a hop limit and inspect additional incoming relationships on
  individual resources. Jump to path ends and depth cutoffs from a text list.
  Read every traced resource and relationship in the results drawer and jump
  from a resource in the Trace tab to its position on the canvas.
  Changing depth preserves reachable incoming expansions. Traces fit the
  canvas and share bounded worker capacity with other SDK operations.

### Changed

- Use the published RabbitMQ Management SDK 0.7.0 for topology analysis.
- Choose the origin virtual host and search by exchange name when checking a
  routing expectation.

### Fixed

- Align the concrete routing key field with the rest of the routing form.
- Distinguish the unnamed default exchange from literal exchange names and
  require a highlighted routing suggestion before Enter selects it.
- Clear the previous verdict and destination evidence when a new routing check starts.
- Retry a failed topology load to resume a saved analysis run, or switch to another capture.
- Announce uncertainty alongside routing verdicts for screen readers.
- Show other inputs for missing trace endpoints and keep trace failures tied to
  the submitted resource when selection changes. Long names wrap in trace controls.
- Keep the trace viewport steady when exploration filters leave its drawing
  intact. Trace and background analysis requests run one at a time in the
  workbench, and trace errors are announced when they occur.

## [0.1.0] - 2026-11-23

The first release of **RabbitMQ Topology Analyzer** lets you visualize and
analyze captured RabbitMQ configurations offline.

### Added

#### Topology and analysis

- **Captures** — Open a preconfigured capture or upload a private capture for
  your session. You can supply queue and exchange observation exports as a pair.
- **Interactive graph** — Explore resources grouped by vhost, search by name,
  and filter the drawing. Layout runs in a browser worker. Use the keyboard to
  inspect resources and relationships or move between the graph and results.
- **Components and cycles** — Find groups of resources that can reach one
  another and trace individual round trips. Runs are cancellable, cycle results
  are paginated, and searches include all cross-vhost cycles by default. A shared
  limit controls the total single-vhost cycles across the capture.
- **JSON export** — Download the full selected topology as versioned JSON,
  including capture metadata, its snapshot revision, and resources hidden by
  graph filters.
- **Capture validation** — `rabbitmq-management-sdk` 0.5.0 validates captures
  and builds their topology. Invalid replacement uploads leave the existing
  capture and its results available.

#### Authentication and access

- **Authentication modes** — Choose unauthenticated access (`none`), HTTP
  Basic, or OIDC. Basic password verification has a concurrency limit. OIDC
  binds login to the initiating browser and keeps provider credentials on the
  server.
- **Permissions** — Viewers can inspect topologies and run analyses. Analysts
  can also manage their own uploads. Private captures and results are scoped to
  the caller's session.

#### Deployment and operations

- **Helm chart** — Deploy the application with optional Ingress and static
  captures. Reference existing Kubernetes Secrets for Basic or OIDC. The `none`
  mode supports plain HTTP on trusted private hosts.
- **Capacity controls** — Configure analysis worker, queue, and result storage
  limits. Retained analysis results expire automatically.
- **Release tooling** — Prepare application versions from a Git tag, including
  Helm `appVersion`.

> [!NOTE]
> Run one replica with one ASGI worker. Restarting clears private uploads,
> application sessions, jobs, and retained results. Configured static captures
> load again at startup.

[Unreleased]: https://github.com/brianmori/rabbitmq-topology-analyzer/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/brianmori/rabbitmq-topology-analyzer/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/brianmori/rabbitmq-topology-analyzer/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/brianmori/rabbitmq-topology-analyzer/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/brianmori/rabbitmq-topology-analyzer/releases/tag/v0.1.0
