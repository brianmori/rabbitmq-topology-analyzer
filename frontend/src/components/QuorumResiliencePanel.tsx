import { useLayoutEffect, useState } from "react";
import { ApiError, fetchQuorumPage } from "../api/topology";
import type { useQuorumRun } from "../operations/useQuorumRun";
import type { QuorumPage, QuorumQueueRow } from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

interface QueueNavigation {
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
}

interface ResultProps extends QueueNavigation {
  run: NonNullable<ReturnType<typeof useQuorumRun>["completed"]>;
  isWorkspaceCurrent?: () => boolean;
  requestErrorMessage: (error: unknown, fallback: string) => string;
}

function majorityLabel(value: boolean | null) {
  if (value === null) return "Unknown";
  return value ? "Meets required majority" : "Below required majority";
}

function brokerList(nodes: ReadonlyArray<string> | null) {
  if (nodes === null) return "Not captured";
  return nodes.length === 0 ? "None reported" : nodes.join(", ");
}

function QuorumQueue({ row, resourceVisibility, onNavigateResource }: QueueNavigation & { row: QuorumQueueRow }) {
  const label = `${row.name} · vhost ${row.vhost}`;
  const margin = row.observedFailureMargin;
  const { impact } = row;
  const onlineMajority = impact ? impact.observedOnlineMajorityAfterFailure : row.observedOnlineMajority;
  return (
    <li>
      <div className="routing-coverage-row">
        <ResourceNavigation label={label} visibility={resourceVisibility(row.nodeId)}
          onNavigate={() => onNavigateResource(row.nodeId)} />
        <span>
          <span>{impact ? "Reported online majority after loss" : "Reported online majority at capture"}</span>
          {" · "}<strong>{majorityLabel(onlineMajority)}</strong>
        </span>
      </div>
      {impact && <dl className="details-list" aria-label="Replica majority after loss">
        <div><dt>Remaining replica majority</dt><dd>{majorityLabel(impact.memberMajorityAfterFailure)}</dd></div>
      </dl>}
      <details>
        <summary>Placement evidence for {label}</summary>
        <dl className="details-list">
          <div><dt>Captured replica members</dt><dd>{brokerList(row.members)}</dd></div>
          <div><dt>Captured leader</dt><dd>{row.leader ?? "Not captured"}</dd></div>
          <div><dt>Reported online members</dt><dd>{brokerList(row.onlineMembers)}</dd></div>
          {impact && <div><dt>Reported online majority at capture</dt><dd>{majorityLabel(row.observedOnlineMajority)}</dd></div>}
          <div><dt>Required majority</dt><dd>{row.requiredMajority ?? "Unknown"}</dd></div>
          <div><dt>Reported online members that can be lost while keeping majority</dt>
            <dd>{margin === null ? "Unknown" : margin < 0 ? "Already below majority" : margin}</dd>
          </div>
          {impact && <>
            <div><dt>Replica members lost in scenario</dt><dd>{brokerList(impact.failedMembers)}</dd></div>
            <div><dt>Captured leader lost in scenario</dt>
              <dd>{impact.leaderFailed === null ? "Unknown" : impact.leaderFailed ? "Yes" : "No"}</dd></div>
          </>}
        </dl>
      </details>
    </li>
  );
}

function QuorumResults({ run, onRestart, computeRunActive, isWorkspaceCurrent, requestErrorMessage, ...navigation }:
  ResultProps & { onRestart: () => void; computeRunActive: boolean }) {
  const [offset, setOffset] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{
    offset: number;
    attempt: number;
    value: { page: QuorumPage } | { error: string; reportUnavailable: boolean };
  } | null>(null);
  const current = response?.offset === offset && response.attempt === attempt ? response.value : null;
  const page = current && "page" in current ? current.page : null;

  useLayoutEffect(() => {
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && (isWorkspaceCurrent?.() ?? true);
    void fetchQuorumPage(run.runId, run.snapshotRevision, offset, controller.signal)
      .then((page) => {
        if (!isCurrent()) return;
        if (page.runId !== run.runId || page.snapshotRevision !== run.snapshotRevision ||
          page.offset !== offset || page.total !== run.result.queueCount) {
          throw new ApiError(502, "invalid_quorum_page", "The queue results did not match the request.", null);
        }
        setResponse({ offset, attempt, value: { page } });
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        const message = requestErrorMessage(error, "The quorum results could not be loaded.");
        const reportUnavailable = error instanceof ApiError && (error.status === 404 || error.status === 500);
        setResponse({ offset, attempt, value: { error: message, reportUnavailable } });
      });
    return () => controller.abort();
  }, [run, offset, attempt, isWorkspaceCurrent, requestErrorMessage]);

  return (
    <section className="routing-evidence" aria-label="Quorum queue results">
      {run.result.failedNodes.length > 0 && <div>
        <h4>Hypothetical loss of {run.result.failedNodes.join(", ")}</h4>
        <p className="field-hint">
          The report compares the replicas that remain and those still reported online with the queue’s original required majority.
        </p>
      </div>}
      {!current && <p role="status">Loading quorum queue results…</p>}
      {current && "error" in current && <div className="routing-actions">
        <p role="alert">{current.error}</p>
        <button type="button" className="secondary-button" disabled={current.reportUnavailable && computeRunActive}
          onClick={current.reportUnavailable ? onRestart : () => setAttempt((value) => value + 1)}>
          {current.reportUnavailable ? "Run quorum evaluation again" : "Retry loading results"}
        </button>
      </div>}
      {page && <>
        <p role="status">{page.total === 0 ? "No captured quorum queues."
          : `Quorum queues ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`}</p>
        {page.items.length > 0 && <ul className="routing-coverage-list" aria-label="Quorum queue evidence">
          {page.items.map((row) => <QuorumQueue key={row.nodeId} row={row} {...navigation} />)}
        </ul>}
      </>}
      {run.result.queueCount > (page?.limit ?? 20) && <div className="cycle-pagination" aria-label="Quorum result pages">
        <button type="button" className="secondary-button" aria-disabled={!page || page.offset === 0}
          onClick={() => { if (page && page.offset > 0) setOffset(page.offset - page.limit); }}>Previous page</button>
        <button type="button" className="secondary-button" aria-disabled={!page || page.offset + page.limit >= page.total}
          onClick={() => { if (page && page.offset + page.limit < page.total) setOffset(page.offset + page.limit); }}>Next page</button>
      </div>}
    </section>
  );
}

interface QuorumResiliencePanelProps extends Omit<ResultProps, "run"> {
  run: ReturnType<typeof useQuorumRun>;
  computeRunActive: boolean;
  failedNodes: ReadonlyArray<string>;
  onFailedNodesChange: (nodes: ReadonlyArray<string>) => void;
}

export function QuorumResiliencePanel({ run, computeRunActive, failedNodes, onFailedNodesChange,
  ...resultsProps }: QuorumResiliencePanelProps) {
  const brokers = run.completed?.result.brokerNodes ?? [];
  const evaluatedNodes = run.completed?.result.failedNodes ?? [];
  const selectionChanged = failedNodes.length !== evaluatedNodes.length ||
    failedNodes.some((node) => !evaluatedNodes.includes(node));
  const pickerBusy = computeRunActive && !run.scheduling;
  return (
    <section className="routing-panel" aria-labelledby="quorum-resilience-heading">
      <h3 id="quorum-resilience-heading">Quorum resilience</h3>
      <p className="field-hint">Review replica placement and majority from the selected capture. Broker loss scenarios use that captured evidence. Live availability can differ.</p>
      <div className="routing-actions">
        {run.statusText && !run.active && (!run.completed || selectionChanged) && (
          <button type="button" className="secondary-button" disabled={computeRunActive}
            onClick={() => run.start(failedNodes)}>Retry quorum evaluation</button>
        )}
        {run.canCancel && <button type="button" className="secondary-button" onClick={run.cancel}>Cancel quorum resilience</button>}
        {run.canRetry && <button type="button" className="secondary-button" onClick={run.retry}>Retry quorum request</button>}
      </div>
      <p className="operation-status">
        {run.statusText || (computeRunActive ? "Waiting for the current analysis to finish…" : "Loading captured quorum placement…")}
      </p>
      {brokers.length > 0 && <fieldset className="routing-queue-picker">
        <legend>Captured broker nodes to lose hypothetically</legend>
        <div className="routing-queue-options">
          {brokers.map((broker) => <label key={broker}>
            <input type="checkbox" aria-disabled={pickerBusy} checked={failedNodes.includes(broker)} onChange={(event) => {
              if (pickerBusy) return;
              const next = event.target.checked
                ? [...failedNodes, broker]
                : failedNodes.filter((name) => name !== broker);
              onFailedNodesChange(next);
              run.scheduleBrokerSelection(next);
            }} />
            {broker}
          </label>)}
        </div>
        {selectionChanged && <p className="field-hint">Showing the previous evaluation.</p>}
      </fieldset>}
      {run.completed && brokers.length === 0 && run.completed.result.queueCount > 0 && (
        <p>No broker node names were captured for these quorum queues.</p>
      )}
      {run.completed && <QuorumResults key={run.completed.runId} run={run.completed}
        onRestart={() => run.start(failedNodes)} computeRunActive={computeRunActive} {...resultsProps} />}
    </section>
  );
}
