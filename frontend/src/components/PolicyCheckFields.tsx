import { POLICY_CHECK_FIELDS, POLICY_CHECK_FIELD_ORDER, type usePolicyCheckDraft } from "../operations/policyCheckDraft";

export function PolicyCheckFields({ draft, setDraft, disabled }: Pick<ReturnType<typeof usePolicyCheckDraft>, "draft" | "setDraft"> & {
  disabled?: boolean;
}) {
  return <fieldset className="routing-queue-picker" disabled={disabled}>
    <legend>Conditions to check</legend>
    <div className="routing-fields">
      {POLICY_CHECK_FIELD_ORDER.map((field) => <div key={field}>
        <label className="policy-condition-toggle">
          <input type="checkbox" checked={draft[field].included} onChange={(event) => {
            const included = event.target.checked;
            setDraft((current) => ({ ...current, [field]: { ...current[field], included } }));
          }} />
          {POLICY_CHECK_FIELDS[field].include}
        </label>
        {draft[field].included && <label className="routing-field">
          {POLICY_CHECK_FIELDS[field].label}
          <input value={draft[field].value} inputMode={field === "bytes" ? "numeric" : undefined}
            pattern={field === "bytes" ? "[0-9]+" : undefined} required={field !== "exchange"}
            maxLength={field === "bytes" ? 4300 : undefined} onChange={(event) => {
              const value = event.target.value;
              setDraft((current) => ({ ...current, [field]: { ...current[field], value } }));
            }} />
          {field === "exchange" && <small className="muted">Leave blank to match the default exchange.</small>}
        </label>}
      </div>)}
    </div>
  </fieldset>;
}
