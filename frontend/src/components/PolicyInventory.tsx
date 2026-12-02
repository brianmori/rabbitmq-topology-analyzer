import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ApiError, fetchPolicyDeclarations, fetchPolicySelections } from "../api/topology";
import { REPORT_WAIT_MESSAGE, useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  PolicyDeclaration,
  PolicyIdentity,
  PolicyInventoryPage,
  PolicySelection,
  TopologyResponse,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

type PolicyRead =
  | { kind: "declarations"; offset: number }
  | { kind: "selections"; offset: number; policy: PolicyIdentity | null };

type PolicyReadError = { read: PolicyRead; message: string };

function policyKey({ clusterId, vhost, kind, name }: PolicyIdentity): string {
  return JSON.stringify([clusterId, vhost, kind, name]);
}

function policyLabel({ kind, name, vhost }: PolicyIdentity): string {
  return `${kind === "regular" ? "Regular" : "Operator"} policy ${name} · vhost ${vhost || "(empty)"}`;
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
  const [declarations, setDeclarations] = useState<PolicyInventoryPage<PolicyDeclaration> | null>(null);
  const [selection, setSelection] = useState<PolicyIdentity | null>(null);
  const [observations, setObservations] = useState<PolicyInventoryPage<PolicySelection> | null>(null);
  const [loading, setLoading] = useState<PolicyRead["kind"] | null>(null);
  const [errors, setErrors] = useState<Record<PolicyRead["kind"], PolicyReadError | null>>({
    declarations: null,
    selections: null,
  });
  const request = useRef<AbortController | null>(null);
  const declarationsStatusRef = useRef<HTMLParagraphElement>(null);
  const observationsStatusRef = useRef<HTMLParagraphElement>(null);
  const selectedPolicyKey = selection && policyKey(selection);
  const opening = active && !declarations && !errors.declarations && loading !== "declarations";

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
      } else {
        const result = await fetchPolicySelections(snapshot, read.offset, controller.signal, read.policy ?? undefined);
        if (canApply(result)) setObservations(result);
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

  useReportOnOpen(opening && !computeRunActive && !loading, () => void load({ kind: "declarations", offset: 0 }));

  function feedback(kind: PolicyRead["kind"], statusRef: RefObject<HTMLParagraphElement | null>, summary: string | null) {
    const failure = errors[kind];
    const declarationsRead = kind === "declarations";
    const initialDeclarations = declarationsRead && opening;
    const loadingText = declarationsRead ? "Loading policy declarations…" : "Loading observed selections…";
    return <>
      <p ref={statusRef} role="status" tabIndex={-1}
        className={failure ? "report-status result-warning" : "report-status"}>
        {initialDeclarations && computeRunActive ? REPORT_WAIT_MESSAGE
          : loading === kind || initialDeclarations ? loadingText
          : failure?.message ?? summary}
      </p>
      {failure && <div>
        <button type="button" className="secondary-button" disabled={computeRunActive} onClick={() => {
          statusRef.current?.focus();
          void load(failure.read);
        }}>
          Retry {declarationsRead ? "declarations" : "observations"}
        </button>
      </div>}
    </>;
  }

  return <div className="policy-inventory">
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
                  onClick={() => void load({ kind: "selections", offset: 0, policy })}>{policyLabel(policy)}</button>
              : <strong>{policyLabel(policy)}</strong>}
            <dl className="details-list policy-declaration">
              <div><dt>Pattern</dt><dd><code>{policy.pattern || "(empty)"}</code></dd></div>
              <div><dt>Applies to</dt><dd>{policy.applyTo}</dd></div>
              <div><dt>Priority</dt><dd>{policy.priority}</dd></div>
            </dl>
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
      {selection && <p><strong>{policyLabel(selection)}</strong></p>}
      {feedback("selections", observationsStatusRef, observations && (
        observations.total === 0
          ? (selection ? "No confirmed selections for this policy in this capture." : "No queue or exchange observations to display.")
          : `Selection rows ${observations.offset + 1}–${observations.offset + observations.items.length} of ${observations.total}`
      ))}
      {observations && <>
        {observations.items.length > 0 && <ul className="routing-coverage-list" aria-label="Resource policy selections">
          {observations.items.map((row) => {
            const name = row.resourceKind === "exchange" && row.name === "" ? "(default exchange)" : row.name || "(empty)";
            const label = `${row.resourceKind === "queue" ? "Queue" : "Exchange"} ${name} · vhost ${row.vhost || "(empty)"}`;
            return <li key={`${row.nodeId}/${row.policyKind}`} className="routing-coverage-row">
              <ResourceNavigation label={label} visibility={resourceVisibility(row.nodeId)}
                onNavigate={() => onNavigateResource(row.nodeId)} />
              <span>{row.policyKind === "regular" ? "Regular policy" : "Operator policy"} · {selectionLabel(row)}</span>
            </li>;
          })}
        </ul>}
        <PolicyPages label="Policy observation pages" page={observations} disabled={computeRunActive}
          onPage={(offset) => void load({ kind: "selections", offset, policy: selection })} />
      </>}
    </section>
  </div>;
}
