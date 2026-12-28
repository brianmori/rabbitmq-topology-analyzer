import type { QuorumNodeTag, QuorumParameters, TopologyResponse } from "../types/topology";

const QUORUM_RECOVERY_KEY = "rabbitmq-topology-active-quorum-run";
const QUORUM_RETRY_KEY = "rabbitmq-topology-terminal-quorum-run";
const UUID4 = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

export interface QuorumRecovery extends Pick<TopologyResponse, "source" | "analysisId" | "snapshotRevision"> {
  idempotencyKey: string;
  runId: string | null;
}

export const CAPTURED_QUORUM: QuorumParameters = { failedNodes: [], failedDomains: [], failureDomains: [], nodeTags: [] };

function sameNames(left: ReadonlyArray<string>, right: ReadonlyArray<string>) {
  const names = new Set(right);
  return names.size === new Set(left).size && left.every((name) => names.has(name));
}

export function sameQuorumNodeTags(left: ReadonlyArray<QuorumNodeTag>, right: ReadonlyArray<QuorumNodeTag>) {
  const tupleKey = ({ broker, key, value }: QuorumNodeTag) => JSON.stringify([broker, key, value]);
  return sameNames(left.map(tupleKey), right.map(tupleKey));
}

export function sameQuorumParameters(left: QuorumParameters, right: QuorumParameters) {
  const mapping = new Map(right.failureDomains.map(({ broker, domain }) => [broker, domain]));
  return sameNames(left.failedNodes, right.failedNodes) && sameNames(left.failedDomains, right.failedDomains) &&
    left.failureDomains.length === mapping.size &&
    left.failureDomains.every(({ broker, domain }) => mapping.get(broker) === domain) &&
    sameQuorumNodeTags(left.nodeTags, right.nodeTags);
}

export function clearQuorumRecovery(): void {
  sessionStorage.removeItem(QUORUM_RECOVERY_KEY);
}

export function readStoredQuorumRecovery(): QuorumRecovery | null {
  return readQuorumRecord(QUORUM_RECOVERY_KEY);
}

export function clearQuorumRetry(): void {
  sessionStorage.removeItem(QUORUM_RETRY_KEY);
}

export function readStoredQuorumRetry(): QuorumRecovery | null {
  const retry = readQuorumRecord(QUORUM_RETRY_KEY);
  if (!retry || retry.runId) return retry;
  clearQuorumRetry();
  return null;
}

function readQuorumRecord(storageKey: string): QuorumRecovery | null {
  const encoded = sessionStorage.getItem(storageKey);
  if (!encoded) return null;
  try {
    const value = JSON.parse(encoded) as Partial<QuorumRecovery> | null;
    if (
      value && (value.source === "static" || value.source === "session") &&
      typeof value.analysisId === "string" && /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(value.analysisId) &&
      typeof value.snapshotRevision === "string" && /^sha256:[a-f\d]{64}$/.test(value.snapshotRevision) &&
      typeof value.idempotencyKey === "string" && UUID4.test(value.idempotencyKey) &&
      (value.runId === null || (typeof value.runId === "string" && UUID4.test(value.runId)))
    ) {
      const { source, analysisId, snapshotRevision, idempotencyKey, runId } = value;
      const recovery = { source, analysisId, snapshotRevision, idempotencyKey, runId };
      if (encoded !== JSON.stringify(recovery)) writeQuorumRecord(storageKey, recovery);
      return recovery;
    }
  } catch {
    // Discard malformed browser recovery records.
  }
  sessionStorage.removeItem(storageKey);
  return null;
}

export function readQuorumRecovery(topology: TopologyResponse): QuorumRecovery | null {
  const recovery = readStoredQuorumRecovery();
  if (!recovery || matchesSnapshot(recovery, topology)) return recovery;
  clearQuorumRecovery();
  return null;
}

export function readQuorumRetry(topology: TopologyResponse): QuorumRecovery | null {
  const retry = readStoredQuorumRetry();
  if (!retry || matchesSnapshot(retry, topology)) return retry;
  clearQuorumRetry();
  return null;
}

function matchesSnapshot(recovery: QuorumRecovery, topology: TopologyResponse) {
  return recovery.source === topology.source && recovery.analysisId === topology.analysisId &&
    recovery.snapshotRevision === topology.snapshotRevision;
}

export function writeQuorumRecovery(recovery: QuorumRecovery): void {
  writeQuorumRecord(QUORUM_RECOVERY_KEY, recovery);
}

export function writeQuorumRetry(recovery: QuorumRecovery): void {
  writeQuorumRecord(QUORUM_RETRY_KEY, recovery);
}

function writeQuorumRecord(storageKey: string, { source, analysisId, snapshotRevision, idempotencyKey, runId }: QuorumRecovery) {
  sessionStorage.setItem(storageKey, JSON.stringify({ source, analysisId, snapshotRevision, idempotencyKey, runId }));
}
