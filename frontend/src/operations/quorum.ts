import type { TopologyResponse } from "../types/topology";

const QUORUM_RECOVERY_KEY = "rabbitmq-topology-active-quorum-run";

export interface QuorumRecovery extends Pick<TopologyResponse, "source" | "analysisId" | "snapshotRevision"> {
  failedNodes: ReadonlyArray<string>;
  idempotencyKey: string;
  runId: string | null;
}

export function clearQuorumRecovery(): void {
  sessionStorage.removeItem(QUORUM_RECOVERY_KEY);
}

export function readStoredQuorumRecovery(): QuorumRecovery | null {
  const encoded = sessionStorage.getItem(QUORUM_RECOVERY_KEY);
  if (!encoded) return null;
  try {
    const value = JSON.parse(encoded) as Partial<QuorumRecovery> | null;
    if (
      value && (value.source === "static" || value.source === "session") &&
      typeof value.analysisId === "string" && typeof value.snapshotRevision === "string" &&
      typeof value.idempotencyKey === "string" && (value.runId === null || typeof value.runId === "string") &&
      Array.isArray(value.failedNodes) && value.failedNodes.every((node) => typeof node === "string" && node.length > 0)
    ) return value as QuorumRecovery;
  } catch {
    // Discard malformed browser recovery records.
  }
  clearQuorumRecovery();
  return null;
}

export function readQuorumRecovery(topology: TopologyResponse): QuorumRecovery | null {
  const recovery = readStoredQuorumRecovery();
  if (!recovery || (recovery.source === topology.source &&
    recovery.analysisId === topology.analysisId && recovery.snapshotRevision === topology.snapshotRevision)) return recovery;
  clearQuorumRecovery();
  return null;
}

export function writeQuorumRecovery(recovery: QuorumRecovery): void {
  sessionStorage.setItem(QUORUM_RECOVERY_KEY, JSON.stringify(recovery));
}
