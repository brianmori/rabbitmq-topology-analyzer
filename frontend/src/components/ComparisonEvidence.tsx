import { gapLabels } from "../operations/comparisons";
import type { ComparisonSideGaps } from "../types/comparisons";

const PAGE_SIZE = 20;

export function ComparisonGaps({ beforeGaps, afterGaps }: ComparisonSideGaps) {
  return <>
    {beforeGaps.map((code) => <p key={code}>
      <strong>{afterGaps.includes(code) ? "Both captures:" : "Before:"}</strong> {gapLabels[code]}
    </p>)}
    {afterGaps.filter((code) => !beforeGaps.includes(code)).map((code) => <p key={code}>
      <strong>After:</strong> {gapLabels[code]}
    </p>)}
  </>;
}

export function ComparisonPager({ offset, total, status, onPage }: {
  offset: number; total: number; status: string | undefined; onPage: (offset: number) => void;
}) {
  const hasNext = offset + PAGE_SIZE < total;
  return <div className="comparison-page-controls">
    <p role="status">{status}</p>
    {total > PAGE_SIZE && <nav className="comparison-actions" aria-label="Result pages">
      <button type="button" className="secondary-button" aria-disabled={offset === 0} onClick={() => {
        if (offset > 0) onPage(Math.max(0, offset - PAGE_SIZE));
      }}>Previous</button>
      <button type="button" className="secondary-button" aria-disabled={!hasNext} onClick={() => {
        if (hasNext) onPage(offset + PAGE_SIZE);
      }}>Next</button>
    </nav>}
  </div>;
}

