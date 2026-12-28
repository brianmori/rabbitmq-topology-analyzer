import { useLayoutEffect, useRef, useState } from "react";
import { fetchDeclarationCompatibility } from "../api/topology";
import { REPORT_WAIT_MESSAGE, useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  BindingDurabilityKind,
  DeclarationCompatibilityPage,
  DeclarationCompatibilityRule,
  DeclarationCompatibilitySelection,
  QueueDeclarationStatus,
  TopicBindingCompatibilityStatus,
  TopicBindingFilter,
  TopologyEdge,
  TopologyNode,
  TopologyResponse,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";
import { relationshipEndpointDescription } from "./details";

const QUEUE_RULE = "rabbitmq_4_3_queue_declaration";
const TOPIC_RULE = "topic_binding_wildcard_limit";
const DEFAULT_TARGET_VERSION = "4.4.2";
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
const TOPIC_STATUSES: Record<TopicBindingCompatibilityStatus, string> = {
  within_limit: "Within limit",
  exceeds_limit: "Exceeds limit",
  source_type_unknown: "Source type unknown",
  routing_key_not_captured: "Routing key not captured",
  target_unverified: "Target release unverified",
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
  const [targetInput, setTargetInput] = useState(DEFAULT_TARGET_VERSION);
  const [targetVersion, setTargetVersion] = useState(DEFAULT_TARGET_VERSION);
  const [topicFilter, setTopicFilter] = useState<TopicBindingFilter>("all");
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

  function resetPage() {
    if (request.current) {
      request.current.abort();
      request.current = null;
      onPendingChange(false);
    }
    setOffset(0);
    setPage(null);
    setLoading(false);
    setError(null);
  }

  async function loadPage(nextOffset: number) {
    if (computeRunActive || request.current || isWorkspaceCurrent?.() === false) return;
    const controller = new AbortController();
    const selection: DeclarationCompatibilitySelection = rule === TOPIC_RULE
      ? { rule, targetVersion, filter: topicFilter }
      : { rule };
    request.current = controller;
    onPendingChange(true);
    setOffset(nextOffset);
    setError(null);
    setLoading(true);
    try {
      const result = await fetchDeclarationCompatibility(snapshot, selection, nextOffset, controller.signal);
      if (controller.signal.aborted || isWorkspaceCurrent?.() === false) return;
      if (result.snapshotRevision !== snapshot.snapshotRevision || result.rule !== selection.rule ||
          result.offset !== nextOffset || (result.rule === TOPIC_RULE &&
            (result.targetVersion !== targetVersion || result.filter !== topicFilter))) {
        setError("The compatibility response did not match the requested report.");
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

  useReportOnOpen(opening && !computeRunActive, () => void loadPage(0));

  const queues = rule === QUEUE_RULE;
  const topicPage = page?.rule === TOPIC_RULE ? page : null;
  const pageSize = page?.rule === TOPIC_RULE ? page.pageSize : page?.limit;
  const settingsDisabled = computeRunActive && !loading;
  const rowLabel = queues ? "Queues" : "Bindings";
  const emptyMessage = queues ? "No non-durable classic queues in this capture."
    : topicPage ? (topicPage.bindingsCaptured ? "No matching bindings." : "Bindings were not captured.")
    : "No bindings in this capture.";
  return (
    <section className="routing-evidence" aria-label="Declaration compatibility report">
      <label className="routing-field">
        Compatibility rule
        <select disabled={settingsDisabled} value={rule} onChange={(event) => {
          setRule(event.target.value as DeclarationCompatibilityRule);
          resetPage();
        }}>
          <option value={QUEUE_RULE}>Non-durable classic queues</option>
          <option value="binding_durability">Binding durability</option>
          <option value={TOPIC_RULE}>Topic binding wildcard limit</option>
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
      ) : rule === TOPIC_RULE ? (
        <>
          <p className="muted">
            The target release applies only to this wildcard limit. Other declaration constraints and delivery
            require separate evidence, even when a binding is within the limit.
          </p>
          <form className="report-filters topic-target-form" onSubmit={(event) => {
            event.preventDefault();
            if (settingsDisabled || !targetInput || targetInput === targetVersion) return;
            setTargetVersion(targetInput);
            resetPage();
          }}>
            <label className="routing-field">
              Target RabbitMQ version
              <input required maxLength={64} placeholder={DEFAULT_TARGET_VERSION} value={targetInput}
                autoComplete="off" spellCheck={false} disabled={settingsDisabled}
                onChange={(event) => setTargetInput(event.target.value)} />
            </label>
            <button type="submit" className="secondary-button" aria-disabled={settingsDisabled || targetInput === targetVersion}>
              Apply target
            </button>
            <label className="routing-field">
              Show bindings
              <select value={topicFilter} disabled={settingsDisabled} onChange={(event) => {
                setTopicFilter(event.target.value as TopicBindingFilter);
                resetPage();
              }}>
                <option value="all">All</option>
                <option value="exceeds_limit">Exceeds limit</option>
                <option value="indeterminate">Indeterminate</option>
              </select>
            </label>
          </form>
          {topicPage && <div className="muted">
            <div>Captured broker versions: {topicPage.capturedBrokerVersions.length
              ? topicPage.capturedBrokerVersions.map((version) => version ?? "Withheld").join(", ")
              : "Not captured"}</div>
            <div>Target {topicPage.targetVersion} · {topicPage.targetVerified
              ? (topicPage.limit === null ? "Verified · No wildcard cap" : `Verified · Wildcard limit: ${topicPage.limit}`)
              : "Unverified release"}</div>
          </div>}
        </>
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
            ? emptyMessage
            : `${rowLabel} ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
        )))}
      </p>
      {error && !loading && <div>
        <button type="button" className="secondary-button" disabled={computeRunActive} onClick={() => {
          statusRef.current?.focus();
          void loadPage(offset);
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
            const topic = "hashWildcardCount" in row;
            const routingKey = edge?.data.routingKey;
            return <li key={row.edgeId}>
              <div className="routing-coverage-row">
                <ResourceNavigation label={label} visibility={edgeVisibility(row.edgeId)}
                  onNavigate={() => onNavigateEdge(row.edgeId)} />
                <strong>{topic ? TOPIC_STATUSES[row.status] : BINDING_CLASSIFICATIONS[row.classification]}</strong>
              </div>
              {topic ? <div className="muted">
                Binding key: {routingKey === "" ? "Empty key" : routingKey ??
                  (row.hashWildcardCount === null ? "Not captured" : "Withheld")}
                {` · # wildcards: ${row.hashWildcardCount ?? "Unknown"}`}
                {row.limit !== null && ` · Applicable limit: ${row.limit}`}
              </div> : (
                <div className="muted">Source {durabilityLabel(row.sourceDurable)} · Destination {durabilityLabel(row.targetDurable)}</div>
              )}
            </li>;
          })}
        </ul>
      )}
      {page && pageSize && page.total > pageSize && (
        <div className="trace-membership__pages" aria-label="Compatibility result pages" role="group">
          <button type="button" className="secondary-button" aria-disabled={computeRunActive || page.offset === 0}
            onClick={() => {
              if (page.offset > 0) void loadPage(page.offset - pageSize);
            }}>
            Previous page
          </button>
          <button type="button" className="secondary-button" aria-disabled={computeRunActive || page.offset + pageSize >= page.total}
            onClick={() => {
              if (page.offset + pageSize < page.total) void loadPage(page.offset + pageSize);
            }}>
            Next page
          </button>
        </div>
      )}
    </section>
  );
}
