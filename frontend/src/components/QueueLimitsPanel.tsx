import { useLayoutEffect, useRef, useState } from "react";
import { fetchQueueLimits } from "../api/topology";
import { REPORT_WAIT_MESSAGE, useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  QueueLimitSetting,
  QueueLimitSource,
  QueueLimitsFilters,
  QueueLimitsPage,
  QueueLimitsRow,
  QueueLimitStatus,
  QueueLimitUncertainty,
  StreamRetentionStatus,
  TopologyResponse,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

const SOURCE_LABELS: Record<QueueLimitSource, string> = {
  queue_argument: "Queue argument",
  observed_queue_argument: "Observed queue argument",
  regular_policy: "Regular policy",
  operator_policy: "Operator policy",
  effective_policy: "Effective policy",
  broker_default: "Broker default",
  derived: "Derived by SDK",
};

const STATUS_LABELS: Record<QueueLimitStatus, string> = {
  known: "Unrecognized overflow mode",
  unset: "Unset",
  unknown: "Unknown",
  not_applicable: "Inapplicable",
};

const RETENTION_LABELS: Record<StreamRetentionStatus, string> = {
  configured: "Stream retention configured",
  missing: "Stream retention unset",
  indeterminate: "Stream retention unknown",
};

const UNCERTAINTY_LABELS: Record<QueueLimitUncertainty, string> = {
  configuration_not_captured: "Configuration missing from the capture",
  broker_version_not_captured: "Broker version missing from the capture",
  unsupported_broker_version: "Broker version unsupported by the SDK for this setting",
  policy_selection_not_captured: "Selected policy missing from the capture",
  operator_policy_selection_not_captured: "Selected operator policy missing from the capture",
  broker_default_not_captured: "Broker default missing from the capture",
  stream_creation_configuration_not_captured: "Stream creation settings missing from the capture",
  captured_null: "Capture contains an explicit null",
  invalid_value: "Capture contains an invalid value",
  conflicting_evidence: "Captured inputs conflict",
  arguments_not_captured: "Queue arguments missing from the capture",
  policy_definitions_not_captured: "Policy definitions missing from the capture",
  operator_policy_definitions_not_captured: "Operator policy definitions missing from the capture",
  unsupported_queue_type: "Queue type unsupported by the SDK for this setting",
};

function QueueSetting({ label, setting, unit = "" }: { label: string; setting: QueueLimitSetting; unit?: string }) {
  return <div>
    <dt>{label}</dt>
    <dd>
      <strong>{setting.value === null ? STATUS_LABELS[setting.status] : `${setting.value}${unit}`}</strong>
      {setting.evidence.length > 0 && <ul aria-label={`${label} evidence`} className="queue-limit-evidence">
        {setting.evidence.map(({ source, policyName, value, valueOmitted }, index) => (
          <li key={index}>
            {SOURCE_LABELS[source]}{policyName !== null && ` (${policyName})`}
            {" · "}{valueOmitted ? "Value omitted" : value ?? "Captured null"}
          </li>
        ))}
      </ul>}
      {setting.uncertainties.map((reason) => <p key={reason} className="muted">{UNCERTAINTY_LABELS[reason]}</p>)}
    </dd>
  </div>;
}

function QueueSettings({ row }: { row: QueueLimitsRow }) {
  return <details>
    <summary>Limits and evidence for {row.name} · vhost {row.vhost || "(empty)"}</summary>
    <dl className="details-list queue-limits-settings">
      <QueueSetting label="Message TTL" setting={row.messageTtlMs} unit=" ms" />
      <QueueSetting label="Queue expiry" setting={row.queueExpiryMs} unit=" ms" />
      <QueueSetting label="Length limit" setting={row.maxLength} unit=" messages" />
      <QueueSetting label="Byte limit" setting={row.maxLengthBytes} unit=" bytes" />
      <QueueSetting label="Overflow mode" setting={row.overflow} />
      <QueueSetting label="Stream age retention" setting={row.streamMaxAgeMs} unit=" ms" />
      <QueueSetting label="Stream byte retention" setting={row.streamMaxLengthBytes} unit=" bytes" />
    </dl>
  </details>;
}

interface QueueLimitsPanelProps {
  active: boolean;
  snapshot: TopologyResponse;
  computeRunActive: boolean;
  onPendingChange: (pending: boolean) => void;
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
  requestErrorMessage: (error: unknown, fallback: string) => string;
  isWorkspaceCurrent?: () => boolean;
}

export function QueueLimitsPanel({
  active, snapshot, computeRunActive, onPendingChange, resourceVisibility, onNavigateResource,
  requestErrorMessage, isWorkspaceCurrent,
}: QueueLimitsPanelProps) {
  const [name, setName] = useState("");
  const [vhost, setVhost] = useState("");
  const [submitted, setSubmitted] = useState<QueueLimitsFilters>({ name: "", vhost: "", offset: 0 });
  const [page, setPage] = useState<QueueLimitsPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const opening = active && !page && !error && !loading;

  useLayoutEffect(() => () => {
    if (request.current) {
      request.current.abort();
      request.current = null;
      onPendingChange(false);
    }
  }, [onPendingChange]);

  async function loadPage(filters: QueueLimitsFilters) {
    if (computeRunActive || request.current || isWorkspaceCurrent?.() === false) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && isWorkspaceCurrent?.() !== false;
    request.current = controller;
    onPendingChange(true);
    setLoading(true);
    setSubmitted(filters);
    setError(null);
    try {
      const result = await fetchQueueLimits(snapshot, filters, controller.signal);
      if (!isCurrent()) return;
      if (result.snapshotRevision !== snapshot.snapshotRevision || result.offset !== filters.offset) {
        setError("The queue limits response did not match the selected capture and page.");
        return;
      }
      setPage(result);
    } catch (error) {
      if (isCurrent()) setError(requestErrorMessage(error, "Queue limits could not be loaded."));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
        onPendingChange(false);
      }
    }
  }

  useReportOnOpen(opening && !computeRunActive, () => void loadPage(submitted));

  return (
    <section className="routing-evidence" aria-label="Queue limits and stream retention report">
      <p className="field-hint">Effective settings and evidence from the selected capture, across all vhosts.</p>
      <form className="routing-form" onSubmit={(event) => {
        event.preventDefault();
        void loadPage({ name, vhost, offset: 0 });
      }}>
        <div className="routing-fields">
          <label className="routing-field">Vhost
            <input type="search" value={vhost} onChange={(event) => setVhost(event.target.value)} />
          </label>
          <label className="routing-field">Queue name
            <input type="search" value={name} onChange={(event) => setName(event.target.value)} />
          </label>
        </div>
        <div className="routing-actions">
          <button ref={searchButtonRef} type="submit" className="primary-button" aria-disabled={computeRunActive}>
            Search queues
          </button>
          {error && <button type="button" className="secondary-button" disabled={computeRunActive}
            onClick={() => {
              searchButtonRef.current?.focus();
              void loadPage(submitted);
            }}>Retry loading queue limits</button>}
        </div>
      </form>
      {error && <p role="alert" className="result-warning">{error}</p>}
      {(loading || opening) && <p role="status">
        {opening && computeRunActive ? REPORT_WAIT_MESSAGE : "Loading queue limits…"}
      </p>}
      {page && !loading && !error && <>
        <p role="status">{page.total === 0 ? "No captured queues match this search."
          : `Queues ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`}</p>
        {page.items.length > 0 && <ul className="routing-coverage-list" aria-label="Captured queue limits">
          {page.items.map((row) => <li key={row.nodeId}>
            <div className="routing-coverage-row">
              <ResourceNavigation label={`${row.name} · vhost ${row.vhost || "(empty)"}`}
                visibility={resourceVisibility(row.nodeId)} onNavigate={() => onNavigateResource(row.nodeId)} />
              <strong>{row.queueType}{row.streamRetentionStatus && ` · ${RETENTION_LABELS[row.streamRetentionStatus]}`}</strong>
            </div>
            <QueueSettings row={row} />
          </li>)}
        </ul>}
      </>}
      {page && page.total > page.limit && <div className="trace-membership__pages" role="group" aria-label="Queue limits pages">
        <button type="button" className="secondary-button" aria-disabled={computeRunActive || Boolean(error) || page.offset === 0}
          onClick={() => {
            if (!error && page.offset > 0) void loadPage({ ...submitted, offset: page.offset - page.limit });
          }}>
          Previous page
        </button>
        <button type="button" className="secondary-button" aria-disabled={computeRunActive || Boolean(error) || page.offset + page.limit >= page.total}
          onClick={() => {
            if (!error && page.offset + page.limit < page.total) void loadPage({ ...submitted, offset: page.offset + page.limit });
          }}>
          Next page
        </button>
      </div>}
    </section>
  );
}
