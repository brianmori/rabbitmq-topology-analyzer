import { useLayoutEffect, useState } from "react";
import { ApiError, fetchDeadLetterCoveragePage } from "../api/topology";
import { ROUTING_UNCERTAINTY_LABELS, routingKeyLabel, routingResourceLabel } from "../operations/routing";
import type { useRoutingRun } from "../operations/useRoutingRun";
import type {
  DeadLetterCoveragePage, DeadLetterCoverageRow, DeadLetterCoverageStatus, DeadLetterUncertainty, RoutingResource,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

const STATUS_LABELS: Record<DeadLetterCoverageStatus, string> = {
  no_dlx: "No dead-letter exchange configured",
  missing_exchange: "Dead-letter exchange missing from capture",
  no_destination: "No matching destination",
  destination_possible: "Destination possible",
  undetermined: "Routing undetermined",
  not_applicable: "Inapplicable to stream queues",
};

const UNCERTAINTY_LABELS: Record<DeadLetterUncertainty, string> = {
  ...ROUTING_UNCERTAINTY_LABELS,
  routing_key_not_captured: "Original message routing keys or a binding key are unavailable.",
  unsupported_queue_type: "The SDK could not evaluate this queue type.",
  dlx_route_not_captured: "The capture lacks the effective dead-letter route.",
};

type DeadLetterIssue = DeadLetterCoverageRow["issues"][number];

function isQueueRouteConflict({ resource, reason }: DeadLetterIssue): boolean {
  return reason === "conflicting_routes" && resource.kind === "queue";
}

function issueLabel(row: DeadLetterCoverageRow, issue: DeadLetterIssue): string {
  if (isQueueRouteConflict(issue)) {
    return row.deadLetterExchange
      ? "Captured policy evidence disagrees on the dead-letter routing key."
      : "The capture contains conflicting dead-letter exchange evidence.";
  }
  return UNCERTAINTY_LABELS[issue.reason];
}

function keyEvidence(row: DeadLetterCoverageRow): string {
  if (row.routingKey !== null) return routingKeyLabel(row.routingKey);
  if (row.status === "no_dlx") return "No dead-letter route configured";
  if (row.status === "not_applicable" && !row.deadLetterExchange) return "Inapplicable";
  if (row.deadLetterExchange && row.issues.some(isQueueRouteConflict)) return "Conflicting routing-key evidence";
  if (row.issues.some(({ reason }) => reason === "dlx_route_not_captured") || !row.deadLetterExchange) {
    return "Not captured";
  }
  return "Original message routing keys (no override)";
}

interface DeadLetterCoveragePanelProps {
  run: ReturnType<typeof useRoutingRun>["deadLetter"];
  onStart: () => void;
  computeRunActive: boolean;
  offset: number;
  onOffsetChange: (offset: number) => void;
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
  isWorkspaceCurrent?: () => boolean;
  requestErrorMessage: (error: unknown, fallback: string) => string;
}

type CoverageResultsProps = Omit<DeadLetterCoveragePanelProps, "run"> & {
  run: NonNullable<DeadLetterCoveragePanelProps["run"]["result"]>;
};

function QueueResults({ run, onStart, computeRunActive, offset, onOffsetChange, resourceVisibility,
  onNavigateResource, isWorkspaceCurrent, requestErrorMessage }: CoverageResultsProps) {
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{
    offset: number;
    attempt: number;
    value: { page: DeadLetterCoveragePage } | { error: string; reportUnavailable: boolean };
  } | null>(null);
  const current = response?.offset === offset && response.attempt === attempt ? response.value : null;
  const page = current && "page" in current ? current.page : null;
  const pager = page ?? (response && "page" in response.value ? response.value.page : null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && (isWorkspaceCurrent?.() ?? true);
    void fetchDeadLetterCoveragePage(run.runId, run.snapshotRevision, offset, controller.signal)
      .then((page) => {
        if (!isCurrent()) return;
        if (page.runId !== run.runId || page.snapshotRevision !== run.snapshotRevision ||
          page.offset !== offset || page.total !== run.result.queueCount) {
          throw new ApiError(502, "invalid_dead_letter_coverage_page", "The queue results did not match the request.", null);
        }
        setResponse({ offset, attempt, value: { page } });
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        const message = requestErrorMessage(error, "The queue results could not be loaded.");
        const reportUnavailable = error instanceof ApiError && (error.status === 404 || error.status === 500);
        setResponse({ offset, attempt, value: { error: message, reportUnavailable } });
      });
    return () => controller.abort();
  }, [run, offset, attempt, isWorkspaceCurrent, requestErrorMessage]);

  function resourceLink(resource: RoutingResource) {
    return <ResourceNavigation label={routingResourceLabel(resource)}
      visibility={resourceVisibility(resource.nodeId)} onNavigate={() => onNavigateResource(resource.nodeId)} />;
  }

  return (
    <section className="routing-evidence" aria-label="Dead-letter coverage results">
      {!current && <p role="status">Loading queue results…</p>}
      {current && "error" in current && <div className="routing-actions">
        <p role="alert">{current.error}</p>
        <button type="button" className="secondary-button" disabled={current.reportUnavailable && computeRunActive}
          onClick={current.reportUnavailable ? onStart : () => setAttempt((value) => value + 1)}>
          {current.reportUnavailable ? "Run dead-letter coverage again" : "Retry loading results"}
        </button>
      </div>}
      {page && <>
        <p role="status">{page.total === 0 ? "No captured queues."
          : `Queues ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`}</p>
        <ul className="routing-coverage-list" aria-label="Queue dead-letter evidence">
          {page.items.map((row) => (
            <li key={row.queue.nodeId}>
              <div className="routing-coverage-row">
                {resourceLink(row.queue)}
                <strong>{STATUS_LABELS[row.status]}</strong>
              </div>
              <details>
                <summary>Evidence for {routingResourceLabel(row.queue)}</summary>
                <dl className="details-list">
                  <div><dt>Effective dead-letter exchange</dt>
                    <dd>{row.deadLetterExchange ? resourceLink(row.deadLetterExchange)
                      : row.status === "no_dlx" ? "None configured" : "None identified"}</dd></div>
                  <div><dt>Routing key evidence</dt><dd>{keyEvidence(row)}</dd></div>
                </dl>
                {row.status !== "not_applicable" && row.status !== "no_dlx" && <>
                  <h4>Possible destinations supported by the capture</h4>
                  {row.destinations.length === 0 ? <p>None established</p> : <ul className="routing-destination-list">
                    {row.destinations.map((queue) => <li key={queue.nodeId}>{resourceLink(queue)}</li>)}
                  </ul>}
                </>}
                {row.issues.length > 0 && <>
                  <h4>Uncertainty reasons</h4>
                  <ul>{row.issues.map((issue) => <li key={`${issue.resource.nodeId}:${issue.reason}`}>
                    {issueLabel(row, issue)} {resourceLink(issue.resource)}
                  </li>)}</ul>
                </>}
              </details>
            </li>
          ))}
        </ul>
      </>}
      {pager && pager.total > pager.limit && <div className="cycle-pagination" aria-label="Queue result pages">
        <button type="button" className="secondary-button" aria-disabled={!page || page.offset === 0}
          onClick={() => {
            if (page && page.offset > 0) onOffsetChange(page.offset - page.limit);
          }}>Previous page</button>
        <button type="button" className="secondary-button" aria-disabled={!page || page.offset + page.limit >= page.total}
          onClick={() => {
            if (page && page.offset + page.limit < page.total) onOffsetChange(page.offset + page.limit);
          }}>Next page</button>
      </div>}
    </section>
  );
}

export function DeadLetterCoveragePanel({ run, onStart, computeRunActive, ...resultsProps }: DeadLetterCoveragePanelProps) {
  return (
    <section className="routing-panel" aria-labelledby="dead-letter-coverage-heading">
      <h3 id="dead-letter-coverage-heading">Dead-letter coverage</h3>
      <p className="field-hint">Review effective settings and initial queue destinations in the full capture. Unresolved routing can leave other destinations unknown. Delivery depends on the message and broker.</p>
      <div className="routing-actions">
        {run.statusText && !run.active && !run.result && (
          <button type="button" className="secondary-button" disabled={computeRunActive} onClick={onStart}>Retry dead-letter coverage</button>
        )}
        {run.canCancel && <button type="button" className="secondary-button" onClick={run.cancel}>Cancel dead-letter coverage</button>}
        {run.canRetry && <button type="button" className="secondary-button" onClick={run.retry}>Retry dead-letter coverage request</button>}
      </div>
      <p className="operation-status">
        {run.statusText || (computeRunActive ? "Waiting for the current analysis to finish…" : "Loading dead-letter coverage…")}
      </p>
      {run.result && <QueueResults key={run.result.runId} run={run.result}
        onStart={onStart} computeRunActive={computeRunActive} {...resultsProps} />}
    </section>
  );
}
