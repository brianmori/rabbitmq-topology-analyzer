import { useState } from "react";
import type { PolicyCheckCondition } from "../types/topology";

export const POLICY_CHECK_FIELDS = {
  regular: { include: "Require regular policy", label: "Regular policy name" },
  operator: { include: "Require operator policy", label: "Operator policy name" },
  bytes: { include: "Check effective byte limit", label: "Maximum bytes" },
  exchange: { include: "Check configured dead-letter exchange", label: "Dead-letter exchange name" },
};

export type PolicyCheckField = keyof typeof POLICY_CHECK_FIELDS;
type Draft = Record<PolicyCheckField, { included: boolean; value: string }>;
export const POLICY_CHECK_FIELD_ORDER: ReadonlyArray<PolicyCheckField> = ["regular", "operator", "bytes", "exchange"];

function initialDraft(conditions: ReadonlyArray<PolicyCheckCondition>): Draft {
  const draft: Draft = {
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

export function usePolicyCheckDraft(initialConditions: ReadonlyArray<PolicyCheckCondition> = []) {
  const [draft, setDraft] = useState(() => initialDraft(initialConditions));
  const conditions = requestedConditions(draft);
  const valid = conditions.length > 0 && conditions.every((condition) => {
    if (condition.kind === "selects_policy") return condition.policyName.length > 0;
    return condition.kind !== "byte_limit_at_most" || /^[0-9]{1,4300}$/.test(condition.maxBytes);
  });
  return { draft, setDraft, conditions, valid };
}
