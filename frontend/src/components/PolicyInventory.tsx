import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ApiError, fetchPolicyDeclarations, fetchPolicyFindings, fetchPolicySelections } from "../api/topology";
import { REPORT_WAIT_MESSAGE, useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  PolicyDeclaration,
  PolicyFindingKind,
  PolicyFindingsPage,
  PolicyIdentity,
  PolicyInventoryPage,
  PolicySelection,
  TopologyResponse,
} from "../types/topology";
import { PolicyDeclarationDetails, PolicyFindingRows, PolicyLabel, PolicySelectionResource } from "./PolicyInventoryRows";
import type { ResourceVisibility } from "./ResourceNavigation";

type PolicyRead =
  | { kind: "declarations"; offset: number }
  | { kind: "selections"; offset: number; policy: PolicyIdentity | null }
  | { kind: PolicyFindingKind; offset: number };

type PolicyReadError = { read: PolicyRead; message: string };

const FINDING_TYPES = {
  exchange_reference: { label: "Exchange references", empty: "No declared exchange references in this capture." },
  priority_tie: { label: "Potential priority ties", empty: "No potential priority ties in this capture." },
  shadowing: { label: "Policy shadowing", empty: "No policy shadowing in the captured declarations." },
  catch_all: { label: "Catch-all coverage", empty: "No policies with the literal pattern .* in this capture." },
} satisfies Record<PolicyFindingKind, { label: string; empty: string }>;

function policyKey({ clusterId, vhost, kind, name }: PolicyIdentity): string {
  return JSON.stringify([clusterId, vhost, kind, name]);
}

function selectionLabel({ status, policyName }: PolicySelection): string {
  if (status === "selected") return `Selected ${policyName}`;
  return status === "no_selection" ? "No policy selected (observed)" : "Selection evidence unavailable";
}

interface PolicyPagesProps {
  label: string;
  page: PolicyInventoryPage<unknown>;
  disabled: boolean;
  onPage: (offset: number) => void;
}

function PolicyPages({ label, page, disabled, onPage }: PolicyPagesProps) {
  if (page.total <= page.limit) return null;
  const hasPrevious = page.offset > 0;
  const hasNext = page.offset + page.limit < page.total;
  return (
    <div className="trace-membership__pages" role="group" aria-label={label}>
      <button type="button" className="secondary-button" aria-disabled={disabled || !hasPrevious}
        onClick={() => {
          if (hasPrevious) onPage(page.offset - page.limit);
        }}>Previous page</button>
      <button type="button" className="secondary-button"
        aria-disabled={disabled || !hasNext}
        onClick={() => {
          if (hasNext) onPage(page.offset + page.limit);
        }}>Next page</button>
    </div>
  );
}

interface PolicyInventoryProps {
  active: boolean;
  snapshot: TopologyResponse;
  computeRunActive: boolean;
  onPendingChange: (pending: boolean) => void;
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
  requestErrorMessage: (error: unknown, fallback: string) => string;
  isWorkspaceCurrent?: () => boolean;
}

export function PolicyInventory({
  active, snapshot, computeRunActive, onPendingChange, resourceVisibility, onNavigateResource,
  requestErrorMessage, isWorkspaceCurrent,
}: PolicyInventoryProps) {
  const [view, setView] = useState<"inventory" | "findings">("inventory");
  const [declarations, setDeclarations] = useState<PolicyInventoryPage<PolicyDeclaration> | null>(null);
  const [selection, setSelection] = useState<PolicyIdentity | null>(null);
  const [observations, setObservations] = useState<PolicyInventoryPage<PolicySelection> | null>(null);
  const [findingKind, setFindingKind] = useState<PolicyFindingKind>("exchange_reference");
  const [findingPages, setFindingPages] = useState<Partial<Record<PolicyFindingKind, PolicyFindingsPage>>>({});
  const [loading, setLoading] = useState<PolicyRead["kind"] | null>(null);
  const [errors, setErrors] = useState<Partial<Record<PolicyRead["kind"], PolicyReadError | null>>>({});
  const request = useRef<AbortController | null>(null);
  const declarationsStatusRef = useRef<HTMLParagraphElement>(null);
  const observationsStatusRef = useRef<HTMLParagraphElement>(null);
  const findingsStatusRef = useRef<HTMLParagraphElement>(null);
  const selectedPolicyKey = selection && policyKey(selection);
  const findings = findingPages[findingKind];
  const openingDeclarations = active && view === "inventory" && !declarations && !errors.declarations;
  const openingFindings = active && view === "findings" && !findings && !errors[findingKind];

  useLayoutEffect(() => () => {
    if (request.current) {
      request.current.abort();
      request.current = null;
      onPendingChange(false);
    }
  }, [onPendingChange]);

  async function load(read: PolicyRead) {
    if (computeRunActive || request.current || isWorkspaceCurrent?.() === false) return;
    const controller = new AbortController();
    request.current = controller;
    onPendingChange(true);
    setLoading(read.kind);
    setErrors((current) => ({ ...current, [read.kind]: null }));
    if (read.kind === "selections" && (read.policy && policyKey(read.policy)) !== selectedPolicyKey) {
      setSelection(read.policy);
      setObservations(null);
    }
    const isCurrent = () => !controller.signal.aborted && isWorkspaceCurrent?.() !== false;
    function setReadError(message: string) {
      setErrors((current) => ({ ...current, [read.kind]: { read, message } }));
    }
    function canApply(result: PolicyInventoryPage<unknown>): boolean {
      if (!isCurrent()) return false;
      if (result.snapshotRevision !== snapshot.snapshotRevision || result.offset !== read.offset) {
        setReadError("The policy response did not match the selected capture and page.");
        return false;
      }
      return true;
    }
    try {
      if (read.kind === "declarations") {
        const result = await fetchPolicyDeclarations(snapshot, read.offset, controller.signal);
        if (canApply(result)) setDeclarations(result);
      } else if (read.kind === "selections") {
        const result = await fetchPolicySelections(snapshot, read.offset, controller.signal, read.policy ?? undefined);
        if (canApply(result)) setObservations(result);
      } else {
        const result = await fetchPolicyFindings(snapshot, read.kind, read.offset, controller.signal);
        if (canApply(result)) {
          if (result.kind === read.kind) setFindingPages((current) => ({ ...current, [result.kind]: result }));
          else setReadError("The policy findings response did not match the selected finding type.");
        }
      }
    } catch (error) {
      if (isCurrent()) {
        const message = error instanceof ApiError && error.code === "policy_declaration_not_found"
          ? error.message
          : requestErrorMessage(error, "Policy inventory could not be loaded.");
        setReadError(message);
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(null);
        onPendingChange(false);
      }
    }
  }

  const mayOpenReport = !computeRunActive && loading === null;
  useReportOnOpen(openingDeclarations && mayOpenReport, () => void load({ kind: "declarations", offset: 0 }));
  useReportOnOpen(openingFindings && mayOpenReport, () => void load({ kind: findingKind, offset: 0 }));

  function feedback(kind: PolicyRead["kind"], statusRef: RefObject<HTMLParagraphElement | null>, summary: string | null) {
    const failure = errors[kind];
    const initialLoad = (kind === "declarations" && openingDeclarations) || (kind === findingKind && openingFindings);
    const reportName = kind === "declarations" ? "policy declarations" : kind === "selections" ? "observed selections" : "policy findings";
    return <>
      <p ref={statusRef} role="status" tabIndex={-1}
        className={failure ? "report-status result-warning" : "report-status"}>
        {initialLoad && computeRunActive && loading !== kind ? REPORT_WAIT_MESSAGE
          : loading === kind || initialLoad ? `Loading ${reportName}…`
          : failure?.message ?? summary}
      </p>
      {failure && <div>
        <button type="button" className="secondary-button" disabled={computeRunActive} onClick={() => {
          statusRef.current?.focus();
          void load(failure.read);
        }}>
          Retry {kind === "declarations" ? "declarations" : kind === "selections" ? "observations" : "findings"}
        </button>
      </div>}
    </>;
  }

  return <>
    <div className="policy-view-switch" role="group" aria-label="Policy inventory view">
      <button type="button" className="secondary-button" aria-pressed={view === "inventory"}
        onClick={() => setView("inventory")}>Inventory</button>
      <button type="button" className="secondary-button" aria-pressed={view === "findings"}
        onClick={() => setView("findings")}>Findings</button>
    </div>
    {view === "inventory" ? <div className="policy-inventory">
      <section className="routing-evidence" aria-labelledby="policy-declarations-title">
        <h3 id="policy-declarations-title">Declared policies</h3>
        {feedback("declarations", declarationsStatusRef, declarations && (
          declarations.total === 0 ? "No policy declarations in this capture."
            : `Policies ${declarations.offset + 1}–${declarations.offset + declarations.items.length} of ${declarations.total}`
        ))}
        {declarations && <>
          {declarations.items.length > 0 && <ul className="routing-coverage-list" aria-label="Declared policies">
            {declarations.items.map((policy, index) => <li key={declarations.offset + index}>
              {policy.hasUniqueDeclaration
                ? <button type="button" className="text-button" aria-disabled={computeRunActive}
                    aria-current={selectedPolicyKey === policyKey(policy)}
                    aria-controls="policy-observations"
                    onClick={() => void load({ kind: "selections", offset: 0, policy })}><PolicyLabel policy={policy} /></button>
                : <strong><PolicyLabel policy={policy} /></strong>}
              <PolicyDeclarationDetails policy={policy} />
              {!policy.hasUniqueDeclaration && <p className="muted">Multiple declarations share this policy identity.</p>}
            </li>)}
          </ul>}
          <PolicyPages label="Policy declaration pages" page={declarations} disabled={computeRunActive}
            onPage={(offset) => void load({ kind: "declarations", offset })} />
        </>}
      </section>
      <section id="policy-observations" className="routing-evidence" aria-labelledby="policy-observations-title">
        <h3 id="policy-observations-title">Observed selections</h3>
        <div>
          <button type="button" className="secondary-button" aria-disabled={computeRunActive}
            onClick={() => void load({ kind: "selections", offset: 0, policy: null })}>View all resource observations</button>
        </div>
        {selection && <p><strong><PolicyLabel policy={selection} /></strong></p>}
        {feedback("selections", observationsStatusRef, observations && (
          observations.total === 0
            ? (selection ? "No confirmed selections for this policy in this capture." : "No queue or exchange observations to display.")
            : `Selection rows ${observations.offset + 1}–${observations.offset + observations.items.length} of ${observations.total}`
        ))}
        {observations && <>
          {observations.items.length > 0 && <ul className="routing-coverage-list" aria-label="Resource policy selections">
            {observations.items.map((row) =>
              <li key={`${row.nodeId}/${row.policyKind}`} className="routing-coverage-row">
                <PolicySelectionResource row={row} resourceVisibility={resourceVisibility} onNavigateResource={onNavigateResource} />
                <span>{row.policyKind === "regular" ? "Regular policy" : "Operator policy"} · {selectionLabel(row)}</span>
              </li>)}
          </ul>}
          <PolicyPages label="Policy observation pages" page={observations} disabled={computeRunActive}
            onPage={(offset) => void load({ kind: "selections", offset, policy: selection })} />
        </>}
      </section>
    </div> : <section className="routing-evidence policy-findings" aria-labelledby="policy-findings-title">
      <h3 id="policy-findings-title">Policy findings</h3>
      <label className="routing-field policy-finding-type">
        Finding type
        <select value={findingKind} onChange={(event) => setFindingKind(event.target.value as PolicyFindingKind)}>
          {Object.entries(FINDING_TYPES).map(([kind, { label }]) => <option key={kind} value={kind}>{label}</option>)}
        </select>
      </label>
      {feedback(findingKind, findingsStatusRef, findings ? (findings.total === 0
        ? FINDING_TYPES[findingKind].empty
        : `Findings ${findings.offset + 1}–${findings.offset + findings.items.length} of ${findings.total}`) : null)}
      {findings && <>
        {findings.items.length > 0 && <PolicyFindingRows page={findings} resourceVisibility={resourceVisibility}
          onNavigateResource={onNavigateResource} />}
        <PolicyPages label="Policy finding pages" page={findings} disabled={computeRunActive}
          onPage={(offset) => void load({ kind: findingKind, offset })} />
      </>}
    </section>}
  </>;
}
