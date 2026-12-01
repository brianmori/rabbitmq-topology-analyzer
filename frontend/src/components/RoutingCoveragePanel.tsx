import { useLayoutEffect, useState } from "react";
import { ApiError, fetchRoutingCoveragePage } from "../api/topology";
import { ROUTING_UNCERTAINTY_LABELS, routingKeyLabel, routingResourceLabel } from "../operations/routing";
import type { useRoutingRun } from "../operations/useRoutingRun";
import type { RoutingCoverageFilters, RoutingCoveragePage, RoutingCoverageStatus, RoutingResource } from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";
import { RoutingKeyField } from "./RoutingKeyField";

const STATUSES: Record<RoutingCoverageStatus, string> = {
  destination_possible: "Destination possible",
  no_destination: "No destination",
  undetermined: "Undetermined",
};

interface RoutingCoveragePanelProps {
  routingKey: string | null;
  onKeyChange: (value: string | null) => void;
  onStart: () => void;
  computeRunActive: boolean;
  run: ReturnType<typeof useRoutingRun>["coverage"];
  vhosts: ReadonlyArray<string>;
  filters: RoutingCoverageFilters;
  onFiltersChange: (value: RoutingCoverageFilters) => void;
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
  isWorkspaceCurrent?: () => boolean;
  requestErrorMessage: (error: unknown, fallback: string) => string;
}

type CoverageResultsProps = Omit<RoutingCoveragePanelProps,
  "run" | "routingKey" | "onKeyChange" | "onStart" | "computeRunActive"> & {
  run: NonNullable<RoutingCoveragePanelProps["run"]["result"]>;
};

function CoverageResults({ run, vhosts, filters, onFiltersChange, resourceVisibility,
  onNavigateResource, isWorkspaceCurrent, requestErrorMessage }: CoverageResultsProps) {
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{
    filters: RoutingCoverageFilters;
    attempt: number;
    value: { page: RoutingCoveragePage } | { error: string };
  } | null>(null);
  const current = response?.filters === filters && response.attempt === attempt ? response.value : null;
  const page = current && "page" in current ? current.page : null;
  const error = current && "error" in current ? current.error : null;
  // Keep the page controls mounted while the next page loads so keyboard focus stays in place.
  const pager = page ?? (response && "page" in response.value &&
    response.filters.search === filters.search && response.filters.vhost === filters.vhost &&
    response.filters.status === filters.status ? response.value.page : null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && (isWorkspaceCurrent?.() ?? true);
    const timeout = window.setTimeout(() => {
      void fetchRoutingCoveragePage(run.runId, run.snapshotRevision, filters, controller.signal)
        .then((page) => {
          if (!isCurrent()) return;
          if (page.runId !== run.runId || page.snapshotRevision !== run.snapshotRevision ||
            page.routingKey !== run.result.routingKey || page.offset !== filters.offset) {
            throw new ApiError(502, "invalid_routing_coverage_page", "The exchange results did not match the request.", null);
          }
          setResponse({ filters, attempt, value: { page } });
        })
        .catch((error: unknown) => {
          if (!isCurrent()) return;
          const message = requestErrorMessage(error, "The exchange results could not be loaded.");
          setResponse({ filters, attempt, value: { error: message } });
        });
    }, 180);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [run, filters, attempt, isWorkspaceCurrent, requestErrorMessage]);

  function resourceLink(resource: RoutingResource) {
    return <ResourceNavigation label={routingResourceLabel(resource)}
      visibility={resourceVisibility(resource.nodeId)} onNavigate={() => onNavigateResource(resource.nodeId)} />;
  }

  return (
    <section className="routing-evidence" aria-label="Exchange coverage results">
      <dl className="details-list">
        <div><dt>Analyzed routing key</dt><dd>{routingKeyLabel(run.result.routingKey)}</dd></div>
      </dl>
      <div className="routing-fields">
        <label className="routing-field">
          Search exchanges
          <input type="search" value={filters.search} onChange={(event) =>
            onFiltersChange({ ...filters, search: event.target.value, offset: 0 })} />
        </label>
        <label className="routing-field">
          Result vhost
          <select value={filters.vhost === null ? "" : String(vhosts.indexOf(filters.vhost))}
            onChange={(event) => onFiltersChange({ ...filters,
              vhost: event.target.value === "" ? null : vhosts[Number(event.target.value)], offset: 0,
            })}>
            <option value="">All vhosts</option>
            {vhosts.map((vhost, index) => <option key={vhost} value={index}>{vhost || "(empty vhost)"}</option>)}
          </select>
        </label>
        <label className="routing-field">
          Result status
          <select value={filters.status ?? ""} onChange={(event) => onFiltersChange({ ...filters,
            status: event.target.value ? event.target.value as RoutingCoverageStatus : null, offset: 0,
          })}>
            <option value="">All statuses</option>
            {Object.entries(STATUSES).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
          </select>
        </label>
      </div>
      {error && <div className="routing-actions">
        <p role="alert">{error}</p>
        <button type="button" className="secondary-button" onClick={() => setAttempt((value) => value + 1)}>
          Retry loading results
        </button>
      </div>}
      {!current && <p role="status">Loading exchange results…</p>}
      {page && <>
        <p role="status">{page.total === 0 ? "No exchanges match these filters."
          : `Exchanges ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`}</p>
        <ul className="routing-coverage-list" aria-label="Exchange routing evidence">
          {page.items.map(({ exchange, status, destinations, issues }) => (
            <li key={exchange.nodeId}>
              <div className="routing-coverage-row">
                {resourceLink(exchange)}
                <strong>{STATUSES[status]}</strong>
              </div>
              <details>
                <summary>Evidence for {routingResourceLabel(exchange)}</summary>
                <h4>Known initial queue destinations</h4>
                {destinations.length === 0 ? <p>None established</p> : <ul className="routing-destination-list">
                  {destinations.map((queue) => <li key={queue.nodeId}>{resourceLink(queue)}</li>)}
                </ul>}
                {issues.length > 0 && <>
                  <h4>Uncertainty reasons</h4>
                  <ul>
                    {issues.map(({ resource, reason }) => <li key={`${resource.nodeId}:${reason}`}>
                      {ROUTING_UNCERTAINTY_LABELS[reason]} {resourceLink(resource)}
                    </li>)}
                  </ul>
                </>}
              </details>
            </li>
          ))}
        </ul>
      </>}
      {pager && pager.total > pager.limit && <div className="cycle-pagination" aria-label="Exchange result pages">
        <button type="button" className="secondary-button" aria-disabled={!page || page.offset === 0}
          onClick={() => {
            if (page && page.offset > 0) onFiltersChange({ ...filters, offset: page.offset - page.limit });
          }}>
          Previous page
        </button>
        <button type="button" className="secondary-button" aria-disabled={!page || page.offset + page.limit >= page.total}
          onClick={() => {
            if (page && page.offset + page.limit < page.total) onFiltersChange({ ...filters, offset: page.offset + page.limit });
          }}>
          Next page
        </button>
      </div>}
    </section>
  );
}

export function RoutingCoveragePanel({ routingKey, onKeyChange, onStart, run, computeRunActive,
  ...resultsProps }: RoutingCoveragePanelProps) {
  return (
    <section className="routing-panel" aria-labelledby="routing-coverage-heading">
      <h3 id="routing-coverage-heading">Exchange routing coverage</h3>
      <p className="field-hint">Initial queue destinations for the selected routing context, based on the full capture. Delivery depends on the message and broker.</p>
      <form className="routing-form" onSubmit={(event) => {
        event.preventDefault();
        if (!computeRunActive) onStart();
      }}>
        <div className="routing-fields">
          <RoutingKeyField value={routingKey} onChange={onKeyChange} />
        </div>
        <div className="routing-actions">
          <button type="submit" className="primary-button" disabled={computeRunActive}>Run exchange coverage</button>
          {run.canCancel && <button type="button" className="secondary-button" onClick={run.cancel}>
            Cancel exchange coverage
          </button>}
          {run.canRetry && <button type="button" className="secondary-button" onClick={run.retry}>
            Retry exchange coverage request
          </button>}
        </div>
      </form>
      {run.statusText && <p className="operation-status">{run.statusText}</p>}
      {run.result && <CoverageResults key={run.result.runId} run={run.result} {...resultsProps} />}
    </section>
  );
}
