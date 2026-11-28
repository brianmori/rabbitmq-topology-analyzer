import { ROUTING_EXPECTATIONS } from "../operations/routing";
import type { useRoutingRun } from "../operations/useRoutingRun";
import type {
  RoutingExpectation,
  RoutingResource,
  RoutingResult,
  RoutingSelection,
  RoutingUncertainty,
  TopologyResponse,
} from "../types/topology";

const UNCERTAINTY_LABELS: Record<RoutingUncertainty, string> = {
  routing_key_not_captured: "The routing key was unspecified or a binding key was unavailable.",
  message_headers_not_captured: "Message headers are unavailable for this routing decision.",
  unsupported_routing_semantics: "The SDK could not evaluate this exchange’s routing semantics.",
  missing_resource: "The capture references a resource that is missing.",
  incomplete_binding: "The capture lacks binding details needed for this decision.",
  conflicting_routes: "The capture contains conflicting alternate routes.",
  policy_selection_not_captured: "The capture lacks policy evidence for an alternate route.",
  exchange_arguments_not_captured: "The capture lacks exchange arguments for an alternate route.",
};

const ORIGIN_STATUS_LABELS: Record<RoutingResult["originStatus"], string> = {
  evaluated: "Evaluated",
  internal: "Internal exchange. Client publications cannot use this origin.",
  missing: "Exchange missing from the capture",
};

function resourceLabel(resource: Pick<RoutingResource, "name" | "vhost" | "kind">): string {
  const name = resource.kind === "exchange" && resource.name === "" ? "(default exchange)" : resource.name;
  return `${name} · vhost ${resource.vhost}`;
}

function QueueList({ queues }: { queues: ReadonlyArray<RoutingResource> }) {
  return queues.length === 0 ? <p>None</p> : (
    <ul>
      {queues.map((queue) => <li key={queue.nodeId}>{resourceLabel(queue)}</li>)}
    </ul>
  );
}

function RoutingEvidence({ result }: { result: RoutingResult }) {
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
          <QueueList queues={result.establishedDestinations} />
        </section>
        <section aria-label="Conditional destinations">
          <h4>Conditional destinations</h4>
          <QueueList queues={result.conditionalDestinations} />
        </section>
      </div>
      {result.openBranch && (
        <p className="result-warning">More destinations may be possible because a routing branch is unresolved.</p>
      )}
      {result.issues.length > 0 && (
        <section aria-labelledby="routing-uncertainty">
          <h4 id="routing-uncertainty">Uncertainty reasons</h4>
          <ul>
            {result.issues.map(({ reason, resource }) => (
              <li key={`${resource.nodeId}:${reason}`}>
                {UNCERTAINTY_LABELS[reason]} <span>{resourceLabel(resource)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

interface RoutingPanelProps {
  nodes: TopologyResponse["nodes"];
  selection: RoutingSelection;
  onSelectionChange: (value: RoutingSelection) => void;
  run: ReturnType<typeof useRoutingRun>;
  computeRunActive: boolean;
}

export function RoutingPanel({ nodes, selection, onSelectionChange, run, computeRunActive }: RoutingPanelProps) {
  const exchanges = nodes.filter(({ data }) => data.kind === "exchange" && !data.isMissing);
  const queues = nodes.filter(({ data }) => data.kind === "queue" && !data.isMissing);
  const selectedQueues = new Set(selection.queueNodeIds);
  const queuesRequired = selection.expectation === "reaches_all" || selection.expectation === "reaches_any";
  const queueHint = queuesRequired ? "Select at least one queue."
    : selection.expectation === "avoids" ? "An empty set excludes no queues."
      : selection.expectation === "only_within" ? "Any subset is allowed, including zero destinations."
        : "Every selected queue must be reached. An empty set requires zero destinations.";
  const canStart = !computeRunActive && selection.originNodeId !== "" && (!queuesRequired || selectedQueues.size > 0);

  return (
    <section className="routing-panel" aria-labelledby="routing-heading">
      <h3 id="routing-heading">Check a routing expectation</h3>
      <p className="field-hint">Predictions from captured configuration. The check uses the full capture.</p>
      <form className="routing-form" onSubmit={(event) => {
        event.preventDefault();
        if (canStart) run.start(selection);
      }}>
        <div className="routing-fields">
          <label>
            Origin exchange
            <select value={selection.originNodeId} onChange={(event) =>
              onSelectionChange({ ...selection, originNodeId: event.target.value })}>
              <option value="" disabled>Choose an exchange</option>
              {exchanges.map(({ id, data }) => <option key={id} value={id}>{resourceLabel(data)}</option>)}
            </select>
          </label>
          <label>
            Routing key context
            <select value={selection.routingKey === null ? "unspecified" : "concrete"} onChange={(event) =>
              onSelectionChange({ ...selection, routingKey: event.target.value === "concrete" ? "" : null })}>
              <option value="unspecified">Key unspecified</option>
              <option value="concrete">Use a concrete key</option>
            </select>
          </label>
          <label>
            Expectation
            <select value={selection.expectation} onChange={(event) =>
              onSelectionChange({ ...selection, expectation: event.target.value as RoutingExpectation })}>
              {Object.entries(ROUTING_EXPECTATIONS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
          {selection.routingKey !== null && (
            <label>
              Routing key
              <input type="text" value={selection.routingKey} aria-describedby="routing-key-hint" onChange={(event) =>
                onSelectionChange({ ...selection, routingKey: event.target.value })} />
              <span id="routing-key-hint" className="field-hint">Leave blank to use the empty key.</span>
            </label>
          )}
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
      {run.result && <RoutingEvidence result={run.result} />}
    </section>
  );
}
