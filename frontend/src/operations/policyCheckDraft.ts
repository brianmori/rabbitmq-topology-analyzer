import { useState } from "react";
import type { PolicyCheckCondition } from "../types/topology";
import { DEAD_LETTER_STRATEGIES, MAX_POLICY_CONDITIONS, RETRY_TYPES, isDeadLetterStrategy, isPolicyDecimal, isRetryType } from "./policyCheck";

interface Field {
  include: string;
  label: string;
  input: "text" | "decimal" | "select";
  options?: ReadonlyArray<string>;
}

export const POLICY_CHECK_FIELDS = {
  regular: { include: "Require regular policy", label: "Regular policy name", input: "text" },
  operator: { include: "Require operator policy", label: "Operator policy name", input: "text" },
  bytes: { include: "Check effective byte limit", label: "Maximum bytes", input: "decimal" },
  exchange: { include: "Check configured dead-letter exchange", label: "Dead-letter exchange name", input: "text" },
  deliveryLimit: { include: "Check effective delivery limit", label: "Maximum deliveries", input: "decimal" },
  retry: { include: "Check effective delayed retry type", label: "Expected delayed retry type", input: "select", options: RETRY_TYPES },
  timeout: { include: "Check consumer acknowledgement timeout", label: "Maximum acknowledgement timeout (ms)", input: "decimal" },
  strategy: { include: "Check effective dead-letter strategy", label: "Expected dead-letter strategy", input: "select", options: DEAD_LETTER_STRATEGIES },
} satisfies Record<string, Field>;

type PolicyCheckField = keyof typeof POLICY_CHECK_FIELDS;
export const POLICY_CHECK_FIELD_ORDER = Object.keys(POLICY_CHECK_FIELDS) as PolicyCheckField[];

interface Draft {
  selected: ReadonlyArray<PolicyCheckField>;
  values: Partial<Record<PolicyCheckField, string>>;
}

function conditionField(condition: PolicyCheckCondition): [PolicyCheckField, string] {
  switch (condition.kind) {
    case "selects_policy": return [condition.policyKind, condition.policyName];
    case "byte_limit_at_most": return ["bytes", condition.maxBytes];
    case "dead_letter_exchange_is": return ["exchange", condition.exchangeName];
    case "delivery_limit_at_most": return ["deliveryLimit", condition.maxDeliveries];
    case "delayed_retry_type_is": return ["retry", condition.retryType];
    case "consumer_timeout_at_most": return ["timeout", condition.timeoutMs];
    case "dead_letter_strategy_is": return ["strategy", condition.strategy];
  }
}

function initialDraft(conditions: ReadonlyArray<PolicyCheckCondition>): Draft {
  const fields = conditions.map(conditionField);
  return { selected: [...new Set(fields.map(([field]) => field))], values: Object.fromEntries(fields) };
}

function requestedCondition(field: PolicyCheckField, value: string): PolicyCheckCondition | null {
  const decimal = value.replace(/^0+(?=[0-9])/, "");
  switch (field) {
    case "regular":
    case "operator": return value ? { kind: "selects_policy", policyKind: field, policyName: value } : null;
    case "bytes": return isPolicyDecimal(decimal) ? { kind: "byte_limit_at_most", maxBytes: decimal } : null;
    case "exchange": return { kind: "dead_letter_exchange_is", exchangeName: value };
    case "deliveryLimit": return isPolicyDecimal(decimal) ? { kind: "delivery_limit_at_most", maxDeliveries: decimal } : null;
    case "retry": return isRetryType(value) ? { kind: "delayed_retry_type_is", retryType: value } : null;
    case "timeout": return isPolicyDecimal(decimal) ? { kind: "consumer_timeout_at_most", timeoutMs: decimal } : null;
    case "strategy": return isDeadLetterStrategy(value) ? { kind: "dead_letter_strategy_is", strategy: value } : null;
  }
}

export function usePolicyCheckDraft(initialConditions: ReadonlyArray<PolicyCheckCondition> = []) {
  const [draft, setDraft] = useState(() => initialDraft(initialConditions));
  const conditions = draft.selected.map((field) => requestedCondition(field, draft.values[field] ?? ""))
    .filter((condition) => condition !== null);
  const count = draft.selected.length;

  function toggle(field: PolicyCheckField) {
    setDraft((current) => {
      if (current.selected.includes(field)) {
        return { ...current, selected: current.selected.filter((selected) => selected !== field) };
      }
      return current.selected.length < MAX_POLICY_CONDITIONS
        ? { ...current, selected: POLICY_CHECK_FIELD_ORDER.filter((choice) => choice === field || current.selected.includes(choice)) }
        : current;
    });
  }

  function setValue(field: PolicyCheckField, value: string) {
    setDraft((current) => ({ ...current, values: { ...current.values, [field]: value } }));
  }

  return { draft, toggle, setValue, conditions, valid: count > 0 && count <= MAX_POLICY_CONDITIONS && conditions.length === count };
}
