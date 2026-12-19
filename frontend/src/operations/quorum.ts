import type { QuorumParameters, TopologyResponse } from "../types/topology";

const QUORUM_RECOVERY_KEY = "rabbitmq-topology-active-quorum-run";

export interface QuorumRecovery extends Pick<TopologyResponse, "source" | "analysisId" | "snapshotRevision">, QuorumParameters {
  idempotencyKey: string;
  runId: string | null;
}

export const CAPTURED_QUORUM: QuorumParameters = { failedNodes: [], failedDomains: [], failureDomains: [] };

function sameNames(left: ReadonlyArray<string>, right: ReadonlyArray<string>) {
  const names = new Set(right);
  return names.size === new Set(left).size && left.every((name) => names.has(name));
}

export function sameQuorumParameters(left: QuorumParameters, right: QuorumParameters) {
  const mapping = new Map(right.failureDomains.map(({ broker, domain }) => [broker, domain]));
  return sameNames(left.failedNodes, right.failedNodes) && sameNames(left.failedDomains, right.failedDomains) &&
    left.failureDomains.length === mapping.size && left.failureDomains.every(({ broker, domain }) => mapping.get(broker) === domain);
}

export function clearQuorumRecovery(): void {
  sessionStorage.removeItem(QUORUM_RECOVERY_KEY);
}

export function readStoredQuorumRecovery(): QuorumRecovery | null {
  const encoded = sessionStorage.getItem(QUORUM_RECOVERY_KEY);
  if (!encoded) return null;
  try {
    const value = JSON.parse(encoded) as Partial<QuorumRecovery> | null;
    const failedDomains = value?.failedDomains === undefined ? [] : value.failedDomains;
    const failureDomains = value?.failureDomains === undefined ? [] : value.failureDomains;
    if (
      value && (value.source === "static" || value.source === "session") &&
      typeof value.analysisId === "string" && typeof value.snapshotRevision === "string" &&
      typeof value.idempotencyKey === "string" && (value.runId === null || typeof value.runId === "string") &&
      validNames(value.failedNodes) && validNames(failedDomains) && Array.isArray(failureDomains) &&
      failureDomains.every((entry) => entry && typeof entry.broker === "string" && entry.broker.length > 0 &&
        typeof entry.domain === "string" && entry.domain.trim().length > 0 && entry.domain.length <= 120) &&
      new Set(failureDomains.map(({ broker }) => broker)).size === failureDomains.length &&
      failedDomains.every((domain) => failureDomains.some((entry) => entry.domain === domain))
    ) return { ...value, failedDomains, failureDomains } as QuorumRecovery;
  } catch {
    // Discard malformed browser recovery records.
  }
  clearQuorumRecovery();
  return null;
}

function validNames(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((name) => typeof name === "string" && name.length > 0);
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
