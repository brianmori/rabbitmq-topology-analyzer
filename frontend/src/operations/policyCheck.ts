import type { DelayedRetryType, EffectiveDeadLetterStrategy, PolicyCheckCondition, PolicyCheckParameters, TopologyResponse } from "../types/topology";

const RECOVERY_KEY = "rabbitmq-topology-active-policy-check";
export const MAX_POLICY_CONDITIONS = 4;
export const DECIMAL_LIMIT_LENGTH = 4300;
export const RETRY_TYPES: ReadonlyArray<DelayedRetryType> = ["disabled", "all", "failed", "returned"];
export const DEAD_LETTER_STRATEGIES: ReadonlyArray<EffectiveDeadLetterStrategy> = ["disabled", "at-most-once", "at-least-once"];

export interface PolicyCheckRecovery extends Pick<TopologyResponse, "source" | "analysisId" | "snapshotRevision">, PolicyCheckParameters {
  idempotencyKey: string;
  runId: string | null;
}

export function clearPolicyCheckRecovery() {
  sessionStorage.removeItem(RECOVERY_KEY);
}

export function isPolicyDecimal(value: unknown): value is string {
  return typeof value === "string" && value.length <= DECIMAL_LIMIT_LENGTH && /^(0|[1-9][0-9]*)$/.test(value);
}

export function isRetryType(value: unknown): value is DelayedRetryType {
  return RETRY_TYPES.some((candidate) => candidate === value);
}

export function isDeadLetterStrategy(value: unknown): value is EffectiveDeadLetterStrategy {
  return DEAD_LETTER_STRATEGIES.some((candidate) => candidate === value);
}

function usableCondition(value: unknown): value is PolicyCheckCondition {
  if (value === null || typeof value !== "object" || !("kind" in value)) return false;
  if (Object.keys(value).length !== (value.kind === "selects_policy" ? 3 : 2)) return false;
  switch (value.kind) {
    case "selects_policy":
      return "policyKind" in value && (value.policyKind === "regular" || value.policyKind === "operator") &&
        "policyName" in value && typeof value.policyName === "string" && value.policyName.length > 0;
    case "byte_limit_at_most":
      return "maxBytes" in value && isPolicyDecimal(value.maxBytes);
    case "dead_letter_exchange_is":
      return "exchangeName" in value && typeof value.exchangeName === "string";
    case "delivery_limit_at_most":
      return "maxDeliveries" in value && isPolicyDecimal(value.maxDeliveries);
    case "delayed_retry_type_is":
      return "retryType" in value && isRetryType(value.retryType);
    case "consumer_timeout_at_most":
      return "timeoutMs" in value && isPolicyDecimal(value.timeoutMs);
    case "dead_letter_strategy_is":
      return "strategy" in value && isDeadLetterStrategy(value.strategy);
    default:
      return false;
  }
}

export function readStoredPolicyCheckRecovery(): PolicyCheckRecovery | null {
  const encoded = sessionStorage.getItem(RECOVERY_KEY);
  if (!encoded) return null;
  try {
    const value = JSON.parse(encoded) as Partial<PolicyCheckRecovery> | null;
    if (value && (value.source === "static" || value.source === "session") &&
      typeof value.analysisId === "string" && typeof value.snapshotRevision === "string" &&
      typeof value.idempotencyKey === "string" && (value.runId === null || typeof value.runId === "string") &&
      typeof value.queueNodeId === "string" && Array.isArray(value.conditions) &&
      value.conditions.length >= 1 && value.conditions.length <= MAX_POLICY_CONDITIONS && value.conditions.every(usableCondition)) {
      return value as PolicyCheckRecovery;
    }
  } catch {
    // Discard malformed browser recovery records.
  }
  clearPolicyCheckRecovery();
  return null;
}

export function readPolicyCheckRecovery(topology: TopologyResponse): PolicyCheckRecovery | null {
  const recovery = readStoredPolicyCheckRecovery();
  if (!recovery || (recovery.source === topology.source && recovery.analysisId === topology.analysisId &&
    recovery.snapshotRevision === topology.snapshotRevision && topology.nodes.some((node) =>
      node.id === recovery.queueNodeId && node.type === "queue" && !node.data.isMissing))) return recovery;
  clearPolicyCheckRecovery();
  return null;
}

export function writePolicyCheckRecovery(recovery: PolicyCheckRecovery) {
  sessionStorage.setItem(RECOVERY_KEY, JSON.stringify(recovery));
}

export function samePolicyCondition(left: PolicyCheckCondition, right: PolicyCheckCondition): boolean {
  switch (left.kind) {
    case "selects_policy":
      return right.kind === left.kind && left.policyKind === right.policyKind && left.policyName === right.policyName;
    case "byte_limit_at_most": return right.kind === left.kind && left.maxBytes === right.maxBytes;
    case "dead_letter_exchange_is": return right.kind === left.kind && left.exchangeName === right.exchangeName;
    case "delivery_limit_at_most": return right.kind === left.kind && left.maxDeliveries === right.maxDeliveries;
    case "delayed_retry_type_is": return right.kind === left.kind && left.retryType === right.retryType;
    case "consumer_timeout_at_most": return right.kind === left.kind && left.timeoutMs === right.timeoutMs;
    case "dead_letter_strategy_is": return right.kind === left.kind && left.strategy === right.strategy;
  }
}
