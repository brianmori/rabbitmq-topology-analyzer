import { routingExchangeLabel } from "../operations/routing";
import type { PolicyCheckCondition, PolicyConditionEvidence, QueueLimitStatus } from "../types/topology";
import { QueueSettingEvidence } from "./QueueSettingEvidence";

const SETTING_STATES: Record<QueueLimitStatus, string> = {
  known: "Value omitted", unknown: "Unknown", unset: "Unset", not_applicable: "Inapplicable",
};

function conditionLabel(condition: PolicyCheckCondition): string {
  switch (condition.kind) {
    case "selects_policy": return `Selects ${condition.policyKind} policy “${condition.policyName}”`;
    case "byte_limit_at_most": return `Effective byte limit at most ${condition.maxBytes} bytes`;
    case "dead_letter_exchange_is": return `Configured dead-letter exchange is ${routingExchangeLabel(condition.exchangeName)}`;
  }
}

function ConditionEvidence({ label, exchange, outcome, targetInGraph }: {
  label: string; exchange: boolean; outcome: PolicyConditionEvidence; targetInGraph?: boolean | null;
}) {
  const { selection, setting } = outcome;
  if (selection) {
    if (selection.status === "selected") {
      return <p>{selection.policyName === null ? "Broker selected a policy. Name omitted." : `Broker selected “${selection.policyName}”.`}</p>;
    }
    return <p>{selection.status === "no_selection" ? "Broker reported no selection." : "Policy selection evidence unavailable in this capture."}</p>;
  }
  if (!setting) return <p>Evidence unavailable.</p>;
  const value = setting.value === null ? SETTING_STATES[setting.status]
    : exchange ? routingExchangeLabel(setting.value) : `${setting.value} bytes`;
  return <>
    <p>{exchange ? "Configured exchange" : "Effective byte limit"} · {value}</p>
    {targetInGraph === false && <p>The configured exchange has no node in this capture’s topology.</p>}
    <QueueSettingEvidence label={label} setting={setting} />
  </>;
}

export function PolicyExchangeScope() {
  return <p>The verdict covers the configured exchange name. Target presence and message delivery are separate.</p>;
}

export function PolicyConditionResult({ condition, outcome, targetInGraph }: {
  condition: PolicyCheckCondition; outcome: PolicyConditionEvidence; targetInGraph?: boolean | null;
}) {
  const label = conditionLabel(condition);
  return <>
    <strong>{label}</strong>{" · "}<strong>{outcome.verdict}</strong>
    <ConditionEvidence label={label} exchange={condition.kind === "dead_letter_exchange_is"}
      outcome={outcome} targetInGraph={targetInGraph} />
  </>;
}
