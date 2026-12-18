import { useEffect, useId, useRef, useState } from "react";

import { fetchPrincipalComparisonPage } from "../api/topology";
import { comparisonPageError, comparisonPageStatus, type ComparisonPageState } from "../operations/comparisons";
import type {
  CaptureComparison, GrantExposureCounts, GrantFieldChange, GrantSideStatus, ManagementTagSummary,
  PrincipalComparisonPage, PrincipalComparisonRow, PrincipalDetailKind, PrincipalDetailRow,
} from "../types/comparisons";
import { Pattern } from "./PermissionsReportParts";
import { ComparisonGaps, ComparisonPager } from "./ComparisonEvidence";

const kindLabels: Record<PrincipalDetailKind, string> = {
  ordinary: "Ordinary grants",
  topic: "Topic grants",
  management_tags: "Management tags",
};
const countLabels: ReadonlyArray<[keyof GrantExposureCounts, string]> = [
  ["ordinaryGrants", "Distinct ordinary grants"],
  ["topicGrants", "Distinct topic grants"],
  ["ordinaryWildcards", "Confirmed ordinary wildcard fields"],
  ["topicWildcards", "Confirmed topic wildcard fields"],
];
const fields = { configure: "Configure", write: "Write", read: "Read" } as const;
const grantLabels = { added: "Grant added", removed: "Grant removed", changed: "Grant changed",
  ambiguous: "Conflicting grant declarations" } as const;
const sideLabels: Record<GrantSideStatus, string> = {
  not_captured: "Section not captured", absent: "Grant absent", captured: "Grant captured", conflicting: "Conflicting candidates",
};
const tagLabels = { added: "Tag added", removed: "Tag removed",
  captured_before: "Tag captured Before", captured_after: "Tag captured After" } as const;

export function PermissionSectionGaps({ evidence }: { evidence: CaptureComparison["permissionEvidence"] }) {
  const sections = [
    ["Ordinary grants", evidence.ordinary], ["Topic grants", evidence.topic], ["Users and management tags", evidence.users],
  ] as const;
  if (sections.every(([, gaps]) => gaps.beforeGaps.length + gaps.afterGaps.length === 0)) return null;
  return <div className="capture-dialog__notice comparison-limitations">
    <strong>Incomplete evidence</strong>
    {sections.map(([label, gaps]) => gaps.beforeGaps.length + gaps.afterGaps.length > 0 && <section key={label}>
      <h4>{label}</h4>
      <ComparisonGaps {...gaps} />
    </section>)}
  </div>;
}

function principalName(row: PrincipalComparisonRow) {
  return row.name === null ? "Principal name omitted" : row.name || "Empty principal name";
}

export function PrincipalComparisonSummary({ row, onOpen }: {
  row: PrincipalComparisonRow;
  onOpen: (row: PrincipalComparisonRow, opener: HTMLButtonElement) => void;
}) {
  return <>
    <strong className="comparison-capture-text">{principalName(row)}</strong>
    <table className="comparison-evidence-table">
      <caption className="visually-hidden">Captured grant evidence in shared virtual hosts</caption>
      <thead><tr><th scope="col">Grant evidence</th><th scope="col">Before</th><th scope="col">After</th></tr></thead>
      <tbody>{countLabels.map(([key, label]) => <tr key={key}>
        <th scope="row">{label}</th>
        <td>{row.before[key] ?? "Not captured"}</td><td>{row.after[key] ?? "Not captured"}</td>
      </tr>)}</tbody>
    </table>
    {row.managementTags && <p>{row.managementTags.addedCount === null || row.managementTags.removedCount === null
      ? "Management tag evidence unavailable on one or both sides."
      : `Management tags · ${row.managementTags.addedCount} added, ${row.managementTags.removedCount} removed`}</p>}
    <button type="button" className="secondary-button" onClick={(event) => onOpen(row, event.currentTarget)}
      aria-label={`Inspect changes for ${principalName(row)}`}>Inspect changes</button>
  </>;
}

function TagSummary({ summary }: { summary: ManagementTagSummary | null }) {
  if (!summary) return null;
  return <div className="comparison-limitations">
    <p>Management tags apply at cluster scope.</p>
    <p>Before · {summary.beforeCount === null ? "Unavailable" : `${summary.beforeCount} captured tags`}</p>
    <p>After · {summary.afterCount === null ? "Unavailable" : `${summary.afterCount} captured tags`}</p>
    <ComparisonGaps {...summary} />
  </div>;
}

function FieldChange({ change }: { change: GrantFieldChange }) {
  return <div>
    <strong>{fields[change.field]}</strong>
    {change.enteredWildcard && <span> · Entered literal wildcard</span>}
    {change.leftWildcard && <span> · Left literal wildcard</span>}
    <dl className="comparison-columns principal-patterns">
      <Pattern label="Before" pattern={{ text: change.before, isWildcard: false }} absent={change.before === null && !change.beforeOmitted} />
      <Pattern label="After" pattern={{ text: change.after, isWildcard: false }} absent={change.after === null && !change.afterOmitted} />
    </dl>
  </div>;
}

function EvidenceRow({ row, kind }: { row: PrincipalDetailRow; kind: PrincipalDetailKind }) {
  if (row.type === "tag") return <div className="comparison-capture-text">
    <strong>{tagLabels[row.change]}</strong> · {row.name ?? "Tag name omitted"}
  </div>;
  return <>
    <strong>{row.type === "grant_change" ? grantLabels[row.change]
      : `${row.side === "before" ? "Before" : "After"} candidate ${row.candidateNumber} of ${row.candidateCount}`}</strong>
    <p>Virtual host <code className="comparison-capture-text">{row.vhost ?? "Name omitted"}</code>
      {kind === "topic" && <> · Exchange <code className="comparison-capture-text">
        {row.exchange === "" ? "Unnamed default exchange" : row.exchange ?? "Name omitted"}
      </code></>}
    </p>
    {row.type === "grant_change" ? <>
      <p>Before · {sideLabels[row.beforeStatus]} · After · {sideLabels[row.afterStatus]}</p>
      {row.fields.map((change) => <FieldChange key={change.field} change={change} />)}
    </> : <dl className="principal-patterns">
      {row.patterns.map((pattern) => <Pattern key={pattern.field} label={fields[pattern.field]} pattern={pattern} />)}
    </dl>}
  </>;
}

export function PrincipalComparisonDetails({ result, principal, onBack }: {
  result: CaptureComparison;
  principal: PrincipalComparisonRow;
  onBack: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const [kind, setKind] = useState<PrincipalDetailKind>(() => principal.ordinaryRowCount > 0 ? "ordinary"
    : principal.topicRowCount > 0 ? "topic" : "management_tags");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<ComparisonPageState<PrincipalComparisonPage>>({ kind: "loading" });
  const counts = { ordinary: principal.ordinaryRowCount, topic: principal.topicRowCount, management_tags: principal.tagRowCount };
  const reportId = result.comparisonId;
  const principalIndex = principal.principalIndex;

  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    void fetchPrincipalComparisonPage(reportId, principalIndex, kind, offset, controller.signal).then(
      (page) => { if (!controller.signal.aborted) setState({ kind: "ready", page }); },
      (error: unknown) => { if (!controller.signal.aborted) setState(comparisonPageError(error)); },
    );
    return () => controller.abort();
  }, [reportId, principalIndex, kind, offset, retry]);

  const page = state.kind === "ready" ? state.page : null;
  const sectionGaps = kind === "ordinary" ? result.permissionEvidence.ordinary : result.permissionEvidence.topic;
  const gaps = {
    beforeGaps: sectionGaps.beforeGaps.filter((code) => code !== "ambiguous_declaration"),
    afterGaps: sectionGaps.afterGaps.filter((code) => code !== "ambiguous_declaration"),
  };
  const empty = kind === "management_tags"
    ? (principal.managementTags?.addedCount === null ? "No comparable tag membership." : "No tag membership differences found.")
    : gaps.beforeGaps.length + gaps.afterGaps.length > 0 ? "No grant differences could be confirmed." : "No grant differences found.";

  return <section aria-labelledby={headingId} className="comparison-principal-detail">
    <h4 ref={heading} id={headingId} tabIndex={-1} className="comparison-capture-text">{principalName(principal)}</h4>
    <button type="button" className="secondary-button" onClick={onBack}>Back to principals</button>
    <label className="comparison-category">Principal evidence
      <select value={kind} onChange={(event) => {
        setState({ kind: "loading" });
        setOffset(0);
        setKind(event.target.value as PrincipalDetailKind);
      }}>
        {Object.entries(kindLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select>
    </label>
    {kind === "management_tags" ? <TagSummary summary={principal.managementTags} /> : <ComparisonGaps {...gaps} />}
    {state.kind === "error" && <>
      <p role="alert">{state.message}</p>
      {!state.expired && <button type="button" className="secondary-button" onClick={() => {
        heading.current?.focus();
        setState({ kind: "loading" });
        setRetry((previous) => previous + 1);
      }}>Retry page</button>}
    </>}
    <ComparisonPager offset={offset} total={counts[kind]} onPage={(next) => {
      setState({ kind: "loading" });
      setOffset(next);
    }} status={state.kind === "loading" ? "Loading evidence…" : page ? comparisonPageStatus(page, empty) : undefined} />
    {page && page.items.length > 0 && <ol className="comparison-changes" start={page.offset + 1}>
      {page.items.map((row, index) => <li key={page.offset + index}><EvidenceRow row={row} kind={kind} /></li>)}
    </ol>}
  </section>;
}
