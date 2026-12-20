import { useEffect, useRef, useState } from "react";

type Side = "Before" | "After";

function DomainAssignments({ side }: { side: Side }) {
  const [rows, setRows] = useState<ReadonlyArray<number>>([]);
  const sequence = useRef(0);
  const fields = useRef<HTMLFieldSetElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const focusRow = useRef<number | null>(null);

  useEffect(() => {
    if (focusRow.current === null) return;
    fields.current?.querySelector<HTMLInputElement>(`input[data-assignment="${focusRow.current}"]`)?.focus();
    focusRow.current = null;
  }, [rows]);

  return <fieldset className="comparison-fields" ref={fields}>
    <legend>{side} failure domains</legend>
    {rows.map((id, index) => <fieldset className="comparison-fields" key={id}>
      <legend>{side} assignment {index + 1}</legend>
      <label>Broker node<input data-assignment={id}
        name={`quorum-${side}-broker`} required maxLength={512} /></label>
      <label>Failure domain<input name={`quorum-${side}-domain`} required maxLength={120} /></label>
      <button type="button" className="text-button" onClick={() => {
        setRows(rows.filter((row) => row !== id));
        add.current?.focus();
      }}>Remove {side} assignment {index + 1}</button>
    </fieldset>)}
    <button ref={add} type="button" className="secondary-button" onClick={() => {
      const id = sequence.current++;
      focusRow.current = id;
      setRows([...rows, id]);
    }}>Add {side} assignment</button>
  </fieldset>;
}

export function ComparisonQuorumFields({ enabled }: { enabled: boolean }) {
  return <fieldset className="comparison-fields" disabled={!enabled} hidden={!enabled}>
    <legend>Quorum resilience comparison</legend>
    <p className="field-hint">Use exact, case-sensitive names from your captures. Assign domains separately for Before and After.</p>
    <div className="comparison-columns">
      <DomainAssignments side="Before" />
      <DomainAssignments side="After" />
    </div>
    <fieldset className="comparison-fields" aria-describedby="compare-quorum-loss-hint">
      <legend>Shared hypothetical failure</legend>
      <p className="field-hint" id="compare-quorum-loss-hint">Enter one exact name per line. Leave both lists empty to compare without a failure scenario.</p>
      <div className="comparison-columns">
        <label>Failed broker nodes<textarea name="quorum-failed-nodes" rows={2} /></label>
        <label>Failed domains<textarea name="quorum-failed-domains" rows={2} /></label>
      </div>
    </fieldset>
  </fieldset>;
}
