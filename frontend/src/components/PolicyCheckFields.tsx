import { useId } from "react";
import { DECIMAL_LIMIT_LENGTH, MAX_POLICY_CONDITIONS } from "../operations/policyCheck";
import { POLICY_CHECK_FIELDS, POLICY_CHECK_FIELD_ORDER, type usePolicyCheckDraft } from "../operations/policyCheckDraft";

export function PolicyCheckFields({ draft, toggle, setValue, disabled }: Pick<ReturnType<typeof usePolicyCheckDraft>, "draft" | "toggle" | "setValue"> & {
  disabled?: boolean;
}) {
  const defaultExchangeHint = useId();
  return <fieldset className="routing-queue-picker" disabled={disabled}>
    <legend>Conditions to check</legend>
    <p className="field-hint">Quorum checks evaluate effective configuration from the capture.</p>
    <p role="status">{draft.selected.length} of {MAX_POLICY_CONDITIONS} conditions selected</p>
    <div className="routing-fields">
      {POLICY_CHECK_FIELD_ORDER.map((field) => {
        const definition = POLICY_CHECK_FIELDS[field];
        const included = draft.selected.includes(field);
        const value = draft.values[field] ?? "";
        const numeric = definition.input === "decimal";
        return <div key={field}>
          <label className="policy-condition-toggle">
            <input type="checkbox" checked={included} disabled={!included && draft.selected.length >= MAX_POLICY_CONDITIONS}
              onChange={() => toggle(field)} />
            {definition.include}
          </label>
          {included && <label className="routing-field">
            {definition.label}
            {"options" in definition ? <select required value={value} onChange={(event) => setValue(field, event.target.value)}>
              <option value="">Choose a value</option>
              {definition.options.map((option) => <option key={option} value={option}>{option}</option>)}
            </select> : <input value={value} inputMode={numeric ? "numeric" : undefined}
              pattern={numeric ? "[0-9]+" : undefined} required={field !== "exchange"}
              aria-describedby={field === "exchange" ? defaultExchangeHint : undefined}
              maxLength={numeric ? DECIMAL_LIMIT_LENGTH : undefined} onChange={(event) => setValue(field, event.target.value)} />}
          </label>}
          {included && field === "exchange" && <small id={defaultExchangeHint} className="muted">Leave blank to match the default exchange.</small>}
        </div>;
      })}
    </div>
  </fieldset>;
}
