import { expect, it } from "vitest";
import type { QuorumParameters } from "../types/topology";
import { readStoredQuorumRecovery, sameQuorumParameters, writeQuorumRecovery, type QuorumRecovery } from "./quorum";

const recovery: QuorumRecovery = {
  source: "static", analysisId: "quorum-resilience", snapshotRevision: `sha256:${"a".repeat(64)}`,
  idempotencyKey: "f55025da-857b-4992-853f-b0a1ad90388a", runId: null,
};
const inputs: QuorumParameters = {
  failedNodes: ["rabbit@a"], failedDomains: ["zone 1"], failureDomains: [
    { broker: "rabbit@a", domain: "zone 1" }, { broker: "rabbit@b", domain: "zone 2" },
  ],
  nodeTags: [
    { broker: "rabbit@a", key: "az", value: "west" },
    { broker: "rabbit@a", key: "az", value: null },
    { broker: "rabbit@a", key: "rack", value: "rack 1" },
  ],
};

it("matches reordered inputs and repeated tag tuples while preserving distinct values", () => {
  expect(sameQuorumParameters(inputs, {
    ...inputs, failureDomains: [...inputs.failureDomains].reverse(),
    nodeTags: [...inputs.nodeTags].reverse().concat(inputs.nodeTags[0]),
  })).toBe(true);
  expect(sameQuorumParameters(inputs, { ...inputs, nodeTags: [inputs.nodeTags[0], inputs.nodeTags[2]] })).toBe(false);
  expect(sameQuorumParameters(inputs, { ...inputs, failureDomains: inputs.failureDomains.slice(0, 1) })).toBe(false);
});

it("persists only identifiers and strips payloads from older recovery records", () => {
  const key = "rabbitmq-topology-active-quorum-run";
  const mixed = { ...recovery, ...inputs, submitted: "secret=fixture-marker" };
  writeQuorumRecovery(mixed);
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(recovery);

  sessionStorage.setItem(key, JSON.stringify(mixed));
  expect(readStoredQuorumRecovery()).toEqual(recovery);
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(recovery);
  sessionStorage.setItem(key, JSON.stringify({ ...recovery, idempotencyKey: "secret=fixture-marker" }));
  expect(readStoredQuorumRecovery()).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
});
