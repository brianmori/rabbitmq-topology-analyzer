import { useState } from "react";

import { routingExchangeLabel } from "../operations/routing";
import type { usePolicyCheckRun } from "../operations/usePolicyCheckRun";
import type { PolicyCheckCondition, PolicyConditionOutcome, QueueLimitStatus, TopologyNode } from "../types/topology";
import { QueueSettingEvidence } from "./QueueSettingEvidence";

const FIELDS = {
  regular: { include: "Require regular policy", label: "Regular policy name" },
  operator: { include: "Require operator policy", label: "Operator policy name" },
  bytes: { include: "Check effective byte limit", label: "Maximum bytes" },
  exchange: { include: "Check configured dead-letter exchange", label: "Dead-letter exchange name" },
};
type FieldName = keyof typeof FIELDS;
type Draft = Record<FieldName, { included: boolean; value: string }>;
const FIELD_ORDER: ReadonlyArray<FieldName> = ["regular", "operator", "bytes", "exchange"];
const SETTING_STATES: Record<QueueLimitStatus, string> = {
  known: "Value omitted", unknown: "Unknown", unset: "Unset", not_applicable: "Inapplicable",
};

function initialDraft(conditions: ReadonlyArray<PolicyCheckCondition>): Draft {
  const draft = {
    regular: { included: false, value: "" }, operator: { included: false, value: "" },
    bytes: { included: false, value: "" }, exchange: { included: false, value: "" },
  };
  for (const condition of conditions) {
    switch (condition.kind) {
      case "selects_policy": draft[condition.policyKind] = { included: true, value: condition.policyName }; break;
      case "byte_limit_at_most": draft.bytes = { included: true, value: condition.maxBytes }; break;
      case "dead_letter_exchange_is": draft.exchange = { included: true, value: condition.exchangeName }; break;
    }
  }
  return draft;
}

function requestedConditions(draft: Draft): PolicyCheckCondition[] {
  const conditions: PolicyCheckCondition[] = [];
  for (const policyKind of ["regular", "operator"] as const) {
    if (draft[policyKind].included) conditions.push({ kind: "selects_policy", policyKind, policyName: draft[policyKind].value });
  }
  if (draft.bytes.included) conditions.push({ kind: "byte_limit_at_most", maxBytes: draft.bytes.value.replace(/^0+(?=[0-9])/, "") });
  if (draft.exchange.included) conditions.push({ kind: "dead_letter_exchange_is", exchangeName: draft.exchange.value });
  return conditions;
}

function conditionLabel(condition: PolicyCheckCondition): string {
  switch (condition.kind) {
    case "selects_policy": return `Selects ${condition.policyKind} policy “${condition.policyName}”`;
    case "byte_limit_at_most": return `Effective byte limit at most ${condition.maxBytes} bytes`;
    case "dead_letter_exchange_is": return `Configured dead-letter exchange is ${routingExchangeLabel(condition.exchangeName)}`;
  }
}

function Verdict({ verdict }: { verdict: PolicyConditionOutcome["verdict"] }) {
  return <strong>{verdict}</strong>;
}

function ConditionEvidence({ row }: { row: PolicyConditionOutcome }) {
  const { condition, selection, setting } = row;
  const exchange = condition.kind === "dead_letter_exchange_is";
  if (selection) {
    return <p>{selection.status === "selected" ? `Broker selected “${selection.policyName}”.`
      : selection.status === "no_selection" ? "Broker reported no selection." : "Policy selection evidence unavailable in this capture."}</p>;
  }
  if (!setting) return <p>Evidence unavailable.</p>;
  const value = setting.value === null ? SETTING_STATES[setting.status]
    : exchange ? routingExchangeLabel(setting.value) : `${setting.value} bytes`;
  return <>
    <p>{exchange ? "Configured exchange" : "Effective byte limit"} · {value}</p>
    {exchange && <p>The verdict covers the configured exchange name. Target presence and message delivery are separate.</p>}
    {row.targetInGraph === false && <p>The configured exchange has no node in this capture’s topology.</p>}
    <QueueSettingEvidence label={conditionLabel(condition)} setting={setting} />
  </>;
}

export function PolicyCheckPanel({ queue, initialConditions, run, computeRunActive }: {
  queue: TopologyNode;
  initialConditions: ReadonlyArray<PolicyCheckCondition>;
  run: ReturnType<typeof usePolicyCheckRun>;
  computeRunActive: boolean;
}) {
  const [draft, setDraft] = useState(() => initialDraft(initialConditions));
  const conditions = requestedConditions(draft);
  const valid = conditions.length > 0 && conditions.every((condition) => {
    if (condition.kind === "selects_policy") return condition.policyName.length > 0;
    return condition.kind !== "byte_limit_at_most" || /^[0-9]{1,4300}$/.test(condition.maxBytes);
  });
  const result = run.result?.queueNodeId === queue.id ? run.result : null;

  return <section className="routing-evidence" aria-labelledby="policy-check-heading">
    <h3 id="policy-check-heading">Check policy</h3>
    <p>Queue {queue.data.name} · vhost {queue.data.vhost || "(empty)"}</p>
    <form className="routing-evidence" onSubmit={(event) => {
      event.preventDefault();
      if (valid && !computeRunActive) run.start({ queueNodeId: queue.id, conditions });
    }}>
      <fieldset className="routing-queue-picker" disabled={run.active}>
        <legend>Conditions to check</legend>
        <div className="routing-fields">
          {FIELD_ORDER.map((field) => <div key={field}>
            <label className="policy-condition-toggle">
              <input type="checkbox" checked={draft[field].included} onChange={(event) => {
                const included = event.target.checked;
                setDraft((current) => ({ ...current, [field]: { ...current[field], included } }));
              }} />
              {FIELDS[field].include}
            </label>
            {draft[field].included && <label className="routing-field">
              {FIELDS[field].label}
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
      </fieldset>
      <div className="routing-actions">
        <button type="submit" className="secondary-button" disabled={!valid || computeRunActive}>Run policy check</button>
        {run.canCancel && <button type="button" className="secondary-button" onClick={run.cancel}>Cancel policy check</button>}
        {run.canRetry && <button type="button" className="secondary-button" onClick={run.retry}>Retry policy check</button>}
      </div>
    </form>
    <p className="report-status" role="status">{run.checkedQueueId === queue.id && run.statusText}</p>
    {result && <section className="routing-evidence" aria-labelledby="policy-check-result-heading">
      <h4 id="policy-check-result-heading">Overall verdict · <Verdict verdict={result.verdict} /></h4>
      <ul aria-label="Condition results" className="routing-coverage-list">
        {result.conditions.map((row, index) => <li key={index}>
          <strong>{conditionLabel(row.condition)}</strong>{" · "}<Verdict verdict={row.verdict} />
          <ConditionEvidence row={row} />
        </li>)}
      </ul>
    </section>}
  </section>;
}
