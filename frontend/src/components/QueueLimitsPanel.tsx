import { useLayoutEffect, useRef, useState } from "react";
import { fetchQueueLimits } from "../api/topology";
import { REPORT_WAIT_MESSAGE, useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  QueueLimitSetting,
  QueueLimitsFilters,
  QueueLimitsPage,
  QueueLimitsRow,
  QueueLimitStatus,
  QuorumDeliveryIssue,
  QuorumDeliverySettings,
  StreamRetentionStatus,
  TopologyResponse,
} from "../types/topology";
import { QueueSettingEvidence, StreamCreationEvidence } from "./QueueSettingEvidence";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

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

const QUORUM_ISSUE_LABELS: Record<QuorumDeliveryIssue, string> = {
  retry_disabled_without_minimum: "Delayed retry is disabled without a positive minimum.",
  at_least_once_fallback: "At-least-once dead lettering falls back under the captured settings.",
  finite_delivery_limit_without_dlx: "The capture establishes a finite delivery limit and no dead-letter exchange.",
};

function QueueSetting({
  label, setting, unit = "", evidenceUnit, valueLabel, showUncertaintyCodes = false,
}: {
  label: string; setting: QueueLimitSetting; unit?: string; evidenceUnit?: string;
  valueLabel?: string; showUncertaintyCodes?: boolean;
}) {
  return <div>
    <dt>{label}</dt>
    <dd>
      <strong>{valueLabel ?? (setting.value === null ? STATUS_LABELS[setting.status] : `${setting.value}${unit}`)}</strong>
      <QueueSettingEvidence label={label} setting={setting} unit={evidenceUnit} showUncertaintyCodes={showUncertaintyCodes} />
    </dd>
  </div>;
}

function QuorumDelivery({ settings, queueLabel }: {
  settings: QuorumDeliverySettings;
  queueLabel: string;
}) {
  const rows = [
    { label: "Delivery limit", setting: settings.deliveryLimit,
      unlimited: settings.deliveryLimit.value?.startsWith("-") },
    { label: "Delivery count basis", setting: settings.deliveryCountBasis },
    { label: "Configured retry type", setting: settings.configuredRetryType },
    { label: "Effective retry type", setting: settings.delayedRetryType },
    { label: "Minimum retry delay", setting: settings.delayedRetryMin, unit: " ms" },
    { label: "Maximum retry delay", setting: settings.delayedRetryMax, unit: " ms" },
    { label: "Consumer acknowledgement timeout", setting: settings.consumerTimeout, unit: " ms" },
    { label: "Disconnected consumer timeout", setting: settings.consumerDisconnectedTimeout, unit: " ms" },
    { label: "Requested dead-letter strategy", setting: settings.deadLetterStrategy },
    { label: "Effective dead-letter strategy", setting: settings.effectiveDeadLetterStrategy },
    { label: "Overflow used for dead-letter strategy", setting: settings.overflow },
  ];
  return <details>
    <summary aria-label={`Quorum delivery for ${queueLabel}`}>Quorum delivery</summary>
    <p className="field-hint">
      Captured configuration. The fate of a particular message and whether a cycle terminates depend on runtime behavior.
    </p>
    <p className="field-hint">
      The acknowledgement timeout sets the queue-level limit for acknowledging a delivery.
      The disconnected consumer timeout controls when deliveries held by consumers on an unreachable node are returned to the queue.
    </p>
    <dl className="details-list queue-limits-settings">
      {settings.brokerVersion !== null && <div><dt>Captured RabbitMQ version</dt><dd>{settings.brokerVersion}</dd></div>}
      {rows.map(({ label, setting, unit, unlimited }) => {
        let valueLabel: string | undefined;
        if (unlimited) valueLabel = `Unlimited (${setting.value})`;
        else if (setting.value === "disabled") valueLabel = "Disabled";
        else if (setting.status === "known" && setting.value === null) valueLabel = "Value withheld";
        return <QueueSetting key={label} label={label} setting={setting} unit={unit}
          evidenceUnit={unit} valueLabel={valueLabel} showUncertaintyCodes />;
      })}
    </dl>
    {settings.issues.length > 0 && <ul aria-label="Quorum delivery issues" className="queue-limit-evidence">
      {settings.issues.map((issue) => <li key={issue}>{QUORUM_ISSUE_LABELS[issue]} <code>{issue}</code></li>)}
    </ul>}
  </details>;
}

function QueueSettings({ row }: { row: QueueLimitsRow }) {
  const streamSettings = [
    { label: "Stream segment size at creation", setting: row.streamMaxSegmentSizeBytes, unit: " bytes" },
    { label: "Stream initial offset (log position)", setting: row.streamInitialOffset },
  ];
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
      {streamSettings.map(({ label, setting, unit }) => setting && <div key={label}>
        <dt>{label}</dt>
        <dd><StreamCreationEvidence label={label} setting={setting} unit={unit} /></dd>
      </div>)}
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
      <p className="field-hint">Effective settings and evidence from the selected capture, across all virtual hosts.</p>
      <form className="routing-form" onSubmit={(event) => {
        event.preventDefault();
        void loadPage({ name, vhost, offset: 0 });
      }}>
        <div className="report-filters">
          <label className="routing-field">Virtual Host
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
          {page.items.map((row) => {
            const queueLabel = `${row.name} · vhost ${row.vhost || "(empty)"}`;
            return <li key={row.nodeId}>
              <div className="routing-coverage-row">
                <ResourceNavigation label={queueLabel}
                  visibility={resourceVisibility(row.nodeId)} onNavigate={() => onNavigateResource(row.nodeId)} />
                <strong>{row.queueType}{row.streamRetentionStatus && ` · ${RETENTION_LABELS[row.streamRetentionStatus]}`}</strong>
              </div>
              <QueueSettings row={row} />
              {row.quorumDelivery && <QuorumDelivery settings={row.quorumDelivery} queueLabel={queueLabel} />}
            </li>;
          })}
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
