import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import * as api from "../api/topology";
import type {
  CaptureComparison, ComparisonPage, ComparisonRow, PrincipalComparisonPage, PrincipalComparisonRow,
  QuorumPlacementRow, QuorumScenarioRow, StreamEvidenceRow, VhostCapacityRow,
} from "../types/comparisons";
import { ComparisonResults } from "./ComparisonResults";
import { ComparePermissionExplanation } from "./PermissionExplanation";
import type { PermissionExplanation } from "../types/permissionOperations";
import type { PublicationSummary } from "../types/publication";

it("distinguishes an undetermined comparison from an unchanged permission outcome", () => {
  const before: PermissionExplanation = {
    operation: "basic.publish", status: "fail", applicability: "applicable", resources: [], gaps: [],
    checks: [{ resource: { name: "events", vhost: "/", kind: "exchange" }, grantKind: "topic", field: "write",
      subject: "", subjectOmitted: false, pattern: null, patternOmitted: true, status: "no_match", gaps: [] }],
  };
  const { rerender } = render(<ComparePermissionExplanation comparison={{
    changed: null, before, after: { ...before, status: "undetermined", applicability: "inapplicable", checks: [], gaps: ["internal_exchange"] },
  }} />);
  expect(screen.getByText(/Permission change undetermined/)).toBeVisible();
  const first = within(screen.getByRole("region", { name: "Before permission explanation" }));
  const second = within(screen.getByRole("region", { name: "After permission explanation" }));
  expect(first.getByText("Fail", { exact: true })).toBeVisible();
  expect(first.getByText("Withheld", { exact: true })).toBeVisible();
  expect(first.getByText("(empty string)", { exact: true })).toBeVisible();
  expect(second.getByText("Inapplicable", { exact: true })).toBeVisible();
  rerender(<ComparePermissionExplanation comparison={{ changed: false, before, after: before }} />);
  expect(screen.getByText(/Permission outcome unchanged/)).toBeVisible();
});

const noGaps = { beforeGaps: [], afterGaps: [] };
const comparisonId = "test-report";
const expiresAt = "2026-12-14T13:00:00Z";
const account = "svc/billing+report";
const row: PrincipalComparisonRow = {
  type: "principal", principalIndex: 20, name: account,
  before: { ordinaryGrants: 1, topicGrants: 1, ordinaryWildcards: 0, topicWildcards: 1 },
  after: { ordinaryGrants: 1, topicGrants: null, ordinaryWildcards: 1, topicWildcards: null },
  ordinaryRowCount: 1, topicRowCount: 0, tagRowCount: 1,
  managementTags: { ...noGaps, beforeCount: 1, afterCount: 2, addedCount: 1, removedCount: 0 },
};
const result: CaptureComparison = {
  comparisonId, expiresAt, clusterIdentity: "captured", routing: null, policyCheck: null,
  permissionOperation: null, publicationReachability: null,
  categories: [{ ...noGaps, category: "principals", count: 21, indeterminate: true }],
  permissionEvidence: { ordinary: noGaps, users: noGaps,
    topic: { beforeGaps: [], afterGaps: ["topic_permissions_not_captured"] } },
};
const ordinary: PrincipalComparisonPage = {
  comparisonId, expiresAt, principalIndex: row.principalIndex, kind: "ordinary",
  offset: 0, limit: 20, total: 1,
  items: [{
    type: "grant_change", vhost: "/billing", exchange: null, change: "changed",
    beforeStatus: "captured", afterStatus: "captured",
    fields: [{
      field: "write", before: null, after: ".*", beforeOmitted: true, afterOmitted: false,
      enteredWildcard: true, leftWildcard: false,
    }],
  }],
};

const zeroOffset = { status: "known", value: "0", evidence: [], uncertainties: [] } as const;
const appliedOffset = {
  status: "unknown", value: null, evidence: [], uncertainties: ["stream_creation_configuration_not_captured"],
  declaredArgument: zeroOffset, observedArgument: zeroOffset, argumentsConflict: false,
} as const;

it("keeps independent stream pages, counts, evidence gaps and keyboard focus", async () => {
  const user = userEvent.setup();
  const offset: StreamEvidenceRow = {
    type: "stream_evidence", setting: "stream_initial_offset", queue: { vhost: "/payments", name: "events-archive" },
    before: appliedOffset,
    after: {
      ...appliedOffset, argumentsConflict: true, observedArgument: { ...zeroOffset, value: "4611686018427387903" },
      uncertainties: ["conflicting_evidence", "stream_creation_configuration_not_captured"],
    },
  };
  const gaps = { beforeGaps: [], afterGaps: ["queues_not_captured"], indeterminate: true } as const;
  const readPage = vi.spyOn(api, "fetchComparisonPage").mockImplementation(async (_, category, start) => {
    const empty = category === "stream_evidence_unavailable";
    return {
      comparisonId, expiresAt, category, offset: start, limit: 20, total: empty ? 0 : 21,
      items: empty ? [] : start === 20 ? [offset] : Array.from({ length: 20 }, (_, index) => ({
        ...offset, queue: { vhost: "/ops", name: `events-${index}` },
      })),
    };
  });
  render(<ComparisonResults expectation={null} result={{ ...result, categories: [
    { ...gaps, category: "stream_evidence_changed", count: 21 },
    { ...gaps, category: "stream_evidence_conflicts", count: 21 },
    { ...gaps, category: "stream_evidence_unavailable", count: 0 },
  ] }} />);

  const select = screen.getByRole("combobox", { name: "Result category" });
  expect(within(select).getByRole("group", { name: "Stream evidence" })).toBeVisible();
  expect(await screen.findByText("Rows 1–20 of 21")).toBeVisible();
  const next = screen.getByRole("button", { name: "Next" });
  next.focus();
  await user.keyboard("{Enter}");
  expect(await screen.findByText("Row 21 of 21")).toBeVisible();
  expect(next).toHaveFocus();
  expect(screen.getByText("4611686018427387903", { exact: true })).toBeVisible();
  expect(screen.getByText("Declared and observed arguments conflict.")).toBeVisible();
  expect(screen.getByText(/Matching inputs cannot establish the value used at creation/)).toBeVisible();
  expect(screen.getByText(/Queue “events-archive” in vhost “\/payments”/)).toBeVisible();
  expect(readPage).toHaveBeenLastCalledWith(comparisonId, "stream_evidence_changed", 20, expect.any(AbortSignal));

  select.focus();
  await user.selectOptions(select, "stream_evidence_conflicts");
  expect(await screen.findByText("Rows 1–20 of 21")).toBeVisible();
  expect(select).toHaveFocus();
  expect(readPage).toHaveBeenLastCalledWith(comparisonId, "stream_evidence_conflicts", 0, expect.any(AbortSignal));
  await user.selectOptions(select, "stream_evidence_unavailable");
  expect(await screen.findByText("No unavailable stream inputs were reported.")).toBeVisible();
  expect(screen.getByText("After:", { exact: true }).parentElement).toHaveTextContent(/The definitions export is missing the queues section/);
  expect(screen.getByText("Incomplete evidence")).toBeVisible();
  expect(readPage).toHaveBeenLastCalledWith(comparisonId, "stream_evidence_unavailable", 0, expect.any(AbortSignal));
});

it("keeps stream input states and segment policy evidence distinct on each side", async () => {
  const emptyArgument = { status: "unset", value: null, evidence: [], uncertainties: [] } as const;
  const segment: StreamEvidenceRow = {
    type: "stream_evidence", queue: { vhost: "/payments", name: null }, setting: "stream_max_segment_size_bytes",
    before: {
      ...appliedOffset,
      observedArgument: emptyArgument,
      declaredArgument: { ...emptyArgument, status: "known" },
      evidence: [{ source: "regular_policy", policyName: "segments", value: "8192", valueOmitted: false }],
    },
    after: {
      ...appliedOffset,
      status: "not_applicable", uncertainties: [],
      declaredArgument: { ...emptyArgument, status: "known", value: "1048576" },
      observedArgument: { ...emptyArgument, status: "unknown", uncertainties: ["captured_null"] },
      evidence: [{ source: "effective_policy", policyName: null, value: null, valueOmitted: true }],
    },
  };
  vi.spyOn(api, "fetchComparisonPage").mockResolvedValue({
    comparisonId, expiresAt, category: "stream_evidence_changed", offset: 0, limit: 20, total: 1, items: [segment],
  });
  render(<ComparisonResults expectation={null} result={{ ...result, categories: [
    { ...noGaps, category: "stream_evidence_changed", count: 1, indeterminate: false },
  ] }} />);
  await screen.findByText("Queue (name withheld) in vhost “/payments”");
  const before = within(screen.getByText("Before", { exact: true }).closest("div")!);
  expect(before.getByText("Value withheld")).toBeVisible();
  expect(before.getByText("Unset")).toBeVisible();
  expect(before.getByText("Regular policy (segments) · 8192 bytes")).toBeVisible();
  const after = within(screen.getByText("After", { exact: true }).closest("div")!);
  expect(after.getByText("Inapplicable")).toBeVisible();
  expect(after.getByText("1048576 bytes")).toBeVisible();
  expect(after.getByText("Unknown")).toBeVisible();
  expect(after.getByText(/Capture contains an explicit null/)).toBeVisible();
  expect(after.getByText("Effective policy · Value omitted")).toBeVisible();
});

it("keeps withheld declaration names distinct from virtual host rows", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "fetchComparisonPage").mockImplementation(async (_, category) => ({
    comparisonId, expiresAt, category, offset: 0, limit: 20, total: 1,
    items: [{
      type: "declaration", change: "attributes", vhost: "/payments", name: null,
      changedFields: [category === "vhosts" ? "default_queue_type" : "definition"], indeterminateFields: [],
    }],
  }));
  render(<ComparisonResults expectation={null} result={{ ...result, categories: [
    { ...noGaps, category: "regular_policies", count: 1, indeterminate: false },
    { ...noGaps, category: "vhosts", count: 1, indeterminate: false },
  ] }} />);

  expect(await screen.findByRole("listitem")).toHaveTextContent("(name withheld) in /payments");
  await user.selectOptions(screen.getByRole("combobox", { name: "Result category" }), "vhosts");
  const vhost = await screen.findByRole("listitem");
  expect(vhost).toHaveTextContent("/payments");
  expect(vhost).not.toHaveTextContent("(name withheld)");
});

it("shows exact quorum setting changes alongside unavailable timeout evidence", async () => {
  const queue = { name: "orders", vhost: "/ops" };
  const base = { type: "effective_queue_setting", queue, change: "changed" } as const;
  const known = (value: string) => ({ status: "known", value, evidence: [], uncertainties: [] } as const);
  const items: ComparisonRow[] = [
    { ...base, setting: "delivery_limit", before: known("5"), after: known("-1") },
    { ...base, setting: "delivery_count_basis", before: known("acquired"), after: known("failed") },
    { ...base, setting: "delayed_retry_min", before: known("20"), after: known("9007199254740993") },
    { ...base, setting: "effective_dead_letter_strategy", before: known("disabled"), after: known("at-least-once") },
    { ...base, setting: "dead_letter_exchange", before: known(""), after: known("retry-dlx") },
    {
      ...base, change: "unavailable", setting: "consumer_disconnected_timeout",
      before: { status: "not_applicable", value: null, evidence: [], uncertainties: [] },
      after: { status: "unknown", value: null, evidence: [], uncertainties: ["broker_default_not_captured"] },
    },
    { ...base, setting: "consumer_timeout", before: known("1000"), after: known("2000") },
  ];
  vi.spyOn(api, "fetchComparisonPage").mockResolvedValue({
    comparisonId, expiresAt, category: "effective_queue_settings", offset: 0, limit: 20,
    total: items.length, items,
  });
  render(<ComparisonResults expectation={null} result={{ ...result, categories: [
    { ...noGaps, category: "effective_queue_settings", count: items.length, indeterminate: true },
  ] }} />);
  expect(await screen.findByText("Unlimited (-1)", { exact: true })).toBeVisible();
  expect(screen.getByText("Incomplete evidence")).toBeVisible();
  for (const [label, before, after] of [
    ["Delivery count basis", "acquired", "failed"],
    ["Minimum retry delay", "20 ms", "9007199254740993 ms"],
    ["Effective dead-letter strategy", "disabled", "at-least-once"],
    ["Configured dead-letter exchange", "Unnamed default exchange", "“retry-dlx”"],
    ["Consumer acknowledgement timeout", "1000 ms", "2000 ms"],
  ]) {
    const row = within(screen.getByText(label, { exact: true }).closest("li")!);
    expect(row.getByText(before, { exact: true })).toBeVisible();
    expect(row.getByText(after, { exact: true })).toBeVisible();
  }
  const timeout = within(screen.getByText("Disconnected consumer timeout", { exact: true }).closest("li")!);
  expect(timeout.getByText("Inapplicable")).toBeVisible();
  expect(timeout.getByText("Unknown")).toBeVisible();
  expect(timeout.getByText("Broker default missing from the capture")).toBeVisible();
});

it("shows a publication loss alongside the surviving structural route and pages the SDK issues", async () => {
  const before: PublicationSummary = {
    origin: { vhost: "/", name: "events", kind: "exchange" },
    permission: { operation: "basic.publish", status: "pass", applicability: "applicable", resources: [], checks: [], gaps: [] },
    openBranch: false, reachableCount: 1, establishedCount: 1, conditionalCount: 0,
  };
  vi.spyOn(api, "fetchComparisonPage").mockImplementation(async (_, category, offset) => ({
    comparisonId, expiresAt, category, offset, limit: 20, total: 1,
    items: category === "publication_queues" ? [{
      type: "publication_change", queue: { vhost: "/", name: "A", kind: "queue" }, change: "lost",
      before: "reachable", after: "unreachable", beforeStructural: "established", afterStructural: "established",
    }] : [{ type: "publication_issue", resource: before.origin, reason: "incomplete_binding" }],
  }));
  render(<ComparisonResults result={{ ...result, categories: [
    { ...noGaps, count: 1, category: "publication_queues", indeterminate: false },
    { ...noGaps, count: 1, category: "publication_after_issues", indeterminate: false },
  ], publicationReachability: {
    before, after: { ...before, reachableCount: 0, permission: { ...before.permission, status: "fail" } },
    gainedCount: 0, lostCount: 1, undeterminedCount: 0,
  } }} expectation={null} />);
  expect(await screen.findByText("Reachability lost")).toBeVisible();
  expect(screen.getByText("Unreachable · Established route")).toBeVisible();
  expect(screen.queryByRole("button", { name: /A · vhost/ })).not.toBeInTheDocument();
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: "Result category" }), "publication_after_issues");
  expect(await screen.findByText(/lacks binding details/)).toBeVisible();
  expect(screen.queryByText("Reachability lost")).not.toBeInTheDocument();
  expect(screen.getByText("0 gained · 1 lost · 0 undetermined")).toBeVisible();
});

it("preserves quorum evidence states and ignores a stale placement page after changing categories", async () => {
  const queue = { name: "orders", vhost: "/ops" };
  const placement: QuorumPlacementRow = {
    type: "quorum_placement", queue, before: null,
    after: { members: [null], onlineMembers: [], leader: null, leaderOmitted: true, requiredMajority: 1, observedFailureMargin: -1 },
    membersJoined: null, membersLeft: null, declaration: { kind: "type_changed", beforeType: "classic", afterType: "quorum" },
    fields: { changed: [], gained: [], lost: [], unavailable: [] },
  };
  const side = { affected: true, leaderFailed: null, failedMembers: [], unmappedMembers: ["rabbit@B"],
    memberMajorityAfterFailure: null, observedOnlineMajorityAfterFailure: null, observedFailureMarginAfterFailure: null };
  const scenario: QuorumScenarioRow = {
    type: "quorum_scenario", queue, before: side, after: { ...side, leaderFailed: false },
    memberMajorityLost: false, observedOnlineMajorityLost: false,
    fields: { changed: [], gained: ["leader_failed"], lost: ["failed_members"], unavailable: ["observed_failure_margin_after_failure"] },
  };
  const basePage = { comparisonId, expiresAt, offset: 0, limit: 20, total: 1 };
  const placementPage: ComparisonPage = { ...basePage, category: "quorum_placement", items: [placement] };
  let resolvePlacement!: (page: ComparisonPage) => void;
  const pending = new Promise<ComparisonPage>((resolve) => { resolvePlacement = resolve; });
  const readPage = vi.spyOn(api, "fetchComparisonPage")
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ ...basePage, category: "quorum_scenario", items: [scenario] })
    .mockResolvedValueOnce(placementPage);
  render(<ComparisonResults expectation={null} result={{ ...result, categories: [
    { ...noGaps, category: "quorum_placement", count: 1, indeterminate: false },
    { ...noGaps, category: "quorum_scenario", count: 1, indeterminate: true },
  ] }} />);
  const user = userEvent.setup();
  const select = screen.getByRole("combobox", { name: "Result category" });
  expect(select).toHaveValue("quorum_placement");
  await user.selectOptions(select, "quorum_scenario");
  expect(readPage.mock.calls[0]?.[3].aborted).toBe(true);
  expect(await screen.findByText("Evidence gained: Leader failed")).toBeVisible();
  expect(screen.getByText("Evidence lost: Failed members")).toBeVisible();
  expect(screen.getByText("Evidence unavailable on both sides: Reported online margin after loss")).toBeVisible();
  expect(screen.getAllByText("rabbit@B")).toHaveLength(2);
  expect(screen.queryByText(/Known loss of/)).not.toBeInTheDocument();
  await act(async () => { resolvePlacement(placementPage); });
  expect(screen.queryByText(/Queue type changed/)).not.toBeInTheDocument();
  await user.selectOptions(select, "quorum_placement");
  expect(await screen.findByText("Queue type changed (classic → quorum)")).toBeVisible();
  expect(screen.getByText("No quorum placement on this side.")).toBeVisible();
  expect(screen.getAllByText("Name withheld")).toHaveLength(2);
});

function renderReport(comparison = result, principal = row) {
  const readSummary = vi.spyOn(api, "fetchComparisonPage").mockImplementation(async (_, category, offset) => ({
    comparisonId, expiresAt, category, offset, limit: 20, total: 21, items: offset === 20 ? [principal] : [],
  }));
  render(<ComparisonResults result={comparison} expectation={null} />);
  return { readSummary, user: userEvent.setup() };
}

it("opens safe grant edits on the second principal page and restores the opener", async () => {
  const readPage = vi.spyOn(api, "fetchPrincipalComparisonPage").mockResolvedValue(ordinary);
  const { user, readSummary } = renderReport();
  await user.click(screen.getByRole("button", { name: "Next" }));
  const inspect = await screen.findByRole("button", { name: `Inspect changes for ${account}` });
  await user.click(inspect);
  const detail = within(screen.getByRole("region", { name: account }));
  expect(detail.getByRole("heading", { name: account })).toHaveFocus();
  expect(await detail.findByText("Grant changed")).toBeVisible();
  expect(detail.getByText("Pattern text omitted")).toBeVisible();
  expect(detail.getByText(/Entered literal wildcard/)).toBeVisible();
  expect(readPage).toHaveBeenCalledWith(comparisonId, 20, "ordinary", 0, expect.any(AbortSignal));
  await user.click(detail.getByRole("button", { name: "Back to principals" }));
  expect(inspect).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent("Row 21 of 21");
  expect(readSummary).toHaveBeenCalledTimes(2);
});

it("ignores stale grant evidence while showing the independently missing topic section", async () => {
  let finishOrdinary!: (page: PrincipalComparisonPage) => void;
  const pending = new Promise<PrincipalComparisonPage>((resolve) => { finishOrdinary = resolve; });
  const readPage = vi.spyOn(api, "fetchPrincipalComparisonPage").mockImplementation((_, _index, kind) =>
    kind === "ordinary" ? pending : Promise.resolve({ ...ordinary, kind, total: 0, items: [] }));
  const { user } = renderReport();
  await user.click(screen.getByRole("button", { name: "Next" }));
  await user.click(await screen.findByRole("button", { name: `Inspect changes for ${account}` }));
  const detail = within(screen.getByRole("region", { name: account }));
  await user.selectOptions(detail.getByRole("combobox", { name: "Principal evidence" }), "topic");
  expect(await detail.findByText("No grant differences could be confirmed.")).toBeVisible();
  expect(detail.getByText(/missing the topic permissions section/)).toBeVisible();
  expect(readPage.mock.calls[0]?.[4].aborted).toBe(true);
  await act(async () => { finishOrdinary(ordinary); });
  expect(detail.queryByText("Grant changed")).not.toBeInTheDocument();
});

it("keeps keyboard focus in the principal report when retrying evidence", async () => {
  const readPage = vi.spyOn(api, "fetchPrincipalComparisonPage")
    .mockRejectedValueOnce(new Error("Temporary failure"))
    .mockResolvedValue(ordinary);
  const { user } = renderReport();
  await user.click(screen.getByRole("button", { name: "Next" }));
  await user.click(await screen.findByRole("button", { name: `Inspect changes for ${account}` }));
  const detail = within(screen.getByRole("region", { name: account }));
  const retry = await detail.findByRole("button", { name: "Retry page" });
  retry.focus();
  await user.keyboard("{Enter}");
  expect(detail.getByRole("heading", { name: account })).toHaveFocus();
  expect(await detail.findByText("Grant changed")).toBeVisible();
  expect(readPage).toHaveBeenCalledTimes(2);
});

it("keeps other principals' grant conflicts in the comparison summary", async () => {
  const comparison: CaptureComparison = { ...result, permissionEvidence: {
    ...result.permissionEvidence, ordinary: { beforeGaps: [], afterGaps: ["ambiguous_declaration"] },
  } };
  vi.spyOn(api, "fetchPrincipalComparisonPage").mockImplementation(async (_, _index, kind) => ({
    ...ordinary, kind, total: 0, items: [],
  }));
  const { user } = renderReport(comparison, { ...row, ordinaryRowCount: 0 });
  const conflict = /The export gives conflicting declarations/;
  expect(screen.getByText(conflict)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Next" }));
  await user.click(await screen.findByRole("button", { name: `Inspect changes for ${account}` }));
  const detail = within(screen.getByRole("region", { name: account }));
  await user.selectOptions(detail.getByRole("combobox", { name: "Principal evidence" }), "ordinary");
  expect(await detail.findByText("No grant differences found.")).toBeVisible();
  expect(detail.queryByText(conflict)).not.toBeInTheDocument();
});

it("shows exact virtual host capacity values and presents edits alongside a gap", async () => {
  const capacity: VhostCapacityRow = {
    type: "vhost_capacity", vhost: "/billing", declarationChange: null,
    before: { maxQueues: { status: "capped", value: "5" }, maxConnections: { status: "unlimited", value: "-1" },
      capturedQueueCount: "2", queueLimitMinusCapturedCount: "3" },
    after: { maxQueues: { status: "blocked", value: "0" }, maxConnections: { status: "capped", value: "9007199254740993" },
      capturedQueueCount: null, queueLimitMinusCapturedCount: null },
    changedFields: ["max_queues", "max_connections"], indeterminateFields: ["captured_queue_count"],
  };
  const read = vi.spyOn(api, "fetchComparisonPage").mockResolvedValue({
    comparisonId, expiresAt, category: "vhost_capacity", offset: 0, limit: 20, total: 1, items: [capacity],
  });
  render(<ComparisonResults result={{ ...result, categories: [{ ...noGaps, category: "vhost_capacity",
    count: 1, indeterminate: true, afterGaps: ["queues_not_captured"] }] }} expectation={null} />);
  const user = userEvent.setup();
  expect(await screen.findByText(/missing the queues section/)).toBeVisible();
  await user.click(await screen.findByText("Virtual host /billing"));
  const table = within(screen.getByRole("table", { name: "Virtual host /billing capacity" }));
  expect(table.getByRole("cell", { name: "Capped (9007199254740993)" })).toBeVisible();
  expect(table.getByRole("cell", { name: "Blocked (0)" })).toBeVisible();
  expect(table.getByRole("cell", { name: "Unlimited (-1)" })).toBeVisible();
  expect(table.getByRole("cell", { name: "+3" })).toBeVisible();
  expect(table.getByRole("cell", { name: "Not captured" })).toBeVisible();
  expect(screen.getByText("Confirmed changes · Maximum queues, Maximum connections")).toBeVisible();
  expect(screen.getByText("Comparison unavailable · Captured queue count")).toBeVisible();
  expect(read).toHaveBeenCalledWith(comparisonId, "vhost_capacity", 0, expect.any(AbortSignal));
});

it("shows the policy comparison's ordered evidence and separates unavailable settings from unset and inapplicable", () => {
  vi.spyOn(api, "fetchComparisonPage").mockImplementation(() => new Promise(() => {}));
  render(<ComparisonResults expectation={null} policyCheck={{ vhost: "/east", queueName: "events", conditions: [
    { kind: "dead_letter_exchange_is", exchangeName: "" },
    { kind: "byte_limit_at_most", maxBytes: "9007199254740993" },
    { kind: "selects_policy", policyKind: "operator", policyName: "shared" },
  ] }} result={{ ...result, policyCheck: {
    before: { verdict: "violated", gaps: [], conditions: [
      { verdict: "violated", selection: null, setting: { status: "not_applicable", value: null, evidence: [], uncertainties: [] } },
      { verdict: "satisfied", selection: null, setting: { status: "known", value: "9007199254740993", uncertainties: [],
        evidence: [{ source: "operator_policy", policyName: "shared", value: "9007199254740993", valueOmitted: false }] } },
      { verdict: "undetermined", setting: null, selection: { status: "not_captured", policyName: null } },
    ] },
    after: { verdict: "violated", gaps: ["queues_not_captured"], conditions: [
      { verdict: "violated", selection: null, setting: { status: "unset", value: null, evidence: [], uncertainties: [] } },
      { verdict: "undetermined", selection: null, setting: null },
      { verdict: "satisfied", selection: { status: "selected", policyName: null }, setting: null },
    ] },
  } }} />);
  const before = within(screen.getByRole("region", { name: "Before policy check" }));
  const after = within(screen.getByRole("region", { name: "After policy check" }));
  expect(before.getAllByRole("listitem")[0]).toHaveTextContent(/Configured dead-letter exchange is .*default exchange.* · violated/);
  expect(before.getByText("Configured exchange · Inapplicable")).toBeVisible();
  expect(before.getByText("Operator policy (shared) · 9007199254740993")).toBeVisible();
  expect(before.getByText("Policy selection evidence unavailable in this capture.")).toBeVisible();
  expect(after.getByText(/missing the queues section/)).toBeVisible();
  expect(after.getByText("Configured exchange · Unset")).toBeVisible();
  expect(after.getByText("Evidence unavailable.")).toBeVisible();
  expect(after.getByText("Broker selected a policy. Name omitted.")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Routing expectation" })).not.toBeInTheDocument();
});
