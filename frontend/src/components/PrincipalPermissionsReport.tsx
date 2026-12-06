import { useEffect, useRef, useState } from "react";
import { ApiError, fetchPrincipalPermissionDetail, fetchPrincipalPermissions } from "../api/topology";
import type { PermissionPattern, PrincipalPermissionDetail, PrincipalPermissionsPage, TopologyResponse } from "../types/topology";

interface ReportError {
  message: string;
  captureUnavailable: boolean;
}

type ReportResult<Data> = { data: Data } | { error: ReportError };

function reportError(error: unknown): ReportError {
  return {
    message: error instanceof ApiError ? error.message : "The report could not be loaded.",
    captureUnavailable: error instanceof ApiError && (
      (error.status === 409 && error.code === "snapshot_revision_mismatch") ||
      (error.status === 404 && error.code === "not_found")
    ),
  };
}

function grantCount(count: number | null): string {
  if (count === null) return "Not captured";
  return `${count} captured grant${count === 1 ? "" : "s"}`;
}

function Pattern({ label, pattern }: { label: string; pattern: PermissionPattern }) {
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

function PrincipalDetail({ detail }: { detail: PrincipalPermissionDetail }) {
  return (
    <>
      <h3>{detail.name || "Empty principal name"}</h3>
      <section aria-label="Management tags">
        <h4>Management tags</h4>
        {!detail.usersCaptured ? <p>Not captured</p> : detail.managementTags === null ? (
          <p>Unavailable or conflicting tag evidence</p>
        ) : detail.managementTags.length === 0 ? (
          <p>No management tags</p>
        ) : (
          <ul>{detail.managementTags.map((tag, index) => <li key={index}><code>{tag}</code></li>)}</ul>
        )}
      </section>
      <section aria-label="Ordinary permissions">
        <h4>Ordinary permissions</h4>
        {detail.permissions?.length ? detail.permissions.map(({ vhost, grants }) => (
          <div className="principal-vhost" key={vhost}>
            <h5>Virtual host <code>{vhost}</code></h5>
            {grants.map((grant, index) => (
              <dl className="principal-patterns" key={index}>
                <Pattern label="Configure" pattern={grant.configure} />
                <Pattern label="Write" pattern={grant.write} />
                <Pattern label="Read" pattern={grant.read} />
              </dl>
            ))}
          </div>
        )) : <p>{grantCount(detail.permissions === null ? null : 0)}</p>}
      </section>
      <section aria-label="Topic permissions">
        <h4>Topic permissions</h4>
        {detail.topicPermissions?.length ? detail.topicPermissions.map((grant, index) => (
          <dl className="principal-patterns" key={index}>
            <div><dt>Virtual host</dt><dd><code>{grant.vhost}</code></dd></div>
            <div><dt>Exchange</dt><dd><code>{grant.exchange || "(default exchange)"}</code></dd></div>
            <Pattern label="Write" pattern={grant.write} />
            <Pattern label="Read" pattern={grant.read} />
          </dl>
        )) : <p>{grantCount(detail.topicPermissions === null ? null : 0)}</p>}
      </section>
    </>
  );
}

interface ReportProps {
  snapshot: TopologyResponse;
  isWorkspaceCurrent: () => boolean;
  onClose: () => void;
  onRefreshCapture: () => void;
}

export function PrincipalPermissionsReport({
  snapshot, isWorkspaceCurrent, onClose, onRefreshCapture,
}: ReportProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const detailPanel = useRef<HTMLElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const [search, setSearch] = useState("");
  const [pageRequest, setPageRequest] = useState({ search: "", offset: 0 });
  const [pageRead, setPageRead] = useState<{
    request: typeof pageRequest;
    result: ReportResult<PrincipalPermissionsPage>;
  }>();
  const [selection, setSelection] = useState<{ name: string }>();
  const [detailRead, setDetailRead] = useState<{
    request: NonNullable<typeof selection>;
    result: ReportResult<PrincipalPermissionDetail>;
  }>();

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    searchField.current?.focus();
    return () => {
      element?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const apply = (result: ReportResult<PrincipalPermissionsPage>) => {
      if (!controller.signal.aborted && isWorkspaceCurrent()) {
        setPageRead({ request: pageRequest, result });
      }
    };
    void fetchPrincipalPermissions(snapshot, pageRequest.search, pageRequest.offset, controller.signal)
      .then((data) => apply({ data }), (error: unknown) => apply({ error: reportError(error) }));
    return () => controller.abort();
  }, [isWorkspaceCurrent, pageRequest, snapshot]);

  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    const apply = (result: ReportResult<PrincipalPermissionDetail>) => {
      if (!controller.signal.aborted && isWorkspaceCurrent()) {
        setDetailRead({ request: selection, result });
      }
    };
    void fetchPrincipalPermissionDetail(snapshot, selection.name, controller.signal)
      .then((data) => apply({ data }), (error: unknown) => apply({ error: reportError(error) }));
    return () => controller.abort();
  }, [isWorkspaceCurrent, selection, snapshot]);

  const pageResult = pageRead?.request === pageRequest ? pageRead.result : undefined;
  const detailResult = detailRead && detailRead.request === selection ? detailRead.result : undefined;
  const page = pageResult && "data" in pageResult ? pageResult.data : undefined;
  const detail = detailResult && "data" in detailResult ? detailResult.data : undefined;
  const pageError = pageResult && "error" in pageResult ? pageResult.error : undefined;
  const detailError = detailResult && "error" in detailResult ? detailResult.error : undefined;
  const captureError = [pageError, detailError].find((error) => error?.captureUnavailable);
  const hasPrevious = page !== undefined && page.offset > 0;
  const hasNext = page !== undefined && page.offset + page.items.length < page.total;

  useEffect(() => {
    if (captureError) refreshButton.current?.focus();
  }, [captureError]);

  function readPage(nextSearch: string, offset: number) {
    setSelection(undefined);
    setPageRequest({ search: nextSearch, offset });
  }

  return (
    <dialog
      ref={dialog}
      className="capture-dialog principal-report"
      aria-labelledby="principal-report-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
    >
      <header className="capture-dialog__heading">
        <h2 id="principal-report-title">Users and permissions</h2>
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
      </header>
      <p>
        Evidence of captured RabbitMQ declarations in <strong>{snapshot.analysisId}</strong>.
        {" "}Effective authorization requires separate evidence.
      </p>
      {captureError ? (
        <div>
          <p role="alert">{captureError.message}</p>
          <button type="button" className="secondary-button" ref={refreshButton} onClick={onRefreshCapture}>
            Refresh capture
          </button>
        </div>
      ) : (
        <div className="principal-report__body">
          <section className="principal-chooser" aria-labelledby="principal-list-title">
            <h3 id="principal-list-title">By principal</h3>
            <form className="principal-search" onSubmit={(event) => {
              event.preventDefault();
              readPage(search, 0);
            }}>
              <label htmlFor="principal-search">Search principals</label>
              <div>
                <input ref={searchField} id="principal-search" type="search" value={search}
                  onChange={(event) => setSearch(event.target.value)} />
                <button type="submit" className="secondary-button">Search</button>
              </div>
            </form>
            {page && (
              <dl className="principal-capture-evidence">
                <div><dt>Users</dt><dd>{page.usersCaptured ? "Captured" : "Not captured"}</dd></div>
                <div><dt>Ordinary permissions</dt><dd>{grantCount(page.permissionCount)}</dd></div>
                <div><dt>Topic permissions</dt><dd>{grantCount(page.topicPermissionCount)}</dd></div>
              </dl>
            )}
            <div className="principal-page-controls">
              <button type="button" className="secondary-button" aria-disabled={!hasPrevious}
                onClick={() => { if (hasPrevious) readPage(pageRequest.search, Math.max(0, page.offset - page.limit)); }}>
                Previous
              </button>
              <p role="status">
                {!pageResult ? "Loading principals…" : page?.items.length
                  ? `Principals ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
                  : page && (pageRequest.search ? "No matching principals" : "No principals in the captured sections")}
              </p>
              <button type="button" className="secondary-button" aria-disabled={!hasNext}
                onClick={() => { if (hasNext) readPage(pageRequest.search, page.offset + page.limit); }}>
                Next
              </button>
            </div>
            {pageError && (
              <>
                <p role="alert">{pageError.message}</p>
                <button type="button" className="secondary-button" onClick={() => {
                  searchField.current?.focus();
                  readPage(pageRequest.search, pageRequest.offset);
                }}>Retry principals</button>
              </>
            )}
            {page && page.items.length > 0 && (
              <ul className="principal-list">
                {page.items.map((name) => (
                  <li key={name}>
                    <button type="button" className="secondary-button" aria-pressed={selection?.name === name}
                      onClick={() => setSelection({ name })}>
                      {name || "Empty principal name"}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="principal-detail" aria-label="Principal detail" ref={detailPanel} tabIndex={0}>
            {!selection && <p>Select a principal to inspect its declarations.</p>}
            {selection && !detailResult && <p>Loading principal detail…</p>}
            <p role="status" className="visually-hidden">
              {selection && !detailResult && "Loading principal detail…"}
              {detail && "Captured principal detail loaded."}
            </p>
            {detailError && (
              <>
                <p role="alert">{detailError.message}</p>
                <button type="button" className="secondary-button" onClick={() => {
                  detailPanel.current?.focus();
                  setSelection(selection && { ...selection });
                }}>Retry detail</button>
              </>
            )}
            {detail && <PrincipalDetail detail={detail} />}
          </section>
        </div>
      )}
    </dialog>
  );
}
