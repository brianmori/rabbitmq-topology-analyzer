import { publicationResourceLabel, publicationStatus, structuralLabel } from "../operations/publication";
import { ROUTING_OPEN_BRANCH_MESSAGE, ROUTING_UNCERTAINTY_LABELS } from "../operations/routing";
import type {
  PublicationIssueRow, PublicationRequest, PublicationResponse, PublicationSummary,
} from "../types/publication";
import { PermissionExplanation } from "./PermissionExplanation";
import { PermissionPageControls } from "./PermissionsReportParts";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

export interface PublicationNavigation {
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
}

export function PublicationScope() {
  return <p className="field-hint">Routing stops at the first queue. This example cannot prove delivery or consumer access.</p>;
}

export function PublicationOverview({ publication }: { publication: PublicationSummary }) {
  return <>
    <p className="comparison-capture-text">Publication exchange {publicationResourceLabel(publication.origin)}</p>
    <PermissionExplanation explanation={publication.permission} />
    <dl className="principal-patterns">
      <div><dt>Established destinations</dt><dd>{publication.establishedCount}</dd></div>
      <div><dt>Conditional destinations</dt><dd>{publication.conditionalCount}</dd></div>
      <div><dt>Reachable queues</dt><dd>{publication.reachableCount}</dd></div>
    </dl>
    {publication.openBranch && <p>{ROUTING_OPEN_BRANCH_MESSAGE}</p>}
  </>;
}

export function PublicationIssue({ row }: { row: PublicationIssueRow }) {
  return <><strong className="comparison-capture-text">{publicationResourceLabel(row.resource)}</strong>
    <div>{ROUTING_UNCERTAINTY_LABELS[row.reason]}</div></>;
}

export function PublicationEvidence({ request, result, previous, pending, error, navigation, onPage }: {
  request: PublicationRequest;
  result?: PublicationResponse;
  previous?: PublicationResponse;
  pending: boolean;
  error?: string;
  navigation?: PublicationNavigation;
  onPage: (request: PublicationRequest) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const publication = (result ?? previous)?.publication;
  const page = result?.page;
  const status = pending ? "Checking publication reachability…" : page?.items.length
    ? `Rows ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
    : page ? (page.kind === "issues" ? "No routing issues reported." : "No queue evidence on this page.") : undefined;
  return <section aria-label="Publication reachability">
    <h4 ref={heading} tabIndex={-1}>Publication reachability</h4>
    <PublicationScope />
    {publication && <PublicationOverview publication={publication} />}
    <label className="comparison-category">Publication evidence
      <select value={request.kind} onChange={(event) => onPage({ ...request,
        kind: event.target.value === "issues" ? "issues" : "queues", offset: 0 })}>
        <option value="queues">Queues and destinations</option>
        <option value="issues">Routing issues</option>
      </select>
    </label>
    <PermissionPageControls page={page} status={status} pending={pending}
      onPage={(offset) => onPage({ ...request, offset })} />
    {error && <>
      <p role="alert">{error}</p>
      <button type="button" className="secondary-button" onClick={() => {
        heading.current?.focus();
        onPage({ ...request });
      }}>Retry publication page</button>
    </>}
    {page && page.items.length > 0 && <ol className="comparison-changes" start={page.offset + 1}>
      {page.items.map((row, index) => <li key={page.offset + index}>
        {row.type === "publication_issue" ? <PublicationIssue row={row} /> : <>
          {row.nodeId && navigation ? <ResourceNavigation label={publicationResourceLabel(row.queue)}
            visibility={navigation.resourceVisibility(row.nodeId)}
            onNavigate={() => { if (row.nodeId) navigation.onNavigateResource(row.nodeId); }} />
            : <strong className="comparison-capture-text">{publicationResourceLabel(row.queue)}</strong>}
          <div>{publicationStatus[row.status]} · {structuralLabel(row.structural)}</div>
        </>}
      </li>)}
    </ol>}
  </section>;
}
import { useRef } from "react";

