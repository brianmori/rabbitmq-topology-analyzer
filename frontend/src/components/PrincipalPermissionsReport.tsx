import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ApiError, fetchPermissionExplanation, fetchPrincipalExposure, fetchPrincipalPermissionDetail, fetchPrincipalPermissions, fetchPublicationReachability,
  fetchVhostPermissionDetail, fetchVhostPermissions,
} from "../api/topology";
import type {
  PermissionGrantSelection, PermissionNamesSelection, PermissionPage, PrincipalExposureSelection,
  PrincipalPermissionDetail, TopologyResponse,
} from "../types/topology";
import type { PermissionExample } from "../types/permissionOperations";
import type { PublicationRequest } from "../types/publication";
import { GrantCount, Pattern, PermissionChooser, PermissionPageControls } from "./PermissionsReportParts";
import { PrincipalExposure } from "./PrincipalExposure";
import { PrincipalPermissionExample } from "./PrincipalPermissionExample";
import { PublicationEvidence, type PublicationNavigation } from "./PublicationEvidence";
import { VhostPermissionsDetail } from "./VhostPermissionsDetail";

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

function createReportReads() {
  let tail = Promise.resolve();
  let active: AbortController | undefined;
  return {
    enqueue(read: (signal: AbortSignal) => Promise<void>) {
      // The server may have one worker slot, released only after reaping the child.
      tail = tail.then(async () => {
        const controller = new AbortController();
        active = controller;
        try {
          await read(controller.signal);
        } finally {
          active = undefined;
        }
      });
    },
    abortActive() {
      active?.abort();
    },
  };
}

function usePermissionsRead<Request, Data>(
  reads: ReturnType<typeof createReportReads>,
  snapshot: TopologyResponse,
  isWorkspaceCurrent: () => boolean,
  request: Request | undefined,
  fetchRead: (snapshot: TopologyResponse, request: Request, signal: AbortSignal) => Promise<Data>,
) {
  const [read, setRead] = useState<{ request: Request; result: ReportResult<Data> }>();
  const current = read && read.request === request ? read.result : undefined;
  useEffect(() => {
    if (request === undefined || current) return;
    let obsolete = false;
    reads.enqueue(async (signal) => {
      if (obsolete || !isWorkspaceCurrent()) return;
      const apply = (result: ReportResult<Data>) => {
        if (!obsolete && !signal.aborted && isWorkspaceCurrent()) {
          setRead({ request, result });
        }
      };
      try {
        apply({ data: await fetchRead(snapshot, request, signal) });
      } catch (error) {
        apply({ error: reportError(error) });
      }
    });
    return () => { obsolete = true; };
  }, [current, fetchRead, isWorkspaceCurrent, reads, request, snapshot]);
  return {
    data: current && "data" in current ? current.data : undefined,
    error: current && "error" in current ? current.error : undefined,
    previous: read && "data" in read.result ? read.result.data : undefined,
    previousRequest: read?.request,
    pending: request !== undefined && current === undefined,
  };
}

function DetailStatus({ kind, pending, loaded, error, onRetry }: {
  kind: "principal" | "vhost";
  pending: boolean;
  loaded: boolean;
  error: ReportError | undefined;
  onRetry: () => void;
}) {
  return (
    <>
      {pending && !loaded && <p>Loading {kind} detail…</p>}
      <p role="status" className="visually-hidden">
        {pending ? `Loading ${kind} detail…` : loaded && `Captured ${kind} detail loaded.`}
      </p>
      {error && (
        <>
          <p role="alert">{error.message}</p>
          <button type="button" className="secondary-button" onClick={onRetry}>Retry detail</button>
        </>
      )}
    </>
  );
}

function GrantPager({ page, pending, onPage }: {
  page: PermissionPage<unknown> | undefined;
  pending: boolean;
  onPage: (offset: number) => void;
}) {
  if (!page || page.total <= page.limit) return null;
  const status = pending ? "Loading grants…"
    : `Grants ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`;
  return <PermissionPageControls page={page} status={status} pending={pending} onPage={onPage} />;
}

function PrincipalDetail({ detail, exposure, example, pending, onOrdinaryPage, onTopicPage }: {
  detail: PrincipalPermissionDetail;
  exposure: ReactNode;
  example: ReactNode;
  pending: boolean;
  onOrdinaryPage: (offset: number) => void;
  onTopicPage: (offset: number) => void;
}) {
  const ordinaryPage = detail.permissions && {
    offset: detail.permissionOffset ?? 0, limit: detail.limit,
    total: detail.permissionTotal ?? 0, items: detail.permissions.flatMap(({ grants }) => grants),
  };
  const topicPage = detail.topicPermissions && {
    offset: detail.topicPermissionOffset ?? 0, limit: detail.limit,
    total: detail.topicPermissionTotal ?? 0, items: detail.topicPermissions,
  };
  return (
    <>
      <h3>{detail.name || "Empty principal name"}</h3>
      {example}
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
      {exposure}
      <section aria-label="Ordinary permissions">
        <h4>Ordinary permissions</h4>
        <GrantPager page={ordinaryPage ?? undefined} pending={pending} onPage={onOrdinaryPage} />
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
        )) : <p><GrantCount count={detail.permissions === null ? null : 0} /></p>}
      </section>
      <section aria-label="Topic permissions">
        <h4>Topic permissions</h4>
        <GrantPager page={topicPage ?? undefined} pending={pending} onPage={onTopicPage} />
        {detail.topicPermissions?.length ? detail.topicPermissions.map((grant, index) => (
          <dl className="principal-patterns" key={index}>
            <div><dt>Virtual host</dt><dd><code>{grant.vhost}</code></dd></div>
            <div><dt>Exchange</dt><dd><code>{grant.exchange || "(default exchange)"}</code></dd></div>
            <Pattern label="Write" pattern={grant.write} />
            <Pattern label="Read" pattern={grant.read} />
          </dl>
        )) : <p><GrantCount count={detail.topicPermissions === null ? null : 0} /></p>}
      </section>
    </>
  );
}

interface ReportProps {
  snapshot: TopologyResponse;
  isWorkspaceCurrent: () => boolean;
  onClose: () => void;
  onRefreshCapture: () => void;
  navigation?: PublicationNavigation;
}

export function PrincipalPermissionsReport({
  snapshot, isWorkspaceCurrent, onClose, onRefreshCapture, navigation,
}: ReportProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const principalSearch = useRef<HTMLInputElement>(null);
  const vhostSearch = useRef<HTMLInputElement>(null);
  const principalPanel = useRef<HTMLElement>(null);
  const vhostPanel = useRef<HTMLElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const focusAfterSwitch = useRef<HTMLElement | null>(null);
  const restoreOpener = useRef(true);
  const [reads] = useState(createReportReads);
  const [view, setView] = useState<"principal" | "vhost">("principal");
  const [vhostOpener, setVhostOpener] = useState<HTMLButtonElement>();
  const [principalPageRequest, setPrincipalPageRequest] = useState<PermissionNamesSelection>({ search: "", offset: 0 });
  const [vhostPageRequest, setVhostPageRequest] = useState<PermissionNamesSelection>({ search: "", offset: 0 });
  const [principalSelection, setPrincipalSelection] = useState<PermissionGrantSelection>();
  const [exposureSelection, setExposureSelection] = useState<PrincipalExposureSelection>();
  const [permissionRequest, setPermissionRequest] = useState<PermissionExample>();
  const [publicationRequest, setPublicationRequest] = useState<PublicationRequest>();
  const [vhostSelection, setVhostSelection] = useState<PermissionGrantSelection>();

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    principalSearch.current?.focus();
    return () => {
      reads.abortActive();
      element?.close();
      if (restoreOpener.current && opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [reads]);

  useEffect(() => {
    focusAfterSwitch.current?.focus({ preventScroll: true });
    focusAfterSwitch.current = null;
  }, [view]);

  const principalPage = usePermissionsRead(reads, snapshot, isWorkspaceCurrent,
    view === "principal" ? principalPageRequest : undefined, fetchPrincipalPermissions);
  const principal = usePermissionsRead(reads, snapshot, isWorkspaceCurrent,
    view === "principal" ? principalSelection : undefined, fetchPrincipalPermissionDetail);
  const exposure = usePermissionsRead(reads, snapshot, isWorkspaceCurrent,
    view === "principal" ? exposureSelection : undefined, fetchPrincipalExposure);
  const explanation = usePermissionsRead(reads, snapshot, isWorkspaceCurrent,
    view === "principal" && permissionRequest?.principal === principalSelection?.name ? permissionRequest : undefined,
    fetchPermissionExplanation);
  const selectedPublication = view === "principal" && publicationRequest?.example.principal === principalSelection?.name
    ? publicationRequest : undefined;
  const publication = usePermissionsRead(reads, snapshot, isWorkspaceCurrent, selectedPublication, fetchPublicationReachability);
  const vhostPage = usePermissionsRead(reads, snapshot, isWorkspaceCurrent,
    view === "vhost" ? vhostPageRequest : undefined, fetchVhostPermissions);
  const vhost = usePermissionsRead(reads, snapshot, isWorkspaceCurrent,
    view === "vhost" ? vhostSelection : undefined, fetchVhostPermissionDetail);
  const captureError = [principalPage.error, principal.error, exposure.error, explanation.error, publication.error, vhostPage.error, vhost.error]
    .find((error) => error?.captureUnavailable);
  const principalNames = principalPage.data ?? principalPage.previous;
  const principalDetail = principal.data ??
    (principal.previous?.name === principalSelection?.name ? principal.previous : undefined);
  const vhostNames = vhostPage.data ?? vhostPage.previous;
  const vhostDetail = vhost.data ?? (vhost.previous?.name === vhostSelection?.name ? vhost.previous : undefined);
  const previousExposure = exposure.previous?.name === exposureSelection?.name &&
    exposure.previous?.kind === exposureSelection?.kind ? exposure.previous : undefined;

  useEffect(() => {
    if (captureError) refreshButton.current?.focus();
  }, [captureError]);

  function switchView(nextView: "principal" | "vhost", focus: HTMLElement | null) {
    if (nextView === view) return;
    focusAfterSwitch.current = focus;
    if (nextView === "vhost") setVhostOpener(undefined);
    setPermissionRequest(undefined);
    setPublicationRequest(undefined);
    setView(nextView);
  }

  function selectPrincipal(name: string) {
    if (principalPanel.current) principalPanel.current.scrollTop = 0;
    setPrincipalSelection({ name, permissionOffset: 0, topicPermissionOffset: 0 });
    setExposureSelection(undefined);
    setPermissionRequest(undefined);
    setPublicationRequest(undefined);
  }

  function selectVhost(name: string) {
    if (vhostPanel.current) vhostPanel.current.scrollTop = 0;
    setVhostOpener(undefined);
    setVhostSelection({ name, permissionOffset: 0, topicPermissionOffset: 0 });
  }

  function retryDetail<Request>(panel: RefObject<HTMLElement | null>, selection: Request | undefined,
    setSelection: (request: Request | undefined) => void) {
    panel.current?.focus();
    if (selection) setSelection({ ...selection });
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
        <>
          <div className="principal-report__views" role="group" aria-label="Report view">
            <button type="button" className="secondary-button" aria-pressed={view === "principal"}
              onClick={() => switchView("principal", principalSearch.current)}>By principal</button>
            <button type="button" className="secondary-button" aria-pressed={view === "vhost"}
              onClick={() => switchView("vhost", vhostSearch.current)}>By vhost</button>
            {view === "principal" && vhostOpener && (
              <button type="button" className="secondary-button"
                onClick={() => switchView("vhost", vhostOpener.isConnected ? vhostOpener : vhostPanel.current)}>
                Back to vhost
              </button>
            )}
          </div>
          <div className="principal-report__body" hidden={view !== "principal"}>
            <PermissionChooser kind="principal" request={principalPageRequest} page={principalPage.data}
              error={principalPage.error?.message} selected={principalSelection?.name} searchField={principalSearch}
              onPage={(request) => {
                setPrincipalSelection(undefined);
                setExposureSelection(undefined);
                setPermissionRequest(undefined);
                setPublicationRequest(undefined);
                setPrincipalPageRequest(request);
              }}
              onSelect={selectPrincipal}>
              {principalNames && (
                <dl className="principal-capture-evidence">
                  <div><dt>Users</dt><dd>{principalNames.usersCaptured ? "Captured" : "Not captured"}</dd></div>
                  <div><dt>Ordinary permissions</dt><dd><GrantCount count={principalNames.permissionCount} /></dd></div>
                  <div><dt>Topic permissions</dt><dd><GrantCount count={principalNames.topicPermissionCount} /></dd></div>
                </dl>
              )}
            </PermissionChooser>
            <section className="principal-detail" aria-label="Principal detail" ref={principalPanel} tabIndex={0}>
              {!principalSelection && <p>Select a principal to inspect its declarations.</p>}
              <DetailStatus kind="principal" pending={principal.pending} loaded={!!principalDetail}
                error={principal.error}
                onRetry={() => retryDetail(principalPanel, principalSelection, setPrincipalSelection)} />
              {principalSelection && principalDetail && (
                <PrincipalDetail detail={principalDetail} pending={principal.pending}
                  example={view === "principal" && <PrincipalPermissionExample key={principalDetail.name}
                    principal={principalDetail.name} result={explanation.data} error={explanation.error?.message}
                    pending={explanation.pending} publicationPending={publication.pending}
                    onExplain={(example) => { setPublicationRequest(undefined); setPermissionRequest(example); }}
                    onPublication={(example) => { setPermissionRequest(undefined); setPublicationRequest({ example, kind: "queues", offset: 0 }); }}
                    publication={selectedPublication && <PublicationEvidence request={selectedPublication}
                      result={publication.data} pending={publication.pending} error={publication.error?.message}
                      previous={publication.previousRequest?.example === selectedPublication.example ? publication.previous : undefined}
                      onPage={setPublicationRequest} navigation={navigation && {
                        resourceVisibility: navigation.resourceVisibility,
                        onNavigateResource: (id) => {
                          restoreOpener.current = false;
                          dialog.current?.close();
                          onClose();
                          navigation.onNavigateResource(id);
                        },
                      }} />} />}
                  onOrdinaryPage={(offset) => setPrincipalSelection({ ...principalSelection, permissionOffset: offset })}
                  onTopicPage={(offset) => setPrincipalSelection({ ...principalSelection, topicPermissionOffset: offset })}
                  exposure={<PrincipalExposure summary={principalDetail.exposure} kind={exposureSelection?.kind}
                    evidence={exposure.data} previous={previousExposure} error={exposure.error?.message}
                    onSelect={(kind) => setExposureSelection(exposureSelection?.kind === kind
                      ? undefined : { name: principalDetail.name, kind, offset: 0 })}
                    onPage={(offset) => {
                      if (exposureSelection) setExposureSelection({ ...exposureSelection, offset });
                    }}
                    onRetry={() => retryDetail(principalPanel, exposureSelection, setExposureSelection)} />} />
              )}
            </section>
          </div>
          <div className="principal-report__body" hidden={view !== "vhost"}>
            <PermissionChooser kind="vhost" request={vhostPageRequest} page={vhostPage.data}
              error={vhostPage.error?.message} selected={vhostSelection?.name} searchField={vhostSearch}
              onPage={(request) => {
                setVhostOpener(undefined);
                setVhostSelection(undefined);
                setVhostPageRequest(request);
              }}
              onSelect={selectVhost}>
              {vhostNames && (
                <dl className="principal-capture-evidence">
                  <div><dt>Ordinary permissions</dt><dd>{vhostNames.permissionsCaptured ? "Captured" : "Not captured"}</dd></div>
                  <div><dt>Topic permissions</dt><dd>{vhostNames.topicPermissionsCaptured ? "Captured" : "Not captured"}</dd></div>
                </dl>
              )}
            </PermissionChooser>
            <section className="principal-detail" aria-label="Vhost detail" ref={vhostPanel} tabIndex={0}>
              {!vhostSelection && <p>Select a vhost to inspect its grants and configured caps.</p>}
              <DetailStatus kind="vhost" pending={vhost.pending} loaded={!!vhostDetail}
                error={vhost.error} onRetry={() => retryDetail(vhostPanel, vhostSelection, setVhostSelection)} />
              {vhostSelection && vhostDetail && (
                <VhostPermissionsDetail detail={vhostDetail} pending={vhost.pending}
                  onOpenPrincipal={(name, opener) => {
                    setVhostOpener(opener);
                    selectPrincipal(name);
                    switchView("principal", principalPanel.current);
                  }}
                  onPermissionPage={(offset) => setVhostSelection({ ...vhostSelection, permissionOffset: offset })}
                  onTopicPermissionPage={(offset) => setVhostSelection({ ...vhostSelection, topicPermissionOffset: offset })} />
              )}
            </section>
          </div>
        </>
      )}
    </dialog>
  );
}
