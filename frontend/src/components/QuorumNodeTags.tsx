import { useRef, useState } from "react";
import { sameQuorumNodeTags } from "../operations/quorum";
import type { QuorumNodeTag } from "../types/topology";

const MAX_OBSERVATIONS = 200;
const MAX_TAG_LENGTH = 120;

function validTagText(text: string) {
  return text.trim().length > 0 && [...text].length <= MAX_TAG_LENGTH;
}

export function QuorumNodeTags({ brokers, applied, busy, onApply }: {
  brokers: ReadonlyArray<string>;
  applied: ReadonlyArray<QuorumNodeTag>;
  busy: boolean;
  onApply: (tags: ReadonlyArray<QuorumNodeTag>) => void;
}) {
  const [rows, setRows] = useState(() => applied.map((tag, id) => ({ id, tag })));
  const nextId = useRef(applied.length);
  const focusBroker = useRef<number | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const tags = rows.map(({ tag }) => tag);
  const valid = tags.every(({ broker, key, value }) =>
    brokers.includes(broker) && validTagText(key) && (value === null || validTagText(value)));
  const canApply = !busy && valid && !sameQuorumNodeTags(tags, applied);
  const canAdd = !busy && rows.length < MAX_OBSERVATIONS;
  const canClear = !busy && (rows.length > 0 || applied.length > 0);

  function editRow(id: number, changes: Partial<QuorumNodeTag>) {
    setRows((current) => current.map((row) => row.id === id ? { ...row, tag: { ...row.tag, ...changes } } : row));
  }

  return <details className="routing-queue-picker">
    <summary>Placement domains</summary>
    <p className="field-hint">
      Enter broker tag observations from the capture window. Add separate rows for different keys or conflicting
      values. Use Value unknown when the capture has a row without a known value.
      The manual failure-domain assignments are independent.
    </p>
    <form className="routing-form" autoComplete="off" onSubmit={(event) => {
      event.preventDefault();
      if (canApply) onApply(tags);
    }}>
      {rows.map(({ id, tag }, index) => <fieldset className="quorum-tag-row" key={id} disabled={busy}>
        <legend>Observation {index + 1}</legend>
        <div className="routing-fields">
          <label className="routing-field">Broker
            <select value={tag.broker} onChange={(event) => editRow(id, { broker: event.target.value })}
              ref={(element) => {
                if (element && focusBroker.current === id) {
                  focusBroker.current = null;
                  element.focus();
                }
              }}>
              <option value="">Select a broker</option>
              {brokers.map((broker) => <option key={broker} value={broker}>{broker}</option>)}
            </select>
          </label>
          <label className="routing-field">Tag key
            <input value={tag.key} maxLength={2 * MAX_TAG_LENGTH}
              onChange={(event) => editRow(id, { key: event.target.value })} />
          </label>
          <label className="routing-field">Tag value
            <input value={tag.value ?? ""} maxLength={2 * MAX_TAG_LENGTH} disabled={tag.value === null}
              onChange={(event) => editRow(id, { value: event.target.value })} />
          </label>
          <label><input type="checkbox" checked={tag.value === null}
            onChange={(event) => editRow(id, { value: event.target.checked ? null : "" })} /> Value unknown</label>
          <button type="button" className="secondary-button" aria-label={`Remove observation ${index + 1}`}
            onClick={() => {
              setRows((current) => current.filter((row) => row.id !== id));
              addButton.current?.focus();
            }}>Remove</button>
        </div>
      </fieldset>)}
      {!valid && <p className="field-hint">
        Select a broker and use 1–120 characters for the key and value. Mark an unknown value explicitly.
      </p>}
      {rows.length === MAX_OBSERVATIONS && <p className="field-hint">The 200-observation limit is reached.</p>}
      <div className="routing-actions">
        <button ref={addButton} type="button" className="secondary-button" aria-disabled={!canAdd} onClick={() => {
          if (!canAdd) return;
          const id = nextId.current++;
          focusBroker.current = id;
          setRows((current) => [...current, { id, tag: { broker: "", key: "", value: "" } }]);
        }}>Add tag observation</button>
        <button type="submit" className="secondary-button" aria-disabled={!canApply}>Apply tag observations</button>
        <button type="button" className="secondary-button" aria-disabled={!canClear} onClick={() => {
          if (!canClear) return;
          setRows([]);
          if (applied.length) onApply([]);
        }}>Clear tag observations</button>
      </div>
    </form>
  </details>;
}
