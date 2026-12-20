import { useState } from "react";
import type { QuorumDomainAssignment } from "../types/topology";

export function QuorumFailureDomains({ brokers, assignments, busy, onApply }: {
  brokers: ReadonlyArray<string>;
  assignments: ReadonlyArray<QuorumDomainAssignment>;
  busy: boolean;
  onApply: (assignments: ReadonlyArray<QuorumDomainAssignment>) => void;
}) {
  const [draft, setDraft] = useState(() => new Map(assignments.map(({ broker, domain }) => [broker, domain])));
  const applied = new Map(assignments.map(({ broker, domain }) => [broker, domain]));
  const changed = brokers.some((broker) => (draft.get(broker) ?? "") !== (applied.get(broker) ?? ""));
  const valid = [...draft.values()].every((domain) => domain === "" || domain.trim().length > 0);
  const canApply = changed && valid && !busy;

  return <details className="routing-queue-picker">
    <summary>Assign failure domains</summary>
    <p className="field-hint">Use the same domain label for brokers that would fail together. Leave a field empty to clear the assignment.</p>
    <div className="routing-fields">
      {brokers.map((broker) => <label className="routing-field" key={broker}>
        Failure domain for {broker}
        <input type="text" maxLength={120} value={draft.get(broker) ?? ""} readOnly={busy} onChange={(event) => {
          const domain = event.target.value;
          setDraft((current) => new Map(current).set(broker, domain));
        }} />
      </label>)}
    </div>
    {!valid && <p role="status">Use a nonblank domain label or clear the field.</p>}
    <button type="button" className="secondary-button" aria-disabled={!canApply} onClick={() => {
      if (!canApply) return;
      onApply(brokers.flatMap((broker) => {
        const domain = draft.get(broker);
        return domain ? [{ broker, domain }] : [];
      }));
    }}>Apply failure domains</button>
  </details>;
}
