import { useEffect, useRef, useState } from "react";

import { ApiError, fetchComparisonPage } from "../api/topology";
import { ROUTING_EXPECTATIONS, ROUTING_OPEN_BRANCH_MESSAGE, ROUTING_UNCERTAINTY_LABELS, routingKeyLabel } from "../operations/routing";
import type {
  CaptureComparison, ComparisonCategory, ComparisonExpectation, ComparisonGap, ComparisonPage,
  ComparisonRoutingOutcome, ComparisonRow, EffectiveQueueSetting, SelectionObservation,
} from "../types/comparisons";
import type { QueueLimitSetting, QueueLimitStatus } from "../types/topology";
import { QueueSettingEvidence } from "./QueueSettingEvidence";

const categoryLabels: Record<ComparisonCategory, string> = {
  vhosts: "Virtual hosts",
  queues: "Queues",
  exchanges: "Exchanges",
  shovels: "Shovels",
  regular_policies: "Regular policies",
  operator_policies: "Operator policies",
  bindings: "Bindings",
  policy_selections: "Observed policy selections",
  effective_queue_settings: "Effective queue settings",
};
const queueSettings: Record<EffectiveQueueSetting, { label: string; unit: string }> = {
  message_ttl_ms: { label: "Message TTL", unit: " ms" },
  queue_expiry_ms: { label: "Queue expiry", unit: " ms" },
  max_length: { label: "Length limit", unit: " messages" },
  max_length_bytes: { label: "Byte limit", unit: " bytes" },
  overflow: { label: "Overflow mode", unit: "" },
  stream_max_age_ms: { label: "Stream age retention", unit: " ms" },
  stream_max_length_bytes: { label: "Stream byte retention", unit: " bytes" },
  dead_letter_exchange: { label: "Configured dead-letter exchange", unit: "" },
};
const queueSettingStates: Record<QueueLimitStatus, string> = {
  known: "Value omitted",
  unset: "Unset",
  unknown: "Unknown",
  not_applicable: "Inapplicable",
};
const PAGE_SIZE = 20;
const gapLabels: Record<ComparisonGap, string> = {
  outside_shared_scope: "This evidence falls outside the virtual hosts shared by both captures.",
  definitions_not_captured: "The cluster definitions are unavailable.",
  vhosts_not_captured: "The definitions export is missing the virtual hosts section.",
  queues_not_captured: "The definitions export is missing the queues section.",
  exchanges_not_captured: "The definitions export is missing the exchanges section.",
  parameters_not_captured: "The definitions export is missing the parameters section.",
  policies_not_captured: "The definitions export is missing the policies section.",
  bindings_not_captured: "The definitions export is missing the bindings section.",
  binding_arguments_unavailable: "Some bindings have unavailable arguments, which limits which changes can be confirmed.",
  ambiguous_declaration: "The export gives conflicting declarations for the same resource.",
  observations_not_captured: "The queue and exchange observation files were omitted. Add both files to compare observed policy selections.",
  observation_scope_incomplete: "The observation files cover only part of this capture.",
};

function words(code: string) {
  return code.replaceAll("_", " ");
}

function nameLabel(name: string) {
  return name === "" ? "Unnamed default exchange" : `“${name}”`;
}

function selectionLabel(selection: SelectionObservation) {
  if (selection.status === "selected") return selection.policyName;
  return selection.status === "no_selection" ? "No policy selected" : "Selection evidence unavailable";
}

function QueueSettingSide({ side, name, setting }: {
  side: "Before" | "After";
  name: EffectiveQueueSetting;
  setting: QueueLimitSetting;
}) {
  const { value, status } = setting;
  let label = queueSettingStates[status];
  if (value !== null) {
    label = name === "dead_letter_exchange" ? nameLabel(value) : `${value}${queueSettings[name].unit}`;
  }
  return <div>
    <dt>{side}</dt>
    <dd>
      <strong>{label}</strong>
      <QueueSettingEvidence label={side} setting={setting} />
    </dd>
  </div>;
}

function ChangeRow({ row }: { row: ComparisonRow }) {
  switch (row.type) {
    case "binding":
      return <>
        <strong>{row.change === "added" ? "Added binding" : "Removed binding"}:</strong>{" "}
        {row.source.kind} {nameLabel(row.source.name)} in {row.source.vhost} →{" "}
        {row.target.kind} {nameLabel(row.target.name)} in {row.target.vhost}
        <span>Routing key: {row.routingKey === null ? "Unavailable" : routingKeyLabel(row.routingKey)}</span>
      </>;
    case "policy_selection":
      return <>
        <strong>{row.change === "changed" ? "Changed" : "Evidence unavailable"}</strong>{" "}
        {row.resource.kind} {nameLabel(row.resource.name)} in {row.resource.vhost} · {row.policyKind} policy
        {row.before.status === "not_captured" && row.after.status === "not_captured"
          ? <span>Selection unavailable in both captures.</span>
          : <span>Before: {selectionLabel(row.before)} · After: {selectionLabel(row.after)}</span>}
      </>;
    case "effective_queue_setting":
      return <>
        <strong>{queueSettings[row.setting].label}</strong>{" · "}
        {row.change === "changed" ? "Confirmed change" : "Evidence unavailable"}
        <span>Queue “{row.queue.name}” in vhost “{row.queue.vhost}”</span>
        <dl className="comparison-columns comparison-setting-values">
          <QueueSettingSide side="Before" name={row.setting} setting={row.before} />
          <QueueSettingSide side="After" name={row.setting} setting={row.after} />
        </dl>
      </>;
    case "declaration":
      return <>
        <strong>{{ added: "Added", removed: "Removed", attributes: "Declaration fields" }[row.change]}</strong>{" "}
        {row.name === null ? row.vhost : `${nameLabel(row.name)} in ${row.vhost}`}
        {row.changedFields.length > 0 && <span>Changed: {row.changedFields.map(words).join(", ")}</span>}
        {row.indeterminateFields.length > 0 && <span>Unavailable: {row.indeterminateFields.map(words).join(", ")}</span>}
      </>;
  }
}

function Verdict({ side, outcome }: { side: string; outcome: ComparisonRoutingOutcome }) {
  return <div className="comparison-outcome">
    <strong>{side}: <span className={`comparison-verdict comparison-verdict--${outcome.verdict}`}>{outcome.verdict}</span></strong>
    {outcome.originStatus === "missing" && <div>The publication exchange is missing from this capture.</div>}
    {outcome.originStatus === "internal" && <div>An internal exchange cannot accept a direct publication.</div>}
    {outcome.openBranch && <div>{ROUTING_OPEN_BRANCH_MESSAGE}</div>}
    {outcome.gaps.map((code) => <div key={code}>{gapLabels[code]}</div>)}
    {outcome.uncertainties.map((code) => <div key={code}>{ROUTING_UNCERTAINTY_LABELS[code]}</div>)}
  </div>;
}

type PageState = { kind: "loading" } | { kind: "ready"; page: ComparisonPage }
  | { kind: "error"; message: string; expired: boolean };

export function ComparisonResults({ result, expectation }: {
  result: CaptureComparison;
  expectation: ComparisonExpectation | null;
}) {
  const [category, setCategory] = useState<ComparisonCategory>(() =>
    result.categories.find((item) => item.category === "bindings" && item.count > 0)?.category
    ?? result.categories.find((item) => item.count > 0)?.category ?? "bindings");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<PageState>({ kind: "loading" });
  const summary = result.categories.find((item) => item.category === category);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => { heading.current?.focus(); }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchComparisonPage(result.comparisonId, category, offset, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) setState({ kind: "ready", page });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const expired = error instanceof ApiError && error.status === 404;
        setState({ kind: "error", expired, message: expired
          ? "This comparison has expired. Submit the captures again to regenerate the report."
          : "The result page could not be loaded." });
      },
    );
    return () => controller.abort();
  }, [result.comparisonId, category, offset, retry]);

  const page = state.kind === "ready" ? state.page : null;

  return <section className="comparison-results" aria-labelledby="comparison-result-title">
    <h3 id="comparison-result-title" ref={heading} tabIndex={-1}>Comparison results</h3>
    <p>{result.clusterIdentity === "captured"
      ? "The broker cluster IDs match."
      : "The comparison uses your same-cluster confirmation."}</p>
    {result.routing && expectation && <section aria-labelledby="comparison-routing-title">
      <h4 id="comparison-routing-title">Routing expectation</h4>
      <p>{ROUTING_EXPECTATIONS[expectation.expectation]}</p>
      <p>Publish to {nameLabel(expectation.originExchange)} in virtual host “{expectation.originVhost}”.{" "}
        Routing key: {routingKeyLabel(expectation.routingKey)}.</p>
      {expectation.queues.length > 0 && <p>Queues: {expectation.queues.map((queue) => `${nameLabel(queue.name)} in ${queue.vhost}`).join(", ")}</p>}
      <div className="comparison-columns" aria-live="polite">
        <Verdict side="Before" outcome={result.routing.before} />
        <Verdict side="After" outcome={result.routing.after} />
      </div>
    </section>}
    <label className="comparison-category">
      Result category
      <select value={category} onChange={(event) => {
        setState({ kind: "loading" });
        setCategory(event.target.value as ComparisonCategory);
        setOffset(0);
      }}>
        {result.categories.map((item) => <option key={item.category} value={item.category}>
          {categoryLabels[item.category]} ({item.count} {item.count === 1 ? "row" : "rows"})
        </option>)}
      </select>
    </label>
    {summary?.indeterminate && <div className="capture-dialog__notice comparison-limitations">
      <strong>Incomplete evidence</strong>
      {summary.beforeGaps.length === 0 && summary.afterGaps.length === 0 && <p>Some rows show details that could not be compared.</p>}
      {summary.beforeGaps.map((code) => <p key={code}>
        <strong>{summary.afterGaps.includes(code) ? "Both captures:" : "Before:"}</strong> {gapLabels[code]}
      </p>)}
      {summary.afterGaps.filter((code) => !summary.beforeGaps.includes(code)).map((code) => <p key={code}>
        <strong>After:</strong> {gapLabels[code]}
      </p>)}
    </div>}
    {state.kind === "error" && <>
      <p role="alert">{state.message}</p>
      {!state.expired && <button type="button" className="secondary-button" onClick={() => {
        setState({ kind: "loading" });
        setRetry((previous) => previous + 1);
      }}>Retry page</button>}
    </>}
    <div className="comparison-page-controls">
      <p role="status">
        {state.kind === "loading" && "Loading result rows…"}
        {page && (page.total === 0
          ? (summary?.indeterminate ? "No differences could be confirmed." : "No differences found.")
          : page.items.length === 1
            ? `Row ${page.offset + 1} of ${page.total}`
            : `Rows ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`)}
      </p>
      {summary && summary.count > PAGE_SIZE && <nav className="comparison-actions" aria-label="Result pages">
        <button type="button" className="secondary-button" aria-disabled={offset === 0} onClick={() => {
          if (offset === 0) return;
          setState({ kind: "loading" });
          setOffset(Math.max(0, offset - PAGE_SIZE));
        }}>Previous</button>
        <button type="button" className="secondary-button" aria-disabled={offset + PAGE_SIZE >= summary.count} onClick={() => {
          if (offset + PAGE_SIZE >= summary.count) return;
          setState({ kind: "loading" });
          setOffset(offset + PAGE_SIZE);
        }}>Next</button>
      </nav>}
    </div>
    {page && page.items.length > 0 && <ol className="comparison-changes" start={page.offset + 1}>
      {page.items.map((row, index) => <li key={page.offset + index}><ChangeRow row={row} /></li>)}
    </ol>}
  </section>;
}
