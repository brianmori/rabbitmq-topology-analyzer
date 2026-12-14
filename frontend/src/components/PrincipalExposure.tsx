import { useId } from "react";
import type {
  PermissionExposureItem, PermissionExposureKind, PermissionExposureSummary, PrincipalExposureEvidence,
} from "../types/topology";
import { Pattern, PermissionPageControls } from "./PermissionsReportParts";

const COUNT_LABELS = [
  { kind: "ordinary_grants", count: "ordinaryGrantCount", label: "Distinct ordinary grants" },
  { kind: "topic_grants", count: "topicGrantCount", label: "Distinct topic grants" },
  { kind: "ordinary_wildcards", count: "ordinaryWildcardCount", label: "Confirmed ordinary wildcard fields" },
  { kind: "topic_wildcards", count: "topicWildcardCount", label: "Confirmed topic wildcard fields" },
  { kind: "conflicts", count: "conflictCount", label: "Conflicting grant identities" },
] as const;

const FIELD_LABELS = { configure: "Configure", write: "Write", read: "Read" } as const;

function EvidenceItem({ item }: { item: PermissionExposureItem }) {
  return (
    <>
      <p>
        Virtual host <code>{item.vhost || "(empty name)"}</code>
        {item.exchange !== null && <> · Exchange <code>{item.exchange || "(default exchange)"}</code></>}
      </p>
      {"field" in item && <p>{FIELD_LABELS[item.field]} contains the literal <code>.*</code></p>}
      {"candidateNumber" in item && <p>Candidate {item.candidateNumber} of {item.candidateCount}</p>}
      {"grant" in item && (
        <details>
          <summary>{"candidateNumber" in item ? "View candidate patterns" : "View grant patterns"}</summary>
          <dl className="principal-patterns">
            {"configure" in item.grant && <Pattern label="Configure" pattern={item.grant.configure} />}
            <Pattern label="Write" pattern={item.grant.write} />
            <Pattern label="Read" pattern={item.grant.read} />
          </dl>
        </details>
      )}
    </>
  );
}

interface PrincipalExposureProps {
  summary: PermissionExposureSummary;
  kind: PermissionExposureKind | undefined;
  evidence: PrincipalExposureEvidence | undefined;
  previous: PrincipalExposureEvidence | undefined;
  error: string | undefined;
  onSelect: (kind: PermissionExposureKind) => void;
  onPage: (offset: number) => void;
  onRetry: () => void;
}

export function PrincipalExposure({
  summary, kind, evidence, previous, error, onSelect, onPage, onRetry,
}: PrincipalExposureProps) {
  const evidenceId = useId();
  const page = evidence?.page;
  const pager = page ?? previous?.page;
  const label = COUNT_LABELS.find((entry) => entry.kind === kind)?.label;
  const pending = !evidence && !error;
  const status = pending ? "Loading exposure evidence…"
    : page?.items.length ? `${kind === "conflicts" ? "Candidates" : "Rows"} ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`
      : page ? "No matching evidence" : evidence ? "Not captured" : undefined;

  return (
    <section aria-label="Permission exposure">
      <h4>Permission exposure</h4>
      <dl className="principal-capture-evidence">
        {COUNT_LABELS.map(({ kind: category, count, label: countLabel }) => (
          <div key={category}>
            <dt>{countLabel}</dt>
            <dd>
              {summary[count] ? (
                <button type="button" className="text-button"
                  aria-label={`${countLabel} (${summary[count]})`}
                  aria-expanded={kind === category} aria-controls={evidenceId}
                  onClick={() => onSelect(category)}>
                  {summary[count]}
                </button>
              ) : summary[count] ?? "Not captured"}
            </dd>
          </div>
        ))}
      </dl>
      <div id={evidenceId} hidden={!kind}>
        {kind && (
          <section aria-label={label}>
            <h5>{label}</h5>
            {kind === "conflicts" &&
              <p>Each candidate belongs to one conflicting grant. Candidate fields are excluded from confirmed wildcard counts.</p>}
            {pager && pager.total > pager.limit ? (
              <PermissionPageControls page={pager} pending={!page} status={status} onPage={onPage} />
            ) : <p role="status">{status}</p>}
            {error && <><p role="alert">{error}</p>
              <button type="button" className="secondary-button" onClick={onRetry}>Retry exposure evidence</button></>}
            {page && page.items.length > 0 && (
              <ul className="principal-exposure-evidence">
                {page.items.map((item, index) => (
                  <li key={page.offset + index}><EvidenceItem item={item} /></li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </section>
  );
}
