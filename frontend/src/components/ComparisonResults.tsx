import { useEffect, useRef, useState } from "react";

import { ApiError, fetchComparisonPage } from "../api/topology";
import { ROUTING_EXPECTATIONS, ROUTING_OPEN_BRANCH_MESSAGE, ROUTING_UNCERTAINTY_LABELS, routingKeyLabel } from "../operations/routing";
import type {
  CaptureComparison, ComparisonCategory, ComparisonExpectation, ComparisonPage,
  ComparisonRoutingOutcome, ComparisonRow, SelectionObservation,
} from "../types/comparisons";

const categoryLabels: Record<ComparisonCategory, string> = {
  vhosts: "Virtual hosts",
  queues: "Queues",
  exchanges: "Exchanges",
  shovels: "Shovels",
  regular_policies: "Regular policies",
  operator_policies: "Operator policies",
  bindings: "Bindings",
  policy_selections: "Observed policy selections",
};
const PAGE_SIZE = 20;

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

function ChangeRow({ row }: { row: ComparisonRow }) {
  switch (row.type) {
    case "binding":
      return <>
        <strong>{row.change === "added" ? "Added" : "Removed"}</strong>{" "}
        {row.source.kind} {nameLabel(row.source.name)} in {row.source.vhost} →{" "}
        {row.target.kind} {nameLabel(row.target.name)} in {row.target.vhost}
        <span>Routing key: {row.routingKey === null ? "Unavailable" : routingKeyLabel(row.routingKey)}</span>
      </>;
    case "policy_selection":
      return <>
        <strong>{row.change === "changed" ? "Changed" : "Evidence unavailable"}</strong>{" "}
        {row.resource.kind} {nameLabel(row.resource.name)} in {row.resource.vhost} · {row.policyKind} policy
        <span>Before: {selectionLabel(row.before)} · After: {selectionLabel(row.after)}</span>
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
  return <div>
    <strong>{side}: <span className="comparison-verdict">{outcome.verdict}</span></strong>
    {outcome.originStatus === "missing" && <div>Origin exchange missing</div>}
    {outcome.originStatus === "internal" && <div>Origin is an internal exchange</div>}
    {outcome.openBranch && <div>{ROUTING_OPEN_BRANCH_MESSAGE}</div>}
    {outcome.gaps.map((code) => <div key={code}>{words(code)}</div>)}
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
      ? "The captured broker cluster IDs match."
      : "Same-cluster identity was confirmed by the analyst."}</p>
    {result.routing && expectation && <section aria-labelledby="comparison-routing-title">
      <h4 id="comparison-routing-title">Routing expectation</h4>
      <p>{ROUTING_EXPECTATIONS[expectation.expectation]} · {nameLabel(expectation.originExchange)} in{" "}
        {expectation.originVhost} · Key: {routingKeyLabel(expectation.routingKey)}</p>
      {expectation.queues.length > 0 && <p>Queues: {expectation.queues.map((queue) => `${queue.name} in ${queue.vhost}`).join(", ")}</p>}
      <div className="comparison-columns" aria-live="polite">
        <Verdict side="Before" outcome={result.routing.before} />
        <Verdict side="After" outcome={result.routing.after} />
      </div>
    </section>}
    <label className="comparison-category">
      Change category
      <select value={category} onChange={(event) => {
        setState({ kind: "loading" });
        setCategory(event.target.value as ComparisonCategory);
        setOffset(0);
      }}>
        {result.categories.map((item) => <option key={item.category} value={item.category}>
          {categoryLabels[item.category]} ({item.count}){item.indeterminate ? " · incomplete evidence" : ""}
        </option>)}
      </select>
    </label>
    {summary?.indeterminate && <p className="capture-dialog__notice">
      Some differences could not be determined from the captured evidence.
      {summary.beforeGaps.length > 0 && <span>Before: {summary.beforeGaps.map(words).join(", ")}</span>}
      {summary.afterGaps.length > 0 && <span>After: {summary.afterGaps.map(words).join(", ")}</span>}
    </p>}
    {state.kind === "loading" && <p role="status">Loading changes…</p>}
    {state.kind === "error" && <>
      <p role="alert">{state.message}</p>
      {!state.expired && <button type="button" className="secondary-button" onClick={() => {
        setState({ kind: "loading" });
        setRetry((previous) => previous + 1);
      }}>Retry page</button>}
    </>}
    {page && (page.total === 0 ? <p role="status">No differences established in this category.</p> : <>
      <p role="status">Showing {page.offset + 1}–{page.offset + page.items.length} of {page.total}</p>
      <ol className="comparison-changes" start={page.offset + 1}>
        {page.items.map((row, index) => <li key={page.offset + index}><ChangeRow row={row} /></li>)}
      </ol>
    </>)}
    {summary && summary.count > PAGE_SIZE && <nav className="comparison-actions" aria-label="Change pages">
      <button type="button" className="secondary-button" disabled={offset === 0} onClick={() => {
        setState({ kind: "loading" });
        setOffset(Math.max(0, offset - PAGE_SIZE));
      }}>Previous</button>
      <button type="button" className="secondary-button" disabled={offset + PAGE_SIZE >= summary.count} onClick={() => {
        setState({ kind: "loading" });
        setOffset(offset + PAGE_SIZE);
      }}>Next</button>
    </nav>}
  </section>;
}
