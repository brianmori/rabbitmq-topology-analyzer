import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import * as api from "../api/topology";
import { topologyFixture } from "../test/api-fixtures";
import type { QueueLimitsPage, QueueLimitsRow, QuorumDeliverySettings } from "../types/topology";
import { QueueLimitsPanel } from "./QueueLimitsPanel";

const unset = { status: "unset", value: null, evidence: [], uncertainties: [] } as const;
const inapplicable = { ...unset, status: "not_applicable" } as const;
const unknown = { ...unset, status: "unknown", uncertainties: ["policy_selection_not_captured"] } as const;

const quorumDelivery: QuorumDeliverySettings = {
  brokerVersion: "4.4.2",
  deliveryLimit: {
    ...unset, status: "known", value: "-1",
    evidence: [{ source: "queue_argument", value: "-1", policyName: null, valueOmitted: false }],
  },
  deliveryCountBasis: { ...unset, status: "known", value: "failed" },
  configuredRetryType: {
    ...unset, status: "known", value: "all",
    evidence: [{ source: "regular_policy", value: "all", policyName: "retry-orders", valueOmitted: false }],
  },
  delayedRetryType: { ...unset, status: "known", value: "disabled" },
  delayedRetryMin: inapplicable,
  delayedRetryMax: inapplicable,
  consumerTimeout: {
    ...unset, status: "known", value: "120000",
    evidence: [
      { source: "queue_argument", value: "120000", policyName: null, valueOmitted: false },
      { source: "regular_policy", value: "9007199254740993", policyName: "ack-orders", valueOmitted: false },
    ],
  },
  consumerDisconnectedTimeout: {
    ...unset, status: "known", value: "60000",
    evidence: [{ source: "queue_argument", value: "60000", policyName: null, valueOmitted: false }],
  },
  deadLetterStrategy: unset,
  effectiveDeadLetterStrategy: unknown,
  overflow: { ...unset, status: "known", value: "drop-head" },
  issues: ["retry_disabled_without_minimum"],
};

const payments: QueueLimitsRow = {
  nodeId: "payments-orders", name: "orders", vhost: "/payments", queueType: "quorum",
  messageTtlMs: unset, queueExpiryMs: unset, maxLength: unset, maxLengthBytes: unset, overflow: unset,
  streamMaxAgeMs: inapplicable, streamMaxLengthBytes: inapplicable, streamRetentionStatus: null,
  streamMaxSegmentSizeBytes: null,
  streamInitialOffset: null,
  quorumDelivery,
};

const archive: QueueLimitsRow = {
  ...payments, nodeId: "payments-archive", name: "events-archive", queueType: "stream", quorumDelivery: null,
  streamRetentionStatus: "configured",
  streamMaxAgeMs: { ...unset, status: "known", value: "7200000" },
  streamMaxLengthBytes: { ...unset, status: "known", value: "9007199254740993" },
  streamMaxSegmentSizeBytes: {
    status: "unknown", value: null,
    evidence: [
      { source: "queue_argument", value: "1048576", policyName: null, valueOmitted: false },
      { source: "regular_policy", value: "9007199254740995", policyName: "segment-size", valueOmitted: false },
    ],
    uncertainties: ["stream_creation_configuration_not_captured"],
    declaredArgument: { ...unset, status: "known", value: "1048576" },
    observedArgument: { ...unset, status: "known", value: "1048576" },
    argumentsConflict: false,
  },
  streamInitialOffset: {
    ...unset, status: "unknown",
    uncertainties: ["conflicting_evidence", "stream_creation_configuration_not_captured"],
    declaredArgument: { ...unset, status: "known", value: "0" },
    observedArgument: { ...unset, status: "known", value: "42" },
    argumentsConflict: true,
  },
};

afterEach(() => vi.restoreAllMocks());

it("expands delivery evidence for the exact quorum queue and reveals it by wire ID", async () => {
  const user = userEvent.setup();
  const onNavigateResource = vi.fn();
  vi.spyOn(api, "fetchQueueLimits").mockResolvedValue({
    snapshotRevision: topologyFixture.snapshotRevision, limit: 20, offset: 0, total: 3,
    items: [
      payments,
      {
        ...payments, nodeId: "ops-orders", vhost: "/ops",
        quorumDelivery: {
          ...quorumDelivery,
          delayedRetryType: { ...unset, status: "known", value: "all" },
          delayedRetryMin: { ...unset, status: "known", value: "25" },
          delayedRetryMax: { ...unset, status: "known", value: "9007199254740993" },
          consumerTimeout: { ...unset, status: "known", value: "0" },
          consumerDisconnectedTimeout: {
            ...unset, status: "unknown", uncertainties: ["captured_null"],
            evidence: [{ source: "queue_argument", value: null, policyName: null, valueOmitted: false }],
          },
          issues: [],
        },
      },
      { ...payments, nodeId: "classic", name: "classic-orders", queueType: "classic", quorumDelivery: null },
    ],
  });
  render(<QueueLimitsPanel active snapshot={topologyFixture} computeRunActive={false}
    onPendingChange={vi.fn()} onNavigateResource={onNavigateResource}
    resourceVisibility={() => ({ kind: "hidden", reason: "Hidden by graph filters." })}
    requestErrorMessage={(_, fallback) => fallback} />);

  const toggle = await screen.findByLabelText("Quorum delivery for orders · vhost /payments");
  const opsToggle = screen.getByLabelText("Quorum delivery for orders · vhost /ops");
  expect(screen.getAllByLabelText(/^Quorum delivery for /)).toHaveLength(2);
  const details = within(toggle.closest("details")!);
  expect(details.getByText("Unlimited (-1)", { exact: true })).not.toBeVisible();
  screen.getByText("Limits and evidence for orders · vhost /payments").focus();
  await user.tab();
  expect(toggle).toHaveFocus();
  await user.click(toggle);
  for (const value of ["Unlimited (-1)", "Disabled", "Unset", "Inapplicable", "Unknown"]) {
    expect(details.getAllByText(value, { exact: true })[0]).toBeVisible();
  }
  expect(details.getByText("Regular policy (retry-orders) · all", { exact: true })).toBeVisible();
  expect(details.getByText("policy_selection_not_captured", { exact: true })).toBeVisible();
  expect(details.getByText("retry_disabled_without_minimum", { exact: true })).toBeVisible();
  expect(details.getByText(/whether a cycle terminates depend on runtime behavior/)).toBeVisible();
  expect(details.getByText(/queue-level limit for acknowledging a delivery/)).toBeVisible();
  expect(details.getByText(/deliveries held by consumers on an unreachable node are returned to the queue/)).toBeVisible();
  expect(details.getByText("120000 ms", { exact: true })).toBeVisible();
  expect(details.getByText("60000 ms", { exact: true })).toBeVisible();
  expect(within(details.getByRole("list", { name: "Consumer acknowledgement timeout evidence" }))
    .getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([
    "Queue argument · 120000 ms",
    "Regular policy (ack-orders) · 9007199254740993 ms",
  ]);
  expect(details.getByRole("list", { name: "Disconnected consumer timeout evidence" }))
    .toHaveTextContent("Queue argument · 60000 ms");
  await user.click(opsToggle);
  const ops = within(opsToggle.closest("details")!);
  expect(ops.getByText("25 ms", { exact: true })).toBeVisible();
  expect(ops.getByText("9007199254740993 ms", { exact: true })).toBeVisible();
  expect(ops.getByText("0 ms", { exact: true })).toBeVisible();
  expect(ops.getByRole("list", { name: "Disconnected consumer timeout evidence" }))
    .toHaveTextContent("Queue argument · Captured null");
  expect(ops.getByText("captured_null", { exact: true })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Reveal orders · vhost /payments" }));
  expect(onNavigateResource).toHaveBeenCalledExactlyOnceWith("payments-orders");
});

it("shows each stream creation input separately from its applied setting and retention", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "fetchQueueLimits").mockResolvedValue({
    snapshotRevision: topologyFixture.snapshotRevision, limit: 20, offset: 0, total: 4,
    items: [
      archive,
      {
        ...archive, nodeId: "ops-archive", vhost: "/ops", streamRetentionStatus: "missing",
        streamMaxAgeMs: unset, streamMaxLengthBytes: unset,
        streamMaxSegmentSizeBytes: {
          ...archive.streamMaxSegmentSizeBytes!,
          evidence: [
            { source: "effective_policy", value: "4194304", policyName: null, valueOmitted: false },
            { source: "regular_policy", value: "8388608", policyName: "segment-size", valueOmitted: false },
          ],
          uncertainties: ["conflicting_evidence", "stream_creation_configuration_not_captured"],
          observedArgument: { ...unset, status: "known", value: "2097152" },
          argumentsConflict: true,
        },
        streamInitialOffset: {
          ...inapplicable,
          declaredArgument: { ...unset, status: "known", value: "4611686018427387903" },
          observedArgument: { ...unset, status: "known", value: "4611686018427387903" },
          argumentsConflict: false,
        },
      },
      {
        ...archive, nodeId: "opaque", name: "opaque", streamRetentionStatus: "indeterminate",
        streamMaxAgeMs: unknown, streamMaxLengthBytes: unset,
        streamInitialOffset: {
          ...unset, status: "unknown",
          uncertainties: ["captured_null", "observations_not_captured", "stream_creation_configuration_not_captured"],
          declaredArgument: { ...unset, status: "unknown", uncertainties: ["captured_null"] },
          observedArgument: { ...unset, status: "unknown", uncertainties: ["observations_not_captured"] },
          argumentsConflict: false,
        },
      },
      payments,
    ],
  });
  render(<QueueLimitsPanel active snapshot={topologyFixture} computeRunActive={false}
    onPendingChange={vi.fn()} onNavigateResource={vi.fn()}
    resourceVisibility={() => ({ kind: "hidden", reason: "Hidden by graph filters." })}
    requestErrorMessage={(_, fallback) => fallback} />);

  const toggle = await screen.findByText("Limits and evidence for events-archive · vhost /payments");
  const archiveRow = within(toggle.closest("li")!);
  expect(archiveRow.getByText("Stream segment size at creation", { exact: true })).not.toBeVisible();
  await user.click(toggle);
  expect(toggle).toHaveFocus();
  expect(archiveRow.getByText("stream · Stream retention configured")).toBeVisible();
  expect(archiveRow.getByText("7200000 ms", { exact: true })).toBeVisible();
  expect(archiveRow.getByText("9007199254740993 bytes", { exact: true })).toBeVisible();
  const segment = within(archiveRow.getByText("Stream segment size at creation", { exact: true }).parentElement!);
  expect(segment.getByText("Applied at creation").nextElementSibling).toHaveTextContent(/^Unknown/);
  expect(segment.getByText("Declared").nextElementSibling).toHaveTextContent(/^1048576 bytes$/);
  expect(segment.getByText("Observed").nextElementSibling).toHaveTextContent(/^1048576 bytes$/);
  expect(segment.queryByText("Declared and observed arguments conflict.")).toBeNull();
  const evidence = within(segment.getByRole("list", { name: "Stream segment size at creation evidence" }));
  expect(segment.getByText("Current policy evidence").nextElementSibling).toContainElement(evidence.getByText(/Regular policy/));
  expect(evidence.getByText("Regular policy (segment-size) · 9007199254740995 bytes", { exact: true })).toBeVisible();
  expect(segment.getByText(/configuration RabbitMQ used when it created this stream is missing/)).toBeVisible();
  expect(segment.getByText("stream_creation_configuration_not_captured")).toBeVisible();
  const offset = within(archiveRow.getByText("Stream initial offset (log position)").parentElement!);
  expect(offset.getByText("Applied at creation").nextElementSibling).toHaveTextContent(/^Unknown/);
  expect(offset.getByText("Declared").nextElementSibling).toHaveTextContent(/^0$/);
  expect(offset.getByText("Observed").nextElementSibling).toHaveTextContent(/^42$/);
  expect(offset.getByText("Declared and observed arguments conflict.")).toBeVisible();

  for (const [label, status] of [
    ["events-archive · vhost /ops", "unset"],
    ["opaque · vhost /payments", "unknown"],
  ]) {
    const streamToggle = screen.getByText(`Limits and evidence for ${label}`);
    await user.click(streamToggle);
    const row = within(streamToggle.closest("li")!);
    expect(row.getByText(`stream · Stream retention ${status}`)).toBeVisible();
  }
  const opsArchive = within(screen.getByText("Limits and evidence for events-archive · vhost /ops").closest("li")!);
  const oldOffset = within(opsArchive.getByText("Stream initial offset (log position)").parentElement!);
  expect(oldOffset.getByText("Inapplicable", { exact: true })).toBeVisible();
  expect(oldOffset.getAllByText("4611686018427387903", { exact: true })).toHaveLength(2);
  expect(oldOffset.queryByText("Declared and observed arguments conflict.")).toBeNull();
  const conflictingSize = within(opsArchive.getByText("Stream segment size at creation").parentElement!);
  expect(conflictingSize.getByText("Declared and observed arguments conflict.")).toBeVisible();
  expect(conflictingSize.getByText("conflicting_evidence")).toBeVisible();
  expect(conflictingSize.getByText("Effective policy · 4194304 bytes")).toBeVisible();
  expect(conflictingSize.getByText("Regular policy (segment-size) · 8388608 bytes")).toBeVisible();
  const opaqueArchive = within(screen.getByText("Limits and evidence for opaque · vhost /payments").closest("li")!);
  const captureGaps = within(opaqueArchive.getByText("Stream initial offset (log position)").parentElement!);
  expect(captureGaps.getByText("Declared").nextElementSibling).toHaveTextContent(/Capture contains an explicit null/);
  expect(captureGaps.getByText("Observed").nextElementSibling).toHaveTextContent(/Queue observations missing from the capture/);

  const nonStream = screen.getByText("Limits and evidence for orders · vhost /payments");
  await user.click(nonStream);
  expect(within(nonStream.closest("li")!).queryByText("Stream segment size at creation")).toBeNull();
  expect(within(nonStream.closest("li")!).queryByText("Stream initial offset (log position)")).toBeNull();
});

it("discards stream creation evidence when its request belongs to a previous workspace", async () => {
  const fetch = vi.spyOn(api, "fetchQueueLimits");
  let resolvePrevious!: (page: QueueLimitsPage) => void;
  fetch.mockReturnValueOnce(new Promise((resolve) => { resolvePrevious = resolve; }));
  const props = {
    active: true, computeRunActive: false,
    onPendingChange: vi.fn(), onNavigateResource: vi.fn(),
    resourceVisibility: () => ({ kind: "hidden", reason: "Hidden by graph filters." } as const),
    requestErrorMessage: (_: unknown, fallback: string) => fallback,
  };
  const { rerender } = render(<QueueLimitsPanel key="old" {...props} snapshot={topologyFixture} />);
  await screen.findByText("Loading queue limits…");
  await act(async () => { await userEvent.click(screen.getByRole("button", { name: "Search queues" })); });
  expect(fetch).toHaveBeenCalledTimes(1);

  const newSnapshot = { ...topologyFixture, snapshotRevision: `sha256:${"f".repeat(64)}` };
  fetch.mockResolvedValue({
    snapshotRevision: newSnapshot.snapshotRevision, limit: 20, offset: 0, total: 1, items: [payments],
  });
  rerender(<QueueLimitsPanel key="new" {...props} snapshot={newSnapshot} />);
  expect(fetch.mock.calls[0][2]?.aborted).toBe(true);
  await screen.findByText("Limits and evidence for orders · vhost /payments");
  await act(async () => {
    resolvePrevious({
      snapshotRevision: topologyFixture.snapshotRevision, limit: 20, offset: 0, total: 1, items: [archive],
    });
  });
  expect(screen.queryByText("Stream segment size at creation")).toBeNull();
  expect(screen.queryByText("Stream initial offset (log position)")).toBeNull();
  expect(screen.getByText("Limits and evidence for orders · vhost /payments")).toBeVisible();
});
