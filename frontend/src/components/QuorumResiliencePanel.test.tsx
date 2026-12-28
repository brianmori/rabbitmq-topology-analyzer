import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import * as api from "../api/topology";
import type { useQuorumRun } from "../operations/useQuorumRun";
import { topologyFixture } from "../test/api-fixtures";
import type { QueueLimitSetting, QuorumPage, QuorumPlacementDomains, QuorumQueueRow } from "../types/topology";
import { CAPTURED_QUORUM } from "../operations/quorum";
import { QuorumNodeTags } from "./QuorumNodeTags";
import { QuorumResiliencePanel } from "./QuorumResiliencePanel";

const row: QuorumQueueRow = {
  nodeId: "payments-orders", name: "orders", vhost: "/payments", members: null, onlineMembers: null,
  leader: null, requiredMajority: null, observedOnlineMajority: null, observedFailureMargin: null,
  impact: null, placementDomains: null,
  memberPlacementTag: {
    status: "known", value: "Region  East", uncertainties: [], evidence: [
      { source: "operator_policy", policyName: "operator-placement", value: "Region  East", valueOmitted: false },
      { source: "regular_policy", policyName: "regular-placement", value: "rack", valueOmitted: false },
    ],
  },
};

function openReport(items: QuorumQueueRow[]) {
  const parameters = CAPTURED_QUORUM;
  const { source, analysisId, snapshotRevision } = topologyFixture;
  const run = {
    parameters, brokerNodes: [], active: false, scheduling: false, statusText: "Quorum resilience complete.",
    start: vi.fn(), editScenario: vi.fn(), cancel: vi.fn(), retry: vi.fn(), stopWaiting: vi.fn(),
    canCancel: false, canRetry: false, canStopWaiting: false,
    completed: {
      runId: "fixture-run", operation: "quorum_resilience", status: "succeeded", source, analysisId, snapshotRevision,
      createdAt: "2026-12-28T00:00:00Z", startedAt: null, finishedAt: null,
      heartbeatExpiresAt: null, resultExpiresAt: null, error: null, parameters, brokerNodes: null,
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

it("applies exact tag observations together and keeps unknown values separate from removed rows", async () => {
  const user = userEvent.setup();
  const onApply = vi.fn();
  const known = { broker: "rabbit@a", key: "az", value: "West 1" };
  render(<QuorumNodeTags brokers={["rabbit@a", "rabbit@b"]} applied={[known]} busy={false} onApply={onApply} />);
  await user.click(screen.getByText("Placement domains", { exact: true }));
  const add = screen.getByRole("button", { name: "Add tag observation" });
  await user.click(add);
  const second = within(screen.getByRole("group", { name: "Observation 2" }));
  const broker = second.getByRole("combobox", { name: "Broker" });
  expect(broker).toHaveFocus();
  expect(within(broker).getAllByRole("option").map((option) => option.textContent))
    .toEqual(["Select a broker", "rabbit@a", "rabbit@b"]);
  await user.selectOptions(broker, "rabbit@a");
  await user.type(second.getByRole("textbox", { name: "Tag key" }), "az");
  await user.click(second.getByRole("checkbox", { name: "Value unknown" }));
  expect(second.getByRole("textbox", { name: "Tag value" })).toBeDisabled();
  expect(onApply).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Apply tag observations" }));
  expect(onApply).toHaveBeenCalledExactlyOnceWith([known, { ...known, value: null }]);
  await user.click(second.getByRole("button", { name: "Remove observation 2" }));
  expect(add).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Clear tag observations" }));
  expect(onApply).toHaveBeenLastCalledWith([]);
});

it("preserves independent verdicts when the exact remaining counts are unavailable", async () => {
  const domains: QuorumPlacementDomains = {
    groups: [{
      domain: "west", members: ["rabbit@a", "rabbit@b"], leader: "rabbit@a", onlineMembers: null,
      remainingMemberCount: null, remainingOnlineCount: null, loss: {
        leaderFailed: true, failedMembers: ["rabbit@a", "rabbit@b"], unmappedMembers: ["rabbit@c"],
        memberMajorityAfterFailure: false, observedOnlineMajorityAfterFailure: null,
        observedFailureMarginAfterFailure: null,
      },
    }],
    unmappedMembers: ["rabbit@c"], conflictingMembers: [],
    evidence: [{ broker: "rabbit@c", key: "az", value: null, valueOmitted: false }],
  };
  const { user } = openReport([{ ...row, placementDomains: domains }]);
  await user.click(await screen.findByText("Placement evidence for orders · vhost /payments"));
  const west = within(screen.getByRole("region", { name: "Domain west" }));
  expect(west.getByText("Below required majority")).toBeVisible();
  expect(west.getByText("Not captured")).toBeVisible();
  expect(west.getAllByText("Unknown")).toHaveLength(4);
  expect(screen.getByRole("list", { name: "Matching tag observations" })).toHaveTextContent("rabbit@c · az · Value unknown");
});

it("ignores an obsolete placement page after a newer evaluation", async () => {
  const { source, analysisId, snapshotRevision } = topologyFixture;
  const completed = {
    runId: "old", operation: "quorum_resilience", status: "succeeded", source, analysisId, snapshotRevision,
    createdAt: "2026-12-28T00:00:00Z", startedAt: null, finishedAt: null, heartbeatExpiresAt: null,
    resultExpiresAt: null, error: null, parameters: CAPTURED_QUORUM, brokerNodes: null,
    result: { ...CAPTURED_QUORUM, brokerNodes: [], queueCount: 1 },
  } as const;
  const props = {
    computeRunActive: false, resourceVisibility: () => ({ kind: "visible" } as const),
    onNavigateResource: vi.fn(), requestErrorMessage: (_: unknown, fallback: string) => fallback,
  };
  const run = {
    active: false, scheduling: false, statusText: "", parameters: CAPTURED_QUORUM, brokerNodes: [],
    start: vi.fn(), editScenario: vi.fn(), cancel: vi.fn(), retry: vi.fn(), stopWaiting: vi.fn(),
    canCancel: false, canRetry: false, canStopWaiting: false, completed,
  };
  let resolveOld!: (page: QuorumPage) => void;
  const page = { runId: "old", snapshotRevision, offset: 0, limit: 20, total: 1, items: [{ ...row, name: "old queue" }] };
  const fetch = vi.spyOn(api, "fetchQuorumPage")
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
    .mockResolvedValueOnce({ ...page, runId: "current", items: [row] });
  const { rerender } = render(<QuorumResiliencePanel run={run} {...props} />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  rerender(<QuorumResiliencePanel run={{ ...run, completed: { ...completed, runId: "current" } }} {...props} />);
  expect(await screen.findByRole("button", { name: "orders · vhost /payments" })).toBeVisible();
  await act(async () => resolveOld(page));
  expect(fetch.mock.calls[0][3].aborted).toBe(true);
  expect(screen.queryByText("old queue · vhost /payments")).not.toBeInTheDocument();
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
