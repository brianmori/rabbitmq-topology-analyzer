import { publicationResourceLabel, publicationStatus, structuralLabel } from "../operations/publication";
import type { PublicationChangeRow, PublicationComparison } from "../types/publication";
import { PublicationOverview, PublicationScope } from "./PublicationEvidence";

const changeLabels = { gained: "Reachability gained", lost: "Reachability lost", undetermined: "Change undetermined" };

export function PublicationChange({ row }: { row: PublicationChangeRow }) {
  return <>
    <strong className="comparison-capture-text">{publicationResourceLabel(row.queue)}</strong>
    {row.change && <span>{changeLabels[row.change]}</span>}
    <dl className="comparison-columns comparison-setting-values">
      <div><dt>Before</dt><dd>{publicationStatus[row.before]} · {structuralLabel(row.beforeStructural)}</dd></div>
      <div><dt>After</dt><dd>{publicationStatus[row.after]} · {structuralLabel(row.afterStructural)}</dd></div>
    </dl>
  </>;
}

export function ComparisonPublication({ summary }: { summary: PublicationComparison }) {
  return <section className="comparison-policy" aria-labelledby="comparison-publication-title">
    <h4 id="comparison-publication-title">Publication reachability comparison</h4>
    <PublicationScope />
    <p>{summary.gainedCount} gained · {summary.lostCount} lost · {summary.undeterminedCount} undetermined</p>
    <div className="comparison-columns">
      <section aria-label="Before publication evidence"><h5>Before</h5><PublicationOverview publication={summary.before} /></section>
      <section aria-label="After publication evidence"><h5>After</h5><PublicationOverview publication={summary.after} /></section>
    </div>
  </section>;
}
