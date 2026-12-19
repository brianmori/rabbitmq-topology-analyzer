import { expect, it } from "vitest";
import { readStoredQuorumRecovery, sameQuorumParameters, writeQuorumRecovery, type QuorumRecovery } from "./quorum";

const recovery: QuorumRecovery = {
  source: "static", analysisId: "quorum-resilience", snapshotRevision: "sha256:fixture",
  failedNodes: ["rabbit@a"], failedDomains: ["zone 1"], failureDomains: [
    { broker: "rabbit@a", domain: "zone 1" }, { broker: "rabbit@b", domain: "zone 2" },
  ],
  idempotencyKey: "start-key", runId: "active-run",
};

it("recovers the exact map and both selections and matches in any assignment order", () => {
  writeQuorumRecovery(recovery);
  expect(readStoredQuorumRecovery()).toEqual(recovery);
  expect(sameQuorumParameters(recovery, { ...recovery, failureDomains: [...recovery.failureDomains].reverse() })).toBe(true);
  expect(sameQuorumParameters(recovery, { ...recovery, failureDomains: recovery.failureDomains.slice(0, 1) })).toBe(false);
});

it("restores older broker-only records with an empty mapping and drops inconsistent assignments", () => {
  const { failedDomains, failureDomains, ...brokerOnly } = recovery;
  const key = "rabbitmq-topology-active-quorum-run";
  sessionStorage.setItem(key, JSON.stringify(brokerOnly));
  expect(readStoredQuorumRecovery()).toEqual({ ...brokerOnly, failedDomains: [], failureDomains: [] });
  sessionStorage.setItem(key, JSON.stringify({ ...brokerOnly, failedDomains, failureDomains: [failureDomains[1]] }));
  expect(readStoredQuorumRecovery()).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
});
