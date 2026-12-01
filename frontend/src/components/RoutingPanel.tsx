import { useId, useMemo, useRef } from "react";
import {
  MAX_ROUTING_CHECK_NAME,
  MAX_ROUTING_CHECKS,
  ROUTING_EXPECTATIONS,
  ROUTING_OPEN_BRANCH_MESSAGE,
  ROUTING_UNCERTAINTY_LABELS,
  routingCheckDraft,
  routingExchangeLabel,
  type RoutingBatchDraft,
  validRoutingCheckName,
} from "../operations/routing";
import type { useRoutingRun } from "../operations/useRoutingRun";
import type {
  NamedRoutingSelection,
  RoutingExpectation,
  RoutingResource,
  RoutingResult,
  RoutingSelection,
  TopologyResponse,
} from "../types/topology";
import { RoutingOriginPicker } from "./RoutingOriginPicker";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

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

interface DestinationNavigation {
  destinationVisibility: (id: string) => ResourceVisibility;
  onNavigateDestination: (id: string) => void;
}

function DestinationList({ queues, destinationVisibility, onNavigateDestination }: DestinationNavigation & {
  queues: ReadonlyArray<RoutingResource>;
}) {
  return queues.length === 0 ? <p>None</p> : (
    <ul className="routing-destination-list">
      {queues.map((queue) => (
        <li key={queue.nodeId}>
          <ResourceNavigation
            label={resourceLabel(queue)}
            visibility={destinationVisibility(queue.nodeId)}
            onNavigate={() => onNavigateDestination(queue.nodeId)}
          />
        </li>
      ))}
    </ul>
  );
}

function RoutingEvidence({ result, showVerdict = true, ...navigation }: DestinationNavigation & {
  result: RoutingResult;
  showVerdict?: boolean;
}) {
  const verdictId = useId();
  const uncertaintyId = useId();
  return (
    <section className="routing-evidence" aria-labelledby={showVerdict ? verdictId : undefined}>
      {showVerdict && <h3 id={verdictId}>Verdict: {result.verdict}</h3>}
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
        <section aria-labelledby={uncertaintyId}>
          <h4 id={uncertaintyId}>Uncertainty reasons</h4>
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
  batch: RoutingBatchDraft;
  onBatchChange: (value: RoutingBatchDraft) => void;
  run: ReturnType<typeof useRoutingRun>;
  computeRunActive: boolean;
}

function RoutingBatchEditor({
  batch, activeIndex, onBatchChange, onNameChange,
}: Pick<RoutingPanelProps, "batch" | "onBatchChange"> & {
  activeIndex: number;
  onNameChange: (name: string) => void;
}) {
  const nameField = useRef<HTMLInputElement>(null);
  const draft = batch.checks[activeIndex];
  const invalidName = draft.selection.name.trim() !== "" && !validRoutingCheckName(draft.selection.name);

  function editCheck(activeId: string, checks = batch.checks) {
    onBatchChange({ ...batch, checks, activeId });
    nameField.current?.focus();
  }

  return (
    <div className="routing-batch-editor">
      <p className="field-hint">{batch.checks.length} of {MAX_ROUTING_CHECKS} checks. Give each check a name and complete its routing fields.</p>
      <ol className="routing-check-list" aria-label="Checks in input order">
        {batch.checks.map(({ id, selection: check }, index) => (
          <li key={id}>
            <button type="button" className="secondary-button" aria-current={id === draft.id || undefined}
              onClick={() => editCheck(id)}>
              {check.name.trim() || `Check ${index + 1}`}
            </button>
          </li>
        ))}
      </ol>
      <div className="routing-actions">
        <button type="button" className="secondary-button" disabled={batch.checks.length >= MAX_ROUTING_CHECKS}
          onClick={() => {
            const check = routingCheckDraft();
            editCheck(check.id, [...batch.checks, check]);
          }}>Add check</button>
        <button type="button" className="secondary-button" disabled={batch.checks.length < 2}
          onClick={() => {
            const remaining = batch.checks.filter(({ id }) => id !== draft.id);
            editCheck(remaining[Math.min(activeIndex, remaining.length - 1)].id, remaining);
          }}>Remove check</button>
      </div>
      <label className="routing-field">
        Check name
        <input ref={nameField} type="text" value={draft.selection.name}
          aria-invalid={invalidName || undefined}
          aria-describedby={invalidName ? "routing-name-error" : undefined}
          onChange={(event) => onNameChange(event.target.value)} />
      </label>
      {invalidName && (
        <p id="routing-name-error" className="routing-field-hint">Use at most {MAX_ROUTING_CHECK_NAME} characters.</p>
      )}
    </div>
  );
}

function queuesAreRequired(selection: RoutingSelection): boolean {
  return selection.expectation === "reaches_all" || selection.expectation === "reaches_any";
}

export function RoutingPanel({
  nodes, selection: singleSelection, onSelectionChange, batch, onBatchChange,
  run, computeRunActive, ...navigation
}: RoutingPanelProps) {
  const exchanges = useMemo(() => nodes.filter(({ data }) => data.kind === "exchange" && !data.isMissing), [nodes]);
  const queues = useMemo(() => nodes.filter(({ data }) => data.kind === "queue" && !data.isMissing), [nodes]);
  const activeIndex = batch.checks.findIndex(({ id }) => id === batch.activeId);
  const draft = batch.checks[activeIndex];
  const selection = batch.enabled ? draft.selection : singleSelection;
  const origin = exchanges.find(({ id }) => id === selection.originNodeId);
  const selectedQueues = new Set(selection.queueNodeIds);
  const queuesRequired = queuesAreRequired(selection);
  const queueHint = queuesRequired ? "Select at least one queue."
    : selection.expectation === "avoids" ? "An empty set excludes no queues."
      : selection.expectation === "only_within" ? "Any subset is allowed, including zero destinations."
        : "Every selected queue must be reached. An empty set requires zero destinations.";
  const canStart = !computeRunActive && (batch.enabled
    ? batch.checks.every(({ selection: check }) =>
      validRoutingCheckName(check.name) && exchanges.some(({ id }) => id === check.originNodeId) &&
      (!queuesAreRequired(check) || check.queueNodeIds.length > 0))
    : origin !== undefined && (!queuesRequired || selectedQueues.size > 0));
  const showRunStatus = batch.enabled === run.isBatch;

  function updateBatchSelection(value: NamedRoutingSelection) {
    onBatchChange({
      ...batch,
      checks: batch.checks.map((check) => check.id === draft.id
        ? { ...check, selection: value }
        : check),
    });
  }

  function updateSelection(value: RoutingSelection) {
    if (batch.enabled) updateBatchSelection({ ...draft.selection, ...value });
    else onSelectionChange(value);
  }

  return (
    <section className="routing-panel" aria-labelledby="routing-heading">
      <h3 id="routing-heading">Check a routing expectation</h3>
      <p className="field-hint">Predictions from captured configuration. Each check uses the full capture.</p>
      <label className="routing-field routing-workflow">
        Routing workflow
        <select value={batch.enabled ? "batch" : "single"} disabled={run.active}
          onChange={(event) => onBatchChange({ ...batch, enabled: event.target.value === "batch" })}>
          <option value="single">Single check</option>
          <option value="batch">Batch checks</option>
        </select>
      </label>
      <form className="routing-form" onSubmit={(event) => {
        event.preventDefault();
        if (!canStart) return;
        if (batch.enabled) {
          run.start({ checks: batch.checks.map(({ selection: check }) => ({ ...check, name: check.name.trim() })) });
        } else {
          run.start({ selection: singleSelection });
        }
      }}>
        {batch.enabled && (
          <RoutingBatchEditor batch={batch} activeIndex={activeIndex} onBatchChange={onBatchChange}
            onNameChange={(name) => updateBatchSelection({ ...draft.selection, name })} />
        )}
        <div className="routing-fields">
          <RoutingOriginPicker
            key={batch.enabled ? draft.id : "single"}
            exchanges={exchanges}
            selected={origin}
            onSelect={(originNodeId) => updateSelection({ ...selection, originNodeId })}
          />
          <label className="routing-field">
            Routing key context
            <select value={selection.routingKey === null ? "unspecified" : "concrete"} onChange={(event) =>
              updateSelection({ ...selection, routingKey: event.target.value === "concrete" ? "" : null })}>
              <option value="unspecified">Key unspecified</option>
              <option value="concrete">Use a concrete key</option>
            </select>
          </label>
          {selection.routingKey !== null && (
            <div className="routing-field">
              <label htmlFor="routing-key">Routing key</label>
              <input id="routing-key" type="text" value={selection.routingKey} aria-describedby="routing-key-hint" onChange={(event) =>
                updateSelection({ ...selection, routingKey: event.target.value })} />
              <p id="routing-key-hint" className="routing-field-hint">Leave blank to use the empty key.</p>
            </div>
          )}
          <label className="routing-field">
            Expectation
            <select value={selection.expectation} onChange={(event) =>
              updateSelection({ ...selection, expectation: event.target.value as RoutingExpectation })}>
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
                  updateSelection({ ...selection, queueNodeIds: [...selectedQueues] });
                }} />
                <span>{resourceLabel(data)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="routing-actions">
          <button type="submit" className="primary-button" disabled={!canStart}>
            {batch.enabled ? "Run routing batch" : "Run routing check"}
          </button>
          {run.canCancel && (
            <button type="button" className="secondary-button" onClick={run.cancel}>
              {run.isBatch ? "Cancel routing batch" : "Cancel routing check"}
            </button>
          )}
          {run.canRetry && (
            <button type="button" className="secondary-button" onClick={run.retry}>Retry routing request</button>
          )}
        </div>
      </form>
      {showRunStatus && <p className="operation-status">{run.statusText}</p>}
      {!batch.enabled && run.result && <RoutingEvidence result={run.result} {...navigation} />}
      {batch.enabled && run.batchResults && (
        <ol className="routing-batch-results" aria-label="Routing batch results">
          {run.batchResults.map((result, index) => (
            <li key={index}>
              <details>
                <summary><strong>{result.name}</strong> · Verdict: {result.verdict}</summary>
                <RoutingEvidence result={result} showVerdict={false} {...navigation} />
              </details>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
