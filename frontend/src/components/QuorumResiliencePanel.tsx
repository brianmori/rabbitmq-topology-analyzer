import { useLayoutEffect, useState } from "react";
import { ApiError, fetchQuorumPage } from "../api/topology";
import { CAPTURED_QUORUM, sameQuorumParameters } from "../operations/quorum";
import type { useQuorumRun } from "../operations/useQuorumRun";
import type { QueueLimitStatus, QuorumPage, QuorumParameters, QuorumPlacementDomains, QuorumQueueRow } from "../types/topology";
import { QueueSettingEvidence } from "./QueueSettingEvidence";
import { QuorumFailureDomains } from "./QuorumFailureDomains";
import { QuorumNodeTags } from "./QuorumNodeTags";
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

const PLACEMENT_TAG_STATUS: Record<QueueLimitStatus, string> = {
  known: "Known",
  unset: "Unset",
  unknown: "Unknown",
  not_applicable: "Inapplicable",
};

function majorityLabel(value: boolean | null) {
  if (value === null) return "Unknown";
  return value ? "Meets required majority" : "Below required majority";
}

function brokerList(nodes: ReadonlyArray<string | null> | null, empty = "None reported") {
  if (nodes === null) return "Not captured";
  return nodes.length === 0 ? empty : nodes.map((name) => name ?? "Name omitted").join(", ");
}

function signedMargin(margin: number | null) {
  if (margin === null) return "Unknown";
  if (margin < 0) return `−${-margin}`;
  return margin > 0 ? `+${margin}` : "0";
}

function PlacementDomainEvidence({ domains, label }: { domains: QuorumPlacementDomains | null; label: string }) {
  if (domains === null) return null;
  return <section className="quorum-domain-evidence" aria-label={`Placement domains for ${label}`}>
    <h4>Placement domains</h4>
    <p className="field-hint">
      Groups show captured replica concentration by tag value. Each loss is modeled separately
      using the queue’s original required majority.
    </p>
    <dl className="details-list">
      <div><dt>Unmapped members</dt><dd>{brokerList(domains.unmappedMembers, "None")}</dd></div>
      <div><dt>Conflicting members</dt>
        <dd>{domains.unmappedMembers === null ? "Membership not captured" : brokerList(domains.conflictingMembers, "None")}</dd>
      </div>
    </dl>
    {domains.evidence.length > 0 && <ul className="quorum-tag-evidence" aria-label="Matching tag observations">
      {domains.evidence.map(({ broker, key, value, valueOmitted }, index) => <li key={index}>
        {broker ?? "Broker name withheld"} · <code>{key ?? "Key withheld"}</code> · {
          valueOmitted ? "Value withheld" : value ?? "Value unknown"}
      </li>)}
    </ul>}
    {domains.groups.length === 0 && <p>No placement domain could be established.</p>}
    {domains.groups.map(({ domain, members, leader, onlineMembers, remainingMemberCount, remainingOnlineCount, loss }, index) => (
      <section key={index} aria-label={`Domain ${domain ?? "value withheld"}`}>
        <h5>Domain <code className="quorum-placement-key">{domain ?? "value withheld"}</code></h5>
        <dl className="details-list">
          <div><dt>Replica members</dt><dd>{brokerList(members, "None")}</dd></div>
          <div><dt>Captured leader</dt><dd>{leader ?? "None reported in this domain"}</dd></div>
          <div><dt>Reported online members</dt><dd>{brokerList(onlineMembers, "0 reported online")}</dd></div>
          <div><dt>Replicas remaining after loss</dt><dd>{remainingMemberCount ?? "Unknown"}</dd></div>
          <div><dt>Reported online remaining after loss</dt><dd>{remainingOnlineCount ?? "Unknown"}</dd></div>
          <div><dt>Replica majority after loss</dt><dd>{majorityLabel(loss.memberMajorityAfterFailure)}</dd></div>
          <div><dt>Reported online majority after loss</dt><dd>{majorityLabel(loss.observedOnlineMajorityAfterFailure)}</dd></div>
          <div><dt>Reported online margin after loss</dt><dd>{signedMargin(loss.observedFailureMarginAfterFailure)}</dd></div>
        </dl>
      </section>
    ))}
  </section>;
}

function QuorumQueue({ row, showUnmapped, resourceVisibility, onNavigateResource }: QueueNavigation & {
  row: QuorumQueueRow; showUnmapped: boolean;
}) {
  const label = `${row.name} · vhost ${row.vhost}`;
  const { impact, memberPlacementTag } = row;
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
          <div><dt>Reported online majority margin at capture</dt><dd>{signedMargin(row.observedFailureMargin)}</dd></div>
          {impact && <>
            <div><dt>Replica members lost in scenario</dt><dd>{brokerList(impact.failedMembers)}</dd></div>
            <div><dt>Captured leader lost in scenario</dt>
              <dd>{impact.leaderFailed === null ? "Unknown" : impact.leaderFailed ? "Yes" : "No"}</dd></div>
            {showUnmapped && <div><dt>Unmapped replica members</dt><dd>{brokerList(impact.unmappedMembers, "None")}</dd></div>}
            <div><dt>Reported online majority margin after loss</dt>
              <dd>{signedMargin(impact.observedFailureMarginAfterFailure)}</dd></div>
          </>}
          <div className="quorum-placement-tag"><dt>Current placement tag</dt><dd>
            <strong>{PLACEMENT_TAG_STATUS[memberPlacementTag.status]}</strong>
            {memberPlacementTag.value !== null
              ? <> · <code className="quorum-placement-key">{memberPlacementTag.value}</code></>
              : memberPlacementTag.status === "known" && " · Key withheld"}
            <p className="field-hint">
              This setting describes which tag key RabbitMQ 4.4 would use with the captured configuration.
              For example, <code>az</code> is a key and <code>west</code> can be its value on a broker node.
              Current intent cannot establish intent at queue creation, actual replica distribution, or a policy violation.
            </p>
            <QueueSettingEvidence label="Current placement tag" setting={memberPlacementTag} showUncertaintyCodes />
          </dd></div>
        </dl>
        <PlacementDomainEvidence domains={row.placementDomains} label={label} />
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
  const { failedNodes, failedDomains, failureDomains, nodeTags } = run.result;
  const losses = [failedNodes.join(", "), failedDomains.length ? `domains ${failedDomains.join(", ")}` : ""].filter(Boolean);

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
      {losses.length > 0 && <div>
        <h4>Hypothetical loss of {losses.join(" and ")}</h4>
        <p className="field-hint">
          The report compares the replicas that remain and those still reported online with the queue’s original required majority.
        </p>
      </div>}
      {failureDomains.length > 0 && <details>
        <summary>Evaluated failure-domain assignments</summary>
        <ul>{failureDomains.map(({ broker, domain }) => <li key={broker}>{broker} · {domain}</li>)}</ul>
      </details>}
      {nodeTags.length > 0 && <details>
        <summary>Evaluated tag observations</summary>
        <ul className="quorum-tag-evidence">
          {nodeTags.map(({ broker, key, value }) => <li key={JSON.stringify([broker, key, value])}>
            {broker} · <code>{key}</code> · {value ?? "Value unknown"}
          </li>)}
        </ul>
      </details>}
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
          {page.items.map((row) => <QuorumQueue key={row.nodeId} row={row}
            showUnmapped={failedDomains.length > 0} {...navigation} />)}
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
}

function toggleName(names: ReadonlyArray<string>, name: string, checked: boolean) {
  return checked ? [...new Set([...names, name])] : names.filter((item) => item !== name);
}

export function QuorumResiliencePanel({ run, computeRunActive,
  ...resultsProps }: QuorumResiliencePanelProps) {
  const brokers = run.brokerNodes;
  const { failureDomains, failedNodes, failedDomains, nodeTags } = run.parameters;
  const domains = [...new Set(failureDomains.map(({ domain }) => domain))].sort();
  const selectionChanged = run.completed !== null && !sameQuorumParameters(run.parameters, run.completed.result);
  const pickerBusy = computeRunActive && !run.scheduling;
  const canClear = !pickerBusy && (failedNodes.length > 0 || failedDomains.length > 0);

  function toggleLoss(key: "failedNodes" | "failedDomains", name: string, checked: boolean) {
    if (pickerBusy) return;
    run.editScenario((current) => ({ ...current, [key]: toggleName(current[key], name, checked) }));
  }

  function applyDomains(assignments: QuorumParameters["failureDomains"]) {
    const assigned = new Set(assignments.map(({ domain }) => domain));
    run.editScenario((current) => ({ ...current, failureDomains: assignments,
      failedDomains: current.failedDomains.filter((domain) => assigned.has(domain)) }));
  }
  return (
    <section className="routing-panel" aria-labelledby="quorum-resilience-heading">
      <h3 id="quorum-resilience-heading">Quorum resilience</h3>
      <p className="field-hint">Review captured replica placement and model simultaneous broker or domain loss. Live availability can differ.</p>
      <div className="routing-actions">
        {run.statusText && !run.active && (!run.completed || selectionChanged) && (
          <button type="button" className="secondary-button" disabled={computeRunActive}
            onClick={() => run.start()}>
            {sameQuorumParameters(run.parameters, CAPTURED_QUORUM)
              ? "Load captured quorum placement" : "Retry quorum evaluation"}
          </button>
        )}
        {run.canCancel && <button type="button" className="secondary-button" onClick={run.cancel}>Cancel quorum resilience</button>}
        {run.canRetry && <button type="button" className="secondary-button" onClick={run.retry}>Retry quorum request</button>}
        {run.canStopWaiting && <button type="button" className="secondary-button" onClick={run.stopWaiting}>Stop waiting</button>}
      </div>
      <p className="operation-status">
        {run.statusText || (computeRunActive ? "Waiting for the current analysis to finish…" : "Loading captured quorum placement…")}
      </p>
      {brokers.length > 0 && <div className="quorum-controls">
        <QuorumNodeTags brokers={brokers} applied={nodeTags} busy={pickerBusy}
          onApply={(tags) => run.editScenario((current) => ({ ...current, nodeTags: tags }))} />
        <QuorumFailureDomains brokers={brokers} assignments={failureDomains} busy={pickerBusy} onApply={applyDomains} />
        <fieldset className="routing-queue-picker">
          <legend>Captured broker nodes to lose hypothetically</legend>
          <div className="routing-queue-options">
            {brokers.map((broker) => <label key={broker}>
              <input type="checkbox" aria-disabled={pickerBusy} checked={failedNodes.includes(broker)}
                onChange={(event) => toggleLoss("failedNodes", broker, event.target.checked)} />
              {broker}
            </label>)}
          </div>
        </fieldset>
        {domains.length > 0 && <fieldset className="routing-queue-picker">
          <legend>Failure domains to lose hypothetically</legend>
          <div className="routing-queue-options">
            {domains.map((domain) => <label key={domain}>
              <input type="checkbox" aria-disabled={pickerBusy} checked={failedDomains.includes(domain)}
                onChange={(event) => toggleLoss("failedDomains", domain, event.target.checked)} />
              {domain}
            </label>)}
          </div>
        </fieldset>}
        <button type="button" className="secondary-button" aria-disabled={!canClear} onClick={() => {
          if (canClear) run.editScenario((current) => ({ ...current, failedNodes: [], failedDomains: [] }));
        }}>Clear loss selection</button>
        {selectionChanged && <p className="field-hint">Showing the previous evaluation.</p>}
      </div>}
      {run.completed && brokers.length === 0 && run.completed.result.queueCount > 0 && (
        <p>No selectable broker names are available for these quorum queues.</p>
      )}
      {run.completed && <QuorumResults key={run.completed.runId} run={run.completed}
        onRestart={() => run.start()} computeRunActive={computeRunActive} {...resultsProps} />}
    </section>
  );
}
