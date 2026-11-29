import type { RoutingExpectation, RoutingSelection, RoutingUncertainty, TopologyResponse } from "../types/topology";

const ROUTING_RECOVERY_KEY = "rabbitmq-topology-active-routing-run";
const UNNAMED_DEFAULT_EXCHANGE_LABEL = "(unnamed default exchange)";

export function routingExchangeLabel(name: string): string {
  if (name === "") return UNNAMED_DEFAULT_EXCHANGE_LABEL;
  // Use quotes for a literal label collision, and escape names that start with a quote.
  const normalized = name.trim().replace(/\s+/g, " ").toLowerCase();
  return normalized === UNNAMED_DEFAULT_EXCHANGE_LABEL || normalized.startsWith('"')
    ? JSON.stringify(name)
    : name;
}

export const ROUTING_EXPECTATIONS: Record<RoutingExpectation, string> = {
  reaches_all: "Reaches every selected queue",
  reaches_any: "Reaches at least one selected queue",
  avoids: "Avoids every selected queue",
  only_within: "Reaches only queues in this set",
  exactly: "Reaches exactly this set",
};

export const ROUTING_OPEN_BRANCH_MESSAGE = "More destinations may be possible because a routing branch is unresolved.";

export const ROUTING_UNCERTAINTY_LABELS: Record<RoutingUncertainty, string> = {
  routing_key_not_captured: "The routing key was unspecified or a binding key was unavailable.",
  message_headers_not_captured: "Message headers are unavailable for this routing decision.",
  unsupported_routing_semantics: "The SDK could not evaluate this exchange’s routing semantics.",
  missing_resource: "The capture references a resource that is missing.",
  incomplete_binding: "The capture lacks binding details needed for this decision.",
  conflicting_routes: "The capture contains conflicting alternate routes.",
  policy_selection_not_captured: "The capture lacks policy evidence for an alternate route.",
  exchange_arguments_not_captured: "The capture lacks exchange arguments for an alternate route.",
};

export interface RoutingRecovery extends Pick<TopologyResponse, "source" | "analysisId" | "snapshotRevision"> {
  idempotencyKey: string;
  runId: string | null;
  selection: RoutingSelection;
}

export function clearRoutingRecovery(): void {
  sessionStorage.removeItem(ROUTING_RECOVERY_KEY);
}

export function readStoredRoutingRecovery(): RoutingRecovery | null {
  const encoded = sessionStorage.getItem(ROUTING_RECOVERY_KEY);
  if (!encoded) return null;
  try {
    const value = JSON.parse(encoded) as Partial<RoutingRecovery>;
    const selection = value.selection;
    if (
      (value.source === "static" || value.source === "session") &&
      typeof value.analysisId === "string" &&
      typeof value.snapshotRevision === "string" &&
      typeof value.idempotencyKey === "string" &&
      (value.runId === null || typeof value.runId === "string") &&
      selection &&
      typeof selection.originNodeId === "string" &&
      (selection.routingKey === null || typeof selection.routingKey === "string") &&
      Object.hasOwn(ROUTING_EXPECTATIONS, selection.expectation) &&
      Array.isArray(selection.queueNodeIds) &&
      selection.queueNodeIds.every((id) => typeof id === "string")
    ) return value as RoutingRecovery;
  } catch {
    // Malformed recovery records have no associated browser operation.
  }
  clearRoutingRecovery();
  return null;
}

export function matchesRoutingSnapshot(recovery: RoutingRecovery, topology: TopologyResponse): boolean {
  return recovery.source === topology.source &&
    recovery.analysisId === topology.analysisId &&
    recovery.snapshotRevision === topology.snapshotRevision;
}

export function readRoutingRecovery(topology: TopologyResponse): RoutingRecovery | null {
  const recovery = readStoredRoutingRecovery();
  if (!recovery || matchesRoutingSnapshot(recovery, topology)) return recovery;
  clearRoutingRecovery();
  return null;
}

export function writeRoutingRecovery(recovery: RoutingRecovery): void {
  sessionStorage.setItem(ROUTING_RECOVERY_KEY, JSON.stringify(recovery));
}
