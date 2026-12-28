import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import * as api from "../api/topology";
import type { useQuorumRun } from "../operations/useQuorumRun";
import { topologyFixture } from "../test/api-fixtures";
import type { QueueLimitSetting, QuorumQueueRow } from "../types/topology";
import { QuorumResiliencePanel } from "./QuorumResiliencePanel";

const row: QuorumQueueRow = {
  nodeId: "payments-orders", name: "orders", vhost: "/payments", members: null, onlineMembers: null,
  leader: null, requiredMajority: null, observedOnlineMajority: null, observedFailureMargin: null, impact: null,
  memberPlacementTag: {
    status: "known", value: "Region  East", uncertainties: [], evidence: [
      { source: "operator_policy", policyName: "operator-placement", value: "Region  East", valueOmitted: false },
      { source: "regular_policy", policyName: "regular-placement", value: "rack", valueOmitted: false },
    ],
  },
};

function openReport(items: QuorumQueueRow[]) {
  const parameters = { failedNodes: [], failedDomains: [], failureDomains: [] };
  const { source, analysisId, snapshotRevision } = topologyFixture;
  const run = {
    parameters, active: false, scheduling: false, statusText: "Quorum resilience complete.",
    start: vi.fn(), editScenario: vi.fn(), cancel: vi.fn(), retry: vi.fn(), canCancel: false, canRetry: false,
    completed: {
      runId: "fixture-run", operation: "quorum_resilience", status: "succeeded", source, analysisId, snapshotRevision,
      createdAt: "2026-12-28T00:00:00Z", startedAt: null, finishedAt: null,
      heartbeatExpiresAt: null, resultExpiresAt: null, error: null,
      result: { ...parameters, brokerNodes: [], queueCount: items.length },
    },
  } satisfies ReturnType<typeof useQuorumRun>;
  vi.spyOn(api, "fetchQuorumPage").mockResolvedValue({
    runId: run.completed.runId, snapshotRevision, items, offset: 0, limit: 20, total: items.length,
  });
  const onNavigateResource = vi.fn();
  render(<QuorumResiliencePanel run={run} computeRunActive={false}
    resourceVisibility={() => ({ kind: "hidden", reason: "Hidden by graph filters." })}
    onNavigateResource={onNavigateResource} requestErrorMessage={(_, fallback) => fallback} />);
  return { user: userEvent.setup(), onNavigateResource };
}

afterEach(() => vi.restoreAllMocks());

it("shows the exact key and both named policy sources on the expanded queue", async () => {
  const { user, onNavigateResource } = openReport([row, {
    ...row, nodeId: "ops-orders", vhost: "/ops",
    memberPlacementTag: { status: "unknown", value: null, evidence: [], uncertainties: ["broker_default_not_captured"] },
  }]);
  const toggle = await screen.findByText("Placement evidence for orders · vhost /payments");
  expect(screen.getAllByText("Current placement tag")[0]).not.toBeVisible();
  await user.click(toggle);
  const details = within(toggle.closest("details")!);
  expect(details.getByText("Current placement tag")).toBeVisible();
  expect(details.getByText("Known", { exact: true })).toBeVisible();
  expect(details.getByText("Region East", { exact: true }).textContent).toBe("Region  East");
  const evidence = within(details.getByRole("list", { name: "Current placement tag evidence" }));
  expect(evidence.getByText("Operator policy (operator-placement) · Region East")).toBeVisible();
  expect(evidence.getByText("Regular policy (regular-placement) · rack")).toBeVisible();
  expect(details.getByText(/can be its value on a broker node/)).toBeVisible();
  expect(details.getByText(/cannot establish intent at queue creation, actual replica distribution, or a policy violation/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Reveal orders · vhost /ops" }));
  expect(onNavigateResource).toHaveBeenCalledExactlyOnceWith("ops-orders");
});

it.each([
  ["unset", "Unset", []],
  ["unknown", "Unknown", ["captured_null"]],
  ["not_applicable", "Inapplicable", []],
  ["known", "Known · Key withheld", []],
] as const)("shows %s evidence with a distinct text label", async (status, label, uncertainties) => {
  const setting: QueueLimitSetting = {
    status, value: null, uncertainties,
    evidence: status === "known"
      ? [{ source: "operator_policy", policyName: null, value: null, valueOmitted: true }]
      : [],
  };
  const { user } = openReport([{ ...row, memberPlacementTag: setting }]);
  await user.click(await screen.findByText("Placement evidence for orders · vhost /payments"));
  const definition = screen.getByText("Current placement tag").nextElementSibling!;
  expect(definition).toHaveTextContent(label);
  if (status === "known") expect(within(definition as HTMLElement).getByText("Operator policy · Value omitted")).toBeVisible();
  if (status === "unknown") expect(within(definition as HTMLElement).getByText("captured_null")).toBeVisible();
});
