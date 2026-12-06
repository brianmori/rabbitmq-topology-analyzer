import { useState, type ReactNode, type RefObject } from "react";
import type { PermissionPage, PermissionPattern } from "../types/topology";

export function GrantCount({ count }: { count: number | null }) {
  if (count === null) return "Not captured";
  return `${count} captured grant${count === 1 ? "" : "s"}`;
}

export function Pattern({ label, pattern }: { label: string; pattern: PermissionPattern }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {pattern.text === "" ? <em>Empty pattern</em> : <code>{pattern.text}</code>}
        {pattern.isWildcard && <span className="principal-wildcard">Literal wildcard</span>}
      </dd>
    </div>
  );
}

interface PageControlsProps {
  page: PermissionPage<unknown> | undefined;
  status?: string;
  pending?: boolean;
  onPage: (offset: number) => void;
}

export function PermissionPageControls({ page, status, pending, onPage }: PageControlsProps) {
  const hasPrevious = !pending && page !== undefined && page.offset > 0;
  const hasNext = !pending && page !== undefined && page.offset + page.items.length < page.total;
  return (
    <div className="principal-page-controls">
      <button type="button" className="secondary-button" aria-disabled={!hasPrevious}
        onClick={() => { if (hasPrevious) onPage(Math.max(0, page.offset - page.limit)); }}>
        Previous
      </button>
      <p role="status">{status}</p>
      <button type="button" className="secondary-button" aria-disabled={!hasNext}
        onClick={() => { if (hasNext) onPage(page.offset + page.limit); }}>
        Next
      </button>
    </div>
  );
}

export interface NamePageRequest {
  search: string;
  offset: number;
}

interface PermissionChooserProps {
  kind: "principal" | "vhost";
  request: NamePageRequest;
  page: PermissionPage<string> | undefined;
  error: string | undefined;
  selected: string | undefined;
  searchField: RefObject<HTMLInputElement | null>;
  onPage: (request: NamePageRequest) => void;
  onSelect: (name: string) => void;
  children: ReactNode;
}

export function PermissionChooser({
  kind, request, page, error, selected, searchField, onPage, onSelect, children,
}: PermissionChooserProps) {
  const [search, setSearch] = useState("");
  const plural = kind === "principal" ? "Principals" : "Vhosts";
  const lowerPlural = plural.toLowerCase();
  const searchId = `search-${kind}s`;
  const status = !page && !error ? `Loading ${lowerPlural}…` : page?.items.length
    ? `${plural} ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
    : page && (request.search ? `No matching ${lowerPlural}` : `No ${lowerPlural} in the captured sections`);

  return (
    <section className="principal-chooser" aria-label={`By ${kind}`}>
      <form className="principal-search" onSubmit={(event) => {
        event.preventDefault();
        onPage({ search, offset: 0 });
      }}>
        <label htmlFor={searchId}>Search {lowerPlural}</label>
        <div>
          <input ref={searchField} id={searchId} type="search" value={search}
            onChange={(event) => setSearch(event.target.value)} />
          <button type="submit" className="secondary-button">Search</button>
        </div>
      </form>
      {children}
      <PermissionPageControls page={page} status={status}
        onPage={(offset) => onPage({ search: request.search, offset })} />
      {error && (
        <>
          <p role="alert">{error}</p>
          <button type="button" className="secondary-button" onClick={() => {
            searchField.current?.focus();
            onPage({ ...request });
          }}>Retry {lowerPlural}</button>
        </>
      )}
      {page && page.items.length > 0 && (
        <ul className="principal-list">
          {page.items.map((name) => (
            <li key={name}>
              <button type="button" className="secondary-button" aria-pressed={selected === name}
                onClick={() => onSelect(name)}>
                {name || `Empty ${kind} name`}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
