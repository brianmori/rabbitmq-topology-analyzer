import { useLayoutEffect, useRef, useState } from "react";
import { fetchDeclarationCompatibility } from "../api/topology";
import { REPORT_WAIT_MESSAGE, useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  BindingDurabilityKind,
  DeclarationCompatibilityPage,
  DeclarationCompatibilityRule,
  QueueDeclarationStatus,
  TopologyEdge,
  TopologyNode,
  TopologyResponse,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";
import { relationshipEndpointDescription } from "./details";

const QUEUE_RULE = "rabbitmq_4_3_queue_declaration";
const QUEUE_STATUSES: Record<QueueDeclarationStatus, string> = {
  rejected_by_default: "Rejected by default",
  not_affected: "Not affected by this rule",
  indeterminate: "Indeterminate",
};
const BINDING_CLASSIFICATIONS: Record<BindingDurabilityKind, string> = {
  fully_durable: "Fully durable",
  semi_durable: "Semi-durable",
  fully_transient: "Fully transient",
  unclassified: "Unclassified",
  unknown: "Unknown",
};

interface DeclarationCompatibilityProps {
  active: boolean;
  snapshot: TopologyResponse;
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

function durabilityLabel(durable: boolean | null): string {
  if (durable === null) return "durability evidence missing";
  return durable ? "durable" : "non-durable";
}

export function DeclarationCompatibility({
  active, snapshot, nodesById, edgesById, computeRunActive, onPendingChange,
  resourceVisibility, edgeVisibility, onNavigateResource, onNavigateEdge,
  requestErrorMessage, isWorkspaceCurrent,
}: DeclarationCompatibilityProps) {
  const [rule, setRule] = useState<DeclarationCompatibilityRule>(QUEUE_RULE);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<DeclarationCompatibilityPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const opening = active && !page && !error && !loading;

  useLayoutEffect(() => () => {
    if (request.current) {
      request.current.abort();
      request.current = null;
      onPendingChange(false);
    }
  }, [onPendingChange]);

  async function loadPage(nextRule: DeclarationCompatibilityRule, nextOffset: number) {
    if (computeRunActive || request.current || isWorkspaceCurrent?.() === false) return;
    const controller = new AbortController();
    request.current = controller;
    onPendingChange(true);
    setOffset(nextOffset);
    setError(null);
    setLoading(true);
    try {
      const result = await fetchDeclarationCompatibility(snapshot, nextRule, nextOffset, controller.signal);
      if (controller.signal.aborted || isWorkspaceCurrent?.() === false) return;
      if (result.snapshotRevision !== snapshot.snapshotRevision || result.rule !== nextRule || result.offset !== nextOffset) {
        setError("The compatibility response did not match the selected capture, rule, and page.");
        return;
      }
      setPage(result);
    } catch (error) {
      if (controller.signal.aborted || isWorkspaceCurrent?.() === false) return;
      setError(requestErrorMessage(error, "Declaration compatibility could not be loaded."));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
        onPendingChange(false);
      }
    }
  }

  useReportOnOpen(opening && !computeRunActive, () => void loadPage(rule, 0));

  const queues = rule === QUEUE_RULE;
  const rowLabel = queues ? "Queues" : "Bindings";
  return (
    <section className="routing-evidence" aria-label="Declaration compatibility report">
      <label className="routing-field">
        Compatibility rule
        <select disabled={computeRunActive} value={rule} onChange={(event) => {
          const next = event.target.value as DeclarationCompatibilityRule;
          setRule(next);
          setOffset(0);
          setPage(null);
          if (page || error) void loadPage(next, 0);
        }}>
          <option value={QUEUE_RULE}>RabbitMQ 4.3 default for non-durable classic queues</option>
          <option value="binding_durability">Binding durability by captured endpoints</option>
        </select>
      </label>
      {queues ? (
        <div className="compatibility-rule-note">
          <p className="muted">
            RabbitMQ 4.3 rejects declarations of non-durable, non-exclusive classic queues by default.
            Each verdict covers this rule alone.
          </p>
          <code>deprecated_features.permit.transient_nonexcl_queues = false</code>
        </div>
      ) : (
        <p className="muted">
          The SDK classifies each captured binding by its source and destination durability.
          These classifications describe the binding and carry no declaration verdict.
        </p>
      )}
      <p ref={statusRef} role="status" tabIndex={-1}
        className={error ? "report-status result-warning" : "report-status"}>
        {loading || opening ? (opening && computeRunActive ? REPORT_WAIT_MESSAGE : "Loading declaration compatibility…") : (error ?? (page && (
          page.total === 0
            ? (queues ? "No non-durable classic queues in this capture." : "No bindings in this capture.")
            : `${rowLabel} ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
        )))}
      </p>
      {error && !loading && <div>
        <button type="button" className="secondary-button" disabled={computeRunActive} onClick={() => {
          statusRef.current?.focus();
          void loadPage(rule, offset);
        }}>
          Retry loading report
        </button>
      </div>}
      {page && !loading && !error && page.items.length > 0 && (
        <ul className="routing-coverage-list" aria-label="Compatibility results">
          {page.items.map((row) => {
            if ("nodeId" in row) {
              const label = relationshipEndpointDescription(nodesById.get(row.nodeId));
              return <li key={row.nodeId}>
                <div className="routing-coverage-row">
                  <ResourceNavigation label={label} visibility={resourceVisibility(row.nodeId)}
                    onNavigate={() => onNavigateResource(row.nodeId)} />
                  <strong>{QUEUE_STATUSES[row.status]}</strong>
                </div>
                <div className="muted">{row.exclusive === null
                  ? "Queue exclusivity evidence is missing."
                  : row.exclusive ? "Exclusive queue." : "Non-exclusive queue."}</div>
              </li>;
            }
            const edge = edgesById.get(row.edgeId);
            const label = edge
              ? `Binding ${row.edgeId} · ${relationshipEndpointDescription(nodesById.get(edge.source))} → ${relationshipEndpointDescription(nodesById.get(edge.target))}`
              : `Binding ${row.edgeId}`;
            return <li key={row.edgeId}>
              <div className="routing-coverage-row">
                <ResourceNavigation label={label} visibility={edgeVisibility(row.edgeId)}
                  onNavigate={() => onNavigateEdge(row.edgeId)} />
                <strong>{BINDING_CLASSIFICATIONS[row.classification]}</strong>
              </div>
              <div className="muted">Source {durabilityLabel(row.sourceDurable)} · Destination {durabilityLabel(row.targetDurable)}</div>
            </li>;
          })}
        </ul>
      )}
      {page && page.total > page.limit && (
        <div className="trace-membership__pages" aria-label="Compatibility result pages" role="group">
          <button type="button" className="secondary-button" aria-disabled={computeRunActive || page.offset === 0}
            onClick={() => {
              if (page.offset > 0) void loadPage(rule, page.offset - page.limit);
            }}>
            Previous page
          </button>
          <button type="button" className="secondary-button" aria-disabled={computeRunActive || page.offset + page.limit >= page.total}
            onClick={() => {
              if (page.offset + page.limit < page.total) void loadPage(rule, page.offset + page.limit);
            }}>
            Next page
          </button>
        </div>
      )}
    </section>
  );
}
