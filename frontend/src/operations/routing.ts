import type { RoutingExpectation, RoutingSelection, TopologyResponse } from "../types/topology";

const ROUTING_RECOVERY_KEY = "rabbitmq-topology-active-routing-run";

export const ROUTING_EXPECTATIONS: Record<RoutingExpectation, string> = {
  reaches_all: "Reaches every selected queue",
  reaches_any: "Reaches at least one selected queue",
  avoids: "Avoids every selected queue",
  only_within: "Reaches only queues in this set",
  exactly: "Reaches exactly this set",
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
