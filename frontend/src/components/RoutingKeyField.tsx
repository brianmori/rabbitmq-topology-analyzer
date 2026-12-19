import { useId } from "react";

export function RoutingKeyField({ value, onChange, label = "Routing key", maxLength }: {
  value: string | null;
  onChange: (value: string | null) => void;
  label?: "Routing key" | "Binding key" | "Effective key";
  maxLength?: number;
}) {
  const inputId = useId();
  const hintId = `${inputId}-hint`;
  return (
    <>
      <label className="routing-field">
        {label} context
        <select value={value === null ? "unspecified" : "concrete"}
          onChange={(event) => onChange(event.target.value === "concrete" ? "" : null)}>
          <option value="unspecified">Key unspecified</option>
          <option value="concrete">Use a concrete key</option>
        </select>
      </label>
      {value !== null && (
        <div className="routing-field routing-key-input">
          <label htmlFor={inputId}>{label}</label>
          <input id={inputId} type="text" value={value} aria-describedby={hintId}
            maxLength={maxLength}
            onChange={(event) => onChange(event.target.value)} />
          <p id={hintId} className="routing-field-hint">Leave blank to use the empty key.</p>
        </div>
      )}
    </>
  );
}
