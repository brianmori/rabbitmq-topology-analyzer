import { useEffect, useRef, useState } from "react";

import { fetchComparisonPage } from "../api/topology";
import { comparisonPageError, comparisonPageStatus, gapLabels, type ComparisonPageState } from "../operations/comparisons";
import { ROUTING_EXPECTATIONS, ROUTING_OPEN_BRANCH_MESSAGE, ROUTING_UNCERTAINTY_LABELS, routingKeyLabel } from "../operations/routing";
import type {
  CaptureComparison, ComparisonCategory, ComparisonCategorySummary, ComparisonExpectation, ComparisonPage,
  ComparisonPolicyCheck,
  ComparisonResource, ComparisonRoutingOutcome, ComparisonRow, EffectiveQueueSetting, PrincipalComparisonRow,
  SelectionObservation, StreamEvidenceCategory, StreamEvidenceSetting,
} from "../types/comparisons";
import type { QueueLimitSetting, QueueLimitStatus } from "../types/topology";
import { QueueSettingEvidence, StreamCreationEvidence } from "./QueueSettingEvidence";
import { ComparisonGaps, ComparisonPager } from "./ComparisonEvidence";
import { ComparisonPublication, PublicationChange } from "./ComparisonPublication";
import { ComparePermissionExplanation } from "./PermissionExplanation";
import { PermissionSectionGaps, PrincipalComparisonDetails, PrincipalComparisonSummary } from "./PrincipalComparison";
import { VhostCapacityComparison } from "./VhostCapacityComparison";
import { PolicyCheckComparison } from "./PolicyCheckComparison";
import { QuorumComparison } from "./QuorumComparison";
import { PublicationIssue } from "./PublicationEvidence";

const streamEvidenceLabels: Record<StreamEvidenceCategory, string> = {
  stream_evidence_changed: "Changed inputs",
  stream_evidence_conflicts: "Conflicts",
  stream_evidence_unavailable: "Unavailable inputs",
};
const streamEvidenceEmpty: Record<StreamEvidenceCategory, string> = {
  stream_evidence_changed: "No changed stream inputs were reported.",
  stream_evidence_conflicts: "No stream conflicts were reported.",
  stream_evidence_unavailable: "No unavailable stream inputs were reported.",
};
const streamSettings: Record<StreamEvidenceSetting, { label: string; unit?: string }> = {
  stream_initial_offset: { label: "Stream initial offset (log position)" },
  stream_max_segment_size_bytes: { label: "Maximum stream segment size", unit: " bytes" },
};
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
  vhost_capacity: "Virtual host capacity",
  quorum_placement: "Quorum placement",
  quorum_domains: "Quorum failure-domain assignments",
  quorum_scenario: "Quorum failure scenario",
  publication_queues: "Publication queues",
  publication_before_issues: "Before publication routing issues",
  publication_after_issues: "After publication routing issues",
  principals: "Grants and management tags",
  ...streamEvidenceLabels,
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
  delivery_limit: { label: "Delivery limit", unit: "" },
  delivery_count_basis: { label: "Delivery count basis", unit: "" },
  delayed_retry_type: { label: "Effective retry type", unit: "" },
  delayed_retry_min: { label: "Minimum retry delay", unit: " ms" },
  delayed_retry_max: { label: "Maximum retry delay", unit: " ms" },
  consumer_timeout: { label: "Consumer acknowledgement timeout", unit: " ms" },
  consumer_disconnected_timeout: { label: "Disconnected consumer timeout", unit: " ms" },
  effective_dead_letter_strategy: { label: "Effective dead-letter strategy", unit: "" },
};
const queueSettingStates: Record<QueueLimitStatus, string> = {
  known: "Value omitted",
  unset: "Unset",
  unknown: "Unknown",
  not_applicable: "Inapplicable",
};

function words(code: string) {
  return code.replaceAll("_", " ");
}

function nameLabel(name: string | null) {
  if (name === null) return "(name withheld)";
  return name === "" ? "Unnamed default exchange" : `“${name}”`;
}

function queueLabel({ name, vhost }: { name: string | null; vhost: string | null }) {
  return `Queue ${name === null ? "(name withheld)" : `“${name}”`} in vhost ${vhost === null ? "(name withheld)" : `“${vhost}”`}`;
}

function resourceLabel({ kind, name, vhost }: ComparisonResource) {
  return `${kind} ${nameLabel(name)} in ${vhost ?? "(vhost withheld)"}`;
}

function selectionLabel(selection: SelectionObservation) {
  if (selection.status === "selected") return selection.policyName ?? "Policy name withheld";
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
    if (name === "dead_letter_exchange") label = nameLabel(value);
    else if (name === "delivery_limit" && value.startsWith("-")) label = `Unlimited (${value})`;
    else label = `${value}${queueSettings[name].unit}`;
  }
  return <div>
    <dt>{side}</dt>
    <dd>
      <strong>{label}</strong>
      <QueueSettingEvidence label={side} setting={setting} />
    </dd>
  </div>;
}

function ChangeRow({ row, category, onOpenPrincipal }: {
  row: ComparisonRow;
  category: ComparisonCategory;
  onOpenPrincipal: (principal: PrincipalComparisonRow, opener: HTMLButtonElement) => void;
}) {
  switch (row.type) {
    case "principal":
      return <PrincipalComparisonSummary row={row} onOpen={onOpenPrincipal} />;
    case "vhost_capacity":
      return <VhostCapacityComparison row={row} />;
    case "quorum_placement":
    case "quorum_domain":
    case "quorum_scenario":
      return <QuorumComparison row={row} />;
    case "publication_change":
      return <PublicationChange row={row} />;
    case "publication_issue":
      return <PublicationIssue row={row} />;
    case "binding":
      return <>
        <strong>{row.change === "added" ? "Added binding" : "Removed binding"}:</strong>{" "}
        {resourceLabel(row.source)} → {resourceLabel(row.target)}
        <span>Routing key: {row.routingKey === null ? "Unavailable" : routingKeyLabel(row.routingKey)}</span>
      </>;
    case "policy_selection":
      return <>
        <strong>{row.change === "changed" ? "Changed" : "Evidence unavailable"}</strong>{" "}
        {resourceLabel(row.resource)} · {row.policyKind} policy
        {row.before.status === "not_captured" && row.after.status === "not_captured"
          ? <span>Selection unavailable in both captures.</span>
          : <span>Before: {selectionLabel(row.before)} · After: {selectionLabel(row.after)}</span>}
      </>;
    case "effective_queue_setting":
      return <>
        <strong>{queueSettings[row.setting].label}</strong>{" · "}
        {row.change === "changed" ? "Confirmed change" : "Evidence unavailable"}
        <span>{queueLabel(row.queue)}</span>
        <dl className="comparison-columns comparison-setting-values">
          <QueueSettingSide side="Before" name={row.setting} setting={row.before} />
          <QueueSettingSide side="After" name={row.setting} setting={row.after} />
        </dl>
      </>;
    case "stream_evidence": {
      const { label, unit } = streamSettings[row.setting];
      return <>
        <strong>{label}</strong>
        <span>{queueLabel(row.queue)}</span>
        <dl className="comparison-columns comparison-setting-values">
          <div>
            <dt>Before</dt>
            <dd><StreamCreationEvidence label="Before" setting={row.before} unit={unit} /></dd>
          </div>
          <div>
            <dt>After</dt>
            <dd><StreamCreationEvidence label="After" setting={row.after} unit={unit} /></dd>
          </div>
        </dl>
      </>;
    }
    case "declaration": {
      const vhost = row.vhost ?? "(vhost withheld)";
      return <>
        <strong>{{ added: "Added", removed: "Removed", attributes: "Declaration fields" }[row.change]}</strong>{" "}
        {category === "vhosts" ? vhost : `${nameLabel(row.name)} in ${vhost}`}
        {row.changedFields.length > 0 && <span>Changed: {row.changedFields.map(words).join(", ")}</span>}
        {row.indeterminateFields.length > 0 && <span>Unavailable: {row.indeterminateFields.map(words).join(", ")}</span>}
      </>;
    }
  }
}

function isStreamEvidence(category: ComparisonCategory): category is StreamEvidenceCategory {
  return Object.hasOwn(streamEvidenceLabels, category);
}

function categoryOption(item: ComparisonCategorySummary) {
  return <option key={item.category} value={item.category}>
    {categoryLabels[item.category]} ({item.count} {item.count === 1 ? "row" : "rows"})
  </option>;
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

export function ComparisonResults({ result, expectation, policyCheck }: {
  result: CaptureComparison;
  expectation: ComparisonExpectation | null;
  policyCheck?: ComparisonPolicyCheck | null;
}) {
  const [category, setCategory] = useState<ComparisonCategory>(() =>
    result.publicationReachability ? "publication_queues"
    : result.categories.find((item) => item.category === "quorum_placement")?.category
    ?? result.categories.find((item) => item.category === "bindings" && item.count > 0)?.category
    ?? result.categories.find((item) => item.count > 0)?.category ?? "bindings");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<ComparisonPageState<ComparisonPage>>({ kind: "loading" });
  const [principal, setPrincipal] = useState<PrincipalComparisonRow>();
  const summary = result.categories.find((item) => item.category === category);
  const streamCategories = result.categories.filter((item) => isStreamEvidence(item.category));
  const streamEvidence = isStreamEvidence(category);
  const heading = useRef<HTMLHeadingElement>(null);
  const principalOpener = useRef<HTMLButtonElement | null>(null);

  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (principal || !principalOpener.current) return;
    principalOpener.current.focus();
    principalOpener.current = null;
  }, [principal]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchComparisonPage(result.comparisonId, category, offset, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) setState({ kind: "ready", page });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setState(comparisonPageError(error));
      },
    );
    return () => controller.abort();
  }, [result.comparisonId, category, offset, retry]);

  const page = state.kind === "ready" ? state.page : null;
  const empty = streamEvidence ? streamEvidenceEmpty[category]
    : category === "publication_queues" ? "No queue destinations were reported."
    : category === "publication_before_issues" || category === "publication_after_issues" ? "No routing issues reported."
    : summary?.indeterminate ? "No differences could be confirmed." : "No differences found.";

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
    {result.policyCheck && policyCheck && <PolicyCheckComparison check={policyCheck} result={result.policyCheck} />}
    {result.permissionOperation && <ComparePermissionExplanation comparison={result.permissionOperation} />}
    {result.publicationReachability && <ComparisonPublication summary={result.publicationReachability} />}
    <label className="comparison-category">
      Result category
      <select value={category} onChange={(event) => {
        principalOpener.current = null;
        setPrincipal(undefined);
        setState({ kind: "loading" });
        setCategory(event.target.value as ComparisonCategory);
        setOffset(0);
      }}>
        {result.categories.filter((item) => !isStreamEvidence(item.category)).map(categoryOption)}
        {streamCategories.length > 0 && <optgroup label="Stream evidence">{streamCategories.map(categoryOption)}</optgroup>}
      </select>
    </label>
    {principal && <PrincipalComparisonDetails key={principal.principalIndex} result={result}
      principal={principal} onBack={() => setPrincipal(undefined)} />}
    <div hidden={!!principal}>
    {streamEvidence && <>
      <h4>Stream evidence</h4>
      <p>A stream can be recreated under the same name. Matching inputs cannot establish the value used at creation.
        A row can appear in more than one view.</p>
    </>}
    {category === "quorum_scenario" && <p>Both captures use the same hypothetical losses and their own domain assignments.</p>}
    {category === "vhost_capacity" && <p>Queue counts describe captured declarations, including streams.
      Live connection usage and available broker capacity require live evidence.</p>}
    {category === "principals" ? <PermissionSectionGaps evidence={result.permissionEvidence} />
      : summary?.indeterminate && <div className="capture-dialog__notice comparison-limitations">
      <strong>Incomplete evidence</strong>
      {summary.beforeGaps.length === 0 && summary.afterGaps.length === 0 && <p>{streamEvidence
        ? "Some stream evidence disagrees or is unavailable."
        : "Some rows show details that could not be compared."}</p>}
      <ComparisonGaps {...summary} />
    </div>}
    {state.kind === "error" && <>
      <p role="alert">{state.message}</p>
      {!state.expired && <button type="button" className="secondary-button" onClick={() => {
        heading.current?.focus();
        setState({ kind: "loading" });
        setRetry((previous) => previous + 1);
      }}>Retry page</button>}
    </>}
    <ComparisonPager offset={offset} total={summary?.count ?? 0} status={state.kind === "loading"
      ? "Loading result rows…" : page ? comparisonPageStatus(page, empty) : undefined}
      onPage={(next) => { setState({ kind: "loading" }); setOffset(next); }} />
    {page && page.items.length > 0 && <ol className="comparison-changes" start={page.offset + 1}>
      {page.items.map((row, index) => <li key={page.offset + index}><ChangeRow row={row} category={page.category}
        onOpenPrincipal={(selected, opener) => {
          principalOpener.current = opener;
          setPrincipal(selected);
        }} /></li>)}
    </ol>}
    </div>
  </section>;
}
