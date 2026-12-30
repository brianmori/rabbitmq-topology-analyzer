import { useLayoutEffect, useRef, useState } from "react";
import { fetchTopologyFindings } from "../api/topology";
import { routingKeyLabel } from "../operations/routing";
import { REPORT_WAIT_MESSAGE, useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  SafeShovelEndpoint,
  ShovelSafetyFinding,
  ShovelTransportKind,
  TopologyEdge,
  TopologyFindingFilters,
  TopologyFindingKind,
  TopologyFindingsPage,
  TopologyNode,
  TopologyResponse,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";
import { VhostFilterPicker } from "./VhostFilterPicker";
import { relationshipEndpointDescription } from "./details";

const FINDING_LABELS: Record<TopologyFindingKind, string> = {
  dangling_edge: "Route with a missing endpoint",
  exchange_without_outgoing_route: "Exchange with no captured outgoing route",
  internal_exchange_without_incoming_route: "Internal exchange with no captured incoming route",
  queue_without_declared_ingress: "Queue without declared ingress",
  shovel_unresolved_vhost: "Shovel with an unresolved endpoint vhost",
  shovel_unconfirmed_endpoint: "Shovel with unconfirmed endpoint locality",
  cross_vhost_shovel: "Cross-vhost shovel (informational)",
  redundant_topic_binding: "Redundant topic binding",
  shovel_safety: "Shovel acknowledgement and transport",
};

const ACK_SOURCE_LABELS: Record<ShovelSafetyFinding["acknowledgement"]["source"], string> = {
  explicit: "Explicit",
  broker_default: "Broker default",
  invalid_value: "Invalid value",
  unknown: "Unknown",
};

const ACK_TIMING_LABELS: Record<ShovelSafetyFinding["acknowledgement"]["timing"], string> = {
  after_destination_confirm: "After destination confirmation",
  after_destination_publish: "After publishing to the destination",
  automatic: "Automatic",
  unknown: "Unknown",
};

const TRANSPORT_LABELS: Record<ShovelTransportKind, string> = {
  local: "Local",
  network_amqp: "Network AMQP (plaintext)",
  network_amqps: "Network AMQPS (TLS)",
  mixed: "Mixed",
  unknown: "Unknown",
};

function ShovelSafetyEvidence({ finding }: { finding: ShovelSafetyFinding }) {
  const { acknowledgement, sourceTransport, destinationTransport } = finding;
  return <dl className="details-list">
    <div>
      <dt>Source acknowledgement</dt>
      <dd>{acknowledgement.mode === "unknown" ? "Unknown" : acknowledgement.mode}</dd>
    </div>
    <div><dt>Acknowledgement evidence</dt><dd>{ACK_SOURCE_LABELS[acknowledgement.source]}</dd></div>
    <div><dt>Acknowledgement timing</dt><dd>{ACK_TIMING_LABELS[acknowledgement.timing]}</dd></div>
    <div><dt>Source transport</dt><dd>{TRANSPORT_LABELS[sourceTransport.kind]}</dd></div>
    <div><dt>Destination transport</dt><dd>{TRANSPORT_LABELS[destinationTransport.kind]}</dd></div>
  </dl>;
}

interface TopologyFindingsProps {
  active: boolean;
  snapshot: TopologyResponse;
  vhosts: ReadonlyArray<string>;
  nodesById: ReadonlyMap<string, TopologyNode>;
  edgesById: ReadonlyMap<string, TopologyEdge>;
  computeRunActive: boolean;
  onPendingChange: (pending: boolean) => void;
  resourceVisibility: (id: string) => ResourceVisibility;
  edgeVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
  onNavigateEdge: (id: string) => void;
  requestErrorMessage: (error: unknown, fallback: string) => string;
  isWorkspaceCurrent?: () => boolean;
}

function endpointEvidence(endpoint: SafeShovelEndpoint | null): string {
  const vhost = endpoint?.vhost == null ? "vhost unresolved" : `vhost ${endpoint.vhost || "(empty)"}`;
  return `${vhost} · ${endpoint?.isConfirmedLocal ? "confirmed local" : "locality unconfirmed"}`;
}

export function TopologyFindings({
  active, snapshot, vhosts, nodesById, edgesById, computeRunActive, onPendingChange,
  resourceVisibility, edgeVisibility, onNavigateResource, onNavigateEdge,
  requestErrorMessage, isWorkspaceCurrent,
}: TopologyFindingsProps) {
  const [filters, setFilters] = useState<TopologyFindingFilters>({ kind: null, vhost: null, offset: 0 });
  const [page, setPage] = useState<TopologyFindingsPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const opening = active && !page && !error && !loading;
  const showShovelNotice = filters.kind === "shovel_safety"
    || (loading && page?.items.some((finding) => finding.kind === "shovel_safety"));

  useLayoutEffect(() => () => {
    if (request.current) {
      request.current.abort();
      request.current = null;
      onPendingChange(false);
    }
  }, [onPendingChange]);

  async function loadPage(next: TopologyFindingFilters) {
    if (computeRunActive || request.current || isWorkspaceCurrent?.() === false) return;
    const controller = new AbortController();
    request.current = controller;
    onPendingChange(true);
    setFilters(next);
    setError(null);
    setLoading(true);
    try {
      const result = await fetchTopologyFindings(snapshot, next, controller.signal);
      if (controller.signal.aborted || isWorkspaceCurrent?.() === false) return;
      if (result.snapshotRevision !== snapshot.snapshotRevision || result.offset !== next.offset) {
        setError("The findings response did not match the selected capture and page.");
        return;
      }
      setPage(result);
    } catch (error) {
      if (controller.signal.aborted || isWorkspaceCurrent?.() === false) return;
      setError(requestErrorMessage(error, "Topology findings could not be loaded."));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
        onPendingChange(false);
      }
    }
  }

  useReportOnOpen(opening && !computeRunActive, () => void loadPage(filters));

  function changeFilters(next: TopologyFindingFilters) {
    if (computeRunActive || request.current) return;
    if (page || error) void loadPage(next);
    else setFilters(next);
  }

  return (
    <section className="routing-evidence" aria-label="Captured topology findings">
      {showShovelNotice && <p className="field-hint">
        TLS describes captured configuration. Peer verification and successful negotiation require separate evidence.
        On-confirm cannot prove exactly-once delivery.
      </p>}
      <div className="report-filters">
        <label className="routing-field">
          Finding category
          <select disabled={computeRunActive && !loading} aria-disabled={loading || undefined}
            value={filters.kind ?? ""} onChange={(event) =>
            changeFilters({ ...filters, kind: event.target.value as TopologyFindingKind || null, offset: 0 })}>
            <option value="">All categories</option>
            {Object.entries(FINDING_LABELS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
          </select>
        </label>
        <VhostFilterPicker label="Finding vhost" vhosts={vhosts} value={filters.vhost} busy={computeRunActive}
          onSelect={(vhost) => {
            if (vhost !== filters.vhost) changeFilters({ ...filters, vhost, offset: 0 });
          }} />
      </div>
      <p ref={statusRef} role="status" tabIndex={-1}
        className={error ? "report-status result-warning" : "report-status"}>
        {loading || opening ? (opening && computeRunActive ? REPORT_WAIT_MESSAGE
          : page?.items.length ? "Updating topology findings… Showing the previous results." : "Loading topology findings…") : (error ?? (page && (
          page.total === 0 ? "No findings match these filters."
            : `Findings ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
        )))}
      </p>
      {error && !loading && <div>
        <button type="button" className="secondary-button" disabled={computeRunActive} onClick={() => {
          statusRef.current?.focus();
          void loadPage(filters);
        }}>
          Retry loading findings
        </button>
      </div>}
      {page && !error && page.items.length > 0 && (
        <ul className="routing-coverage-list" aria-label="Topology findings">
          {page.items.map((finding) => {
            if (finding.kind === "dangling_edge") {
              const edge = edgesById.get(finding.edgeId);
              const label = edge
                ? `${edge.type.replaceAll("_", " ")} ${edge.id} · ${relationshipEndpointDescription(nodesById.get(edge.source))} → ${relationshipEndpointDescription(nodesById.get(edge.target))}`
                : `Relationship ${finding.edgeId}`;
              return <li key={finding.edgeId}>
                <strong>{FINDING_LABELS[finding.kind]}</strong>{" "}
                <ResourceNavigation label={label} visibility={edgeVisibility(finding.edgeId)}
                  onNavigate={() => onNavigateEdge(finding.edgeId)} />
              </li>;
            }
            if (finding.kind === "redundant_topic_binding") {
              const literal = edgesById.get(finding.literalEdgeId);
              const wildcard = edgesById.get(finding.wildcardEdgeId);
              const binding = literal ?? wildcard;
              const source = binding && nodesById.get(binding.source);
              const target = binding && nodesById.get(binding.target);
              return <li key={`${finding.literalEdgeId}/${finding.wildcardEdgeId}`}>
                <strong>{FINDING_LABELS[finding.kind]}</strong>
                <div>
                  {source ? `Topic ${relationshipEndpointDescription(source)}` : "Topic exchange unavailable"}
                  {" → "}{relationshipEndpointDescription(target)}
                </div>
                <div><ResourceNavigation label={`Literal binding ${routingKeyLabel(literal?.data.routingKey ?? null)}`}
                  visibility={edgeVisibility(finding.literalEdgeId)} onNavigate={() => onNavigateEdge(finding.literalEdgeId)} /></div>
                <div><ResourceNavigation label={`Covering wildcard binding ${routingKeyLabel(wildcard?.data.routingKey ?? null)}`}
                  visibility={edgeVisibility(finding.wildcardEdgeId)} onNavigate={() => onNavigateEdge(finding.wildcardEdgeId)} /></div>
              </li>;
            }
            const node = nodesById.get(finding.nodeId);
            return <li key={`${finding.kind}:${finding.nodeId}`}>
              {finding.kind !== "shovel_safety" && <><strong>{FINDING_LABELS[finding.kind]}</strong>{" "}</>}
              <ResourceNavigation label={relationshipEndpointDescription(node)} visibility={resourceVisibility(finding.nodeId)}
                onNavigate={() => onNavigateResource(finding.nodeId)} />
              {finding.kind === "queue_without_declared_ingress" && (
                <div className="muted">The default exchange can still route messages to this queue by name.</div>
              )}
              {finding.kind === "shovel_safety" && <ShovelSafetyEvidence finding={finding} />}
              {finding.kind !== "shovel_safety" && node?.data.kind === "shovel" && <div className="muted">
                Source {endpointEvidence(node.data.source)}. Destination {endpointEvidence(node.data.destination)}.
              </div>}
            </li>;
          })}
        </ul>
      )}
      {page && !error && page.total > page.limit && (
        <div className="trace-membership__pages" aria-label="Findings pages" role="group">
          <button type="button" className="secondary-button" aria-disabled={computeRunActive || page.offset === 0}
            onClick={() => {
              if (page.offset > 0) void loadPage({ ...filters, offset: page.offset - page.limit });
            }}>
            Previous page
          </button>
          <button type="button" className="secondary-button" aria-disabled={computeRunActive || page.offset + page.limit >= page.total}
            onClick={() => {
              if (page.offset + page.limit < page.total) void loadPage({ ...filters, offset: page.offset + page.limit });
            }}>
            Next page
          </button>
        </div>
      )}
    </section>
  );
}
