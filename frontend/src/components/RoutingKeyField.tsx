import { useId } from "react";

export function RoutingKeyField({ value, onChange }: {
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  const inputId = useId();
  const hintId = `${inputId}-hint`;
  return (
    <>
      <label className="routing-field">
        Routing key context
        <select value={value === null ? "unspecified" : "concrete"}
          onChange={(event) => onChange(event.target.value === "concrete" ? "" : null)}>
          <option value="unspecified">Key unspecified</option>
          <option value="concrete">Use a concrete key</option>
        </select>
      </label>
      {value !== null && (
        <div className="routing-field routing-key-input">
          <label htmlFor={inputId}>Routing key</label>
          <input id={inputId} type="text" value={value} aria-describedby={hintId}
            onChange={(event) => onChange(event.target.value)} />
          <p id={hintId} className="routing-field-hint">Leave blank to use the empty key.</p>
        </div>
      )}
    </>
  );
}
