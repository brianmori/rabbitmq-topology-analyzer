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
    case "delivery_limit_at_most": return `Effective delivery limit at most ${condition.maxDeliveries} deliveries`;
    case "delayed_retry_type_is": return `Effective delayed retry type is ${condition.retryType}`;
    case "consumer_timeout_at_most": return `Consumer acknowledgement timeout at most ${condition.timeoutMs} ms`;
    case "dead_letter_strategy_is": return `Effective dead-letter strategy is ${condition.strategy}`;
  }
}

const SETTING_LABELS = {
  byte_limit_at_most: { label: "Effective byte limit", unit: " bytes" },
  dead_letter_exchange_is: { label: "Configured exchange", unit: "" },
  delivery_limit_at_most: { label: "Effective delivery limit", unit: " deliveries" },
  delayed_retry_type_is: { label: "Effective delayed retry type", unit: "" },
  consumer_timeout_at_most: { label: "Consumer acknowledgement timeout", unit: " ms" },
  dead_letter_strategy_is: { label: "Effective dead-letter strategy", unit: "" },
};

function ConditionEvidence({ label, kind, outcome, targetInGraph }: {
  label: string; kind: PolicyCheckCondition["kind"]; outcome: PolicyConditionEvidence; targetInGraph?: boolean | null;
}) {
  const { selection, setting } = outcome;
  if (selection) {
    if (selection.status === "selected") {
      return <p>{selection.policyName === null ? "Broker selected a policy. Name omitted." : `Broker selected “${selection.policyName}”.`}</p>;
    }
    return <p>{selection.status === "no_selection" ? "Broker reported no selection." : "Policy selection evidence unavailable in this capture."}</p>;
  }
  if (!setting || kind === "selects_policy") return <p>Evidence unavailable.</p>;
  const { label: settingLabel, unit } = SETTING_LABELS[kind];
  let value: string;
  if (setting.value === null) value = SETTING_STATES[setting.status];
  else if (kind === "dead_letter_exchange_is") value = routingExchangeLabel(setting.value);
  else if (kind === "delivery_limit_at_most" && setting.value.startsWith("-")) value = `Unlimited (${setting.value})`;
  else value = `${setting.value}${unit}`;
  return <>
    <p>{settingLabel} · {value}</p>
    {kind === "dead_letter_exchange_is" && targetInGraph === false && <p>The configured exchange has no node in this capture’s topology.</p>}
    <QueueSettingEvidence label={label} setting={setting} unit={kind === "consumer_timeout_at_most" ? unit : undefined} />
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
    <ConditionEvidence label={label} kind={condition.kind}
      outcome={outcome} targetInGraph={targetInGraph} />
    {condition.kind === "dead_letter_strategy_is" && <p>Delivery guarantees require runtime evidence.</p>}
  </>;
}
