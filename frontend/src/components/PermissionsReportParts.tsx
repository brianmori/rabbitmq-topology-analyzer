import { useState, type ReactNode, type RefObject } from "react";
import type { ConfiguredVhostCap, PermissionNamesSelection, PermissionPage, PermissionPattern } from "../types/topology";

const capStatus: Record<ConfiguredVhostCap["status"], string> = {
  capped: "Capped",
  blocked: "Blocked",
  unlimited: "Unlimited",
  cleared: "Cleared",
  unset: "Unset",
  unavailable: "Unavailable",
};

export function ConfiguredVhostCapValue({ cap: { status, value } }: { cap: ConfiguredVhostCap }) {
  return value === null ? capStatus[status] : `${capStatus[status]} (${value})`;
}

export function GrantCount({ count }: { count: number | null }) {
  if (count === null) return "Not captured";
  return `${count} captured grant${count === 1 ? "" : "s"}`;
}

export function Pattern({ label, pattern, absent = false }: {
  label: string; pattern: PermissionPattern; absent?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {absent ? <em>Grant absent</em> : pattern.text === null ? <em>Pattern text omitted</em>
          : pattern.text === "" ? <em>Empty pattern</em> : <code>{pattern.text}</code>}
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

interface PermissionChooserProps {
  kind: "principal" | "vhost";
  request: PermissionNamesSelection;
  page: PermissionPage<string> | undefined;
  error: string | undefined;
  selected: string | undefined;
  searchField: RefObject<HTMLInputElement | null>;
  onPage: (request: PermissionNamesSelection) => void;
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
  const filtered = request.search || request.wildcardsOnly || request.conflictsOnly;
  const status = !page && !error ? `Loading ${lowerPlural}…` : page?.items.length
    ? `${plural} ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
    : page && (filtered ? `No matching ${lowerPlural}` : `No ${lowerPlural} in the captured sections`);

  return (
    <section className="principal-chooser" aria-label={`By ${kind}`}>
      <form className="principal-search" onSubmit={(event) => {
        event.preventDefault();
        onPage({ ...request, search, offset: 0 });
      }}>
        <label htmlFor={searchId}>Search {lowerPlural}</label>
        <div>
          <input ref={searchField} id={searchId} type="search" value={search}
            onChange={(event) => setSearch(event.target.value)} />
          <button type="submit" className="secondary-button">Search</button>
        </div>
      </form>
      {kind === "principal" && (
        <fieldset className="principal-exposure-filters">
          <legend>Filter principals</legend>
          <label>
            <input type="checkbox" checked={request.wildcardsOnly ?? false}
              onChange={(event) => onPage({ ...request, wildcardsOnly: event.target.checked, offset: 0 })} />
            Confirmed literal wildcards
          </label>
          <label>
            <input type="checkbox" checked={request.conflictsOnly ?? false}
              onChange={(event) => onPage({ ...request, conflictsOnly: event.target.checked, offset: 0 })} />
            Conflicting declarations
          </label>
        </fieldset>
      )}
      {children}
      <PermissionPageControls page={page} status={status}
        onPage={(offset) => onPage({ ...request, offset })} />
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
