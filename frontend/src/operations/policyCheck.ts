import type { PolicyCheckCondition, PolicyCheckParameters, TopologyResponse } from "../types/topology";

const RECOVERY_KEY = "rabbitmq-topology-active-policy-check";

export interface PolicyCheckRecovery extends Pick<TopologyResponse, "source" | "analysisId" | "snapshotRevision">, PolicyCheckParameters {
  idempotencyKey: string;
  runId: string | null;
}

export function clearPolicyCheckRecovery() {
  sessionStorage.removeItem(RECOVERY_KEY);
}

function usableCondition(value: unknown): value is PolicyCheckCondition {
  if (value === null || typeof value !== "object" || !("kind" in value)) return false;
  switch (value.kind) {
    case "selects_policy":
      return "policyKind" in value && (value.policyKind === "regular" || value.policyKind === "operator") &&
        "policyName" in value && typeof value.policyName === "string" && value.policyName.length > 0;
    case "byte_limit_at_most":
      return "maxBytes" in value && typeof value.maxBytes === "string" && /^(0|[1-9][0-9]{0,4299})$/.test(value.maxBytes);
    case "dead_letter_exchange_is":
      return "exchangeName" in value && typeof value.exchangeName === "string";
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
      value.conditions.length >= 1 && value.conditions.length <= 4 && value.conditions.every(usableCondition)) {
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
  if (left.kind === "selects_policy" && right.kind === "selects_policy") {
    return left.policyKind === right.policyKind && left.policyName === right.policyName;
  }
  if (left.kind === "byte_limit_at_most" && right.kind === "byte_limit_at_most") return left.maxBytes === right.maxBytes;
  return left.kind === "dead_letter_exchange_is" && right.kind === "dead_letter_exchange_is" &&
    left.exchangeName === right.exchangeName;
}
