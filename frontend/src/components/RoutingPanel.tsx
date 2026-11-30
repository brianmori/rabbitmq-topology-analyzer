import { useId, useMemo } from "react";
import {
  ROUTING_EXPECTATIONS,
  ROUTING_OPEN_BRANCH_MESSAGE,
  ROUTING_UNCERTAINTY_LABELS,
  routingExchangeLabel,
} from "../operations/routing";
import type { useRoutingRun } from "../operations/useRoutingRun";
import type {
  RoutingExpectation,
  RoutingResource,
  RoutingResult,
  RoutingSelection,
  TopologyResponse,
} from "../types/topology";
import { RoutingOriginPicker } from "./RoutingOriginPicker";

const ORIGIN_STATUS_LABELS: Record<RoutingResult["originStatus"], string> = {
  evaluated: "Evaluated",
  internal: "Internal exchange. Client publications cannot use this origin.",
  missing: "Exchange missing from the capture",
};

function resourceLabel(resource: Pick<RoutingResource, "name" | "vhost" | "kind">): string {
  const name = resource.kind === "exchange" ? routingExchangeLabel(resource.name) : resource.name;
  return `${name} · vhost ${resource.vhost}`;
}

function QueueList({ queues }: { queues: ReadonlyArray<RoutingResource> }) {
  return queues.length === 0 ? <p>None</p> : (
    <ul>
      {queues.map((queue) => <li key={queue.nodeId}>{resourceLabel(queue)}</li>)}
    </ul>
  );
}

export type DestinationVisibility =
  | { kind: "visible" }
  | { kind: "hidden"; reason: string }
  | { kind: "unavailable" };

interface DestinationNavigation {
  destinationVisibility: (id: string) => DestinationVisibility;
  onNavigateDestination: (id: string) => void;
}

function DestinationList({ queues, destinationVisibility, onNavigateDestination }: DestinationNavigation & {
  queues: ReadonlyArray<RoutingResource>;
}) {
  const listId = useId();
  return queues.length === 0 ? <p>None</p> : (
    <ul className="routing-destination-list">
      {queues.map((queue, index) => {
        const label = resourceLabel(queue);
        const visibility = destinationVisibility(queue.nodeId);
        const reasonId = `${listId}-${index}`;
        return (
          <li key={queue.nodeId}>
            {visibility.kind === "unavailable" ? (
              <>{label}<span className="muted">Unavailable in the current topology.</span></>
            ) : (
              <button
                type="button"
                className="text-button"
                aria-describedby={visibility.kind === "hidden" ? reasonId : undefined}
                onClick={() => onNavigateDestination(queue.nodeId)}
              >
                {visibility.kind === "hidden" ? `Reveal ${label}` : label}
              </button>
            )}
            {visibility.kind === "hidden" && <span id={reasonId} className="muted">{visibility.reason}</span>}
          </li>
        );
      })}
    </ul>
  );
}

function RoutingEvidence({ result, ...navigation }: DestinationNavigation & { result: RoutingResult }) {
  return (
    <section className="routing-evidence" aria-labelledby="routing-verdict">
      <h3 id="routing-verdict">Verdict: {result.verdict}</h3>
      <dl className="details-list">
        <div><dt>Origin exchange</dt><dd>{resourceLabel(result.origin)}</dd></div>
        <div><dt>Origin status</dt><dd>{ORIGIN_STATUS_LABELS[result.originStatus]}</dd></div>
        <div><dt>Routing key</dt><dd>{
          result.routingKey === null ? "Unspecified"
            : result.routingKey === "" ? "Empty key"
              : JSON.stringify(result.routingKey)
        }</dd></div>
        <div><dt>Submitted expectation</dt><dd>{ROUTING_EXPECTATIONS[result.expectation]}</dd></div>
      </dl>
      <div className="routing-destinations">
        <section aria-label="Selected queues">
          <h4>Selected queues</h4>
          <QueueList queues={result.queues} />
        </section>
        <section aria-label="Established destinations">
          <h4>Established destinations</h4>
          <DestinationList queues={result.establishedDestinations} {...navigation} />
        </section>
        <section aria-label="Conditional destinations">
          <h4>Conditional destinations</h4>
          <DestinationList queues={result.conditionalDestinations} {...navigation} />
        </section>
      </div>
      {result.openBranch && (
        <p className="result-warning">{ROUTING_OPEN_BRANCH_MESSAGE}</p>
      )}
      {result.issues.length > 0 && (
        <section aria-labelledby="routing-uncertainty">
          <h4 id="routing-uncertainty">Uncertainty reasons</h4>
          <ul>
            {result.issues.map(({ reason, resource }) => (
              <li key={`${resource.nodeId}:${reason}`}>
                {ROUTING_UNCERTAINTY_LABELS[reason]} <span>{resourceLabel(resource)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

interface RoutingPanelProps extends DestinationNavigation {
  nodes: TopologyResponse["nodes"];
  selection: RoutingSelection;
  onSelectionChange: (value: RoutingSelection) => void;
  run: ReturnType<typeof useRoutingRun>;
  computeRunActive: boolean;
}

export function RoutingPanel({ nodes, selection, onSelectionChange, run, computeRunActive, ...navigation }: RoutingPanelProps) {
  const exchanges = useMemo(() => nodes.filter(({ data }) => data.kind === "exchange" && !data.isMissing), [nodes]);
  const queues = useMemo(() => nodes.filter(({ data }) => data.kind === "queue" && !data.isMissing), [nodes]);
  const origin = exchanges.find(({ id }) => id === selection.originNodeId);
  const selectedQueues = new Set(selection.queueNodeIds);
  const queuesRequired = selection.expectation === "reaches_all" || selection.expectation === "reaches_any";
  const queueHint = queuesRequired ? "Select at least one queue."
    : selection.expectation === "avoids" ? "An empty set excludes no queues."
      : selection.expectation === "only_within" ? "Any subset is allowed, including zero destinations."
        : "Every selected queue must be reached. An empty set requires zero destinations.";
  const canStart = !computeRunActive && origin !== undefined && (!queuesRequired || selectedQueues.size > 0);

  return (
    <section className="routing-panel" aria-labelledby="routing-heading">
      <h3 id="routing-heading">Check a routing expectation</h3>
      <p className="field-hint">Predictions from captured configuration. The check uses the full capture.</p>
      <form className="routing-form" onSubmit={(event) => {
        event.preventDefault();
        if (canStart) run.start(selection);
      }}>
        <div className="routing-fields">
          <RoutingOriginPicker
            exchanges={exchanges}
            selected={origin}
            onSelect={(originNodeId) => onSelectionChange({ ...selection, originNodeId })}
          />
          <label className="routing-field">
            Routing key context
            <select value={selection.routingKey === null ? "unspecified" : "concrete"} onChange={(event) =>
              onSelectionChange({ ...selection, routingKey: event.target.value === "concrete" ? "" : null })}>
              <option value="unspecified">Key unspecified</option>
              <option value="concrete">Use a concrete key</option>
            </select>
          </label>
          {selection.routingKey !== null && (
            <div className="routing-field">
              <label htmlFor="routing-key">Routing key</label>
              <input id="routing-key" type="text" value={selection.routingKey} aria-describedby="routing-key-hint" onChange={(event) =>
                onSelectionChange({ ...selection, routingKey: event.target.value })} />
              <p id="routing-key-hint" className="routing-field-hint">Leave blank to use the empty key.</p>
            </div>
          )}
          <label className="routing-field">
            Expectation
            <select value={selection.expectation} onChange={(event) =>
              onSelectionChange({ ...selection, expectation: event.target.value as RoutingExpectation })}>
              {Object.entries(ROUTING_EXPECTATIONS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
        </div>
        <fieldset className="routing-queue-picker" aria-describedby="routing-queue-hint">
          <legend>Expected queues ({selectedQueues.size} selected)</legend>
          <p id="routing-queue-hint" className="field-hint">{queueHint}</p>
          <div className="routing-queue-options">
            {queues.length === 0 ? <p>No captured queues</p> : queues.map(({ id, data }) => (
              <label key={id}>
                <input type="checkbox" checked={selectedQueues.has(id)} onChange={(event) => {
                  if (event.target.checked) selectedQueues.add(id);
                  else selectedQueues.delete(id);
                  onSelectionChange({ ...selection, queueNodeIds: [...selectedQueues] });
                }} />
                <span>{resourceLabel(data)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="routing-actions">
          <button type="submit" className="primary-button" disabled={!canStart}>Run routing check</button>
          {run.canCancel && (
            <button type="button" className="secondary-button" onClick={run.cancel}>Cancel routing check</button>
          )}
          {run.canRetry && (
            <button type="button" className="secondary-button" onClick={run.retry}>Retry routing request</button>
          )}
        </div>
      </form>
      <p className="operation-status">{run.statusText}</p>
      {run.result && <RoutingEvidence result={run.result} {...navigation} />}
    </section>
  );
}
