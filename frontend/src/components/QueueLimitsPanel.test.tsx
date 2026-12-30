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
  await user.click(opsToggle);
  const ops = within(opsToggle.closest("details")!);
  expect(ops.getByText("25 ms", { exact: true })).toBeVisible();
  expect(ops.getByText("9007199254740993 ms", { exact: true })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Reveal orders · vhost /payments" }));
  expect(onNavigateResource).toHaveBeenCalledExactlyOnceWith("payments-orders");
});

it("shows captured segment inputs separately from the applied size and retention classification", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "fetchQueueLimits").mockResolvedValue({
    snapshotRevision: topologyFixture.snapshotRevision, limit: 20, offset: 0, total: 4,
    items: [
      archive,
      {
        ...archive, nodeId: "ops-archive", vhost: "/ops", streamRetentionStatus: "missing",
        streamMaxAgeMs: unset, streamMaxLengthBytes: unset,
      },
      {
        ...archive, nodeId: "opaque", name: "opaque", streamRetentionStatus: "indeterminate",
        streamMaxAgeMs: unknown, streamMaxLengthBytes: unset,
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
  expect(segment.getByText("Applied size unknown", { exact: true })).toBeVisible();
  const evidence = within(segment.getByRole("list", { name: "Stream segment size at creation evidence" }));
  expect(evidence.getByText("Queue argument · 1048576 bytes", { exact: true })).toBeVisible();
  expect(evidence.getByText("Regular policy (segment-size) · 9007199254740995 bytes", { exact: true })).toBeVisible();
  expect(segment.getByText(/configuration RabbitMQ used when it created this stream is missing/)).toBeVisible();
  expect(segment.getByText("stream_creation_configuration_not_captured")).toBeVisible();

  for (const [label, status] of [
    ["events-archive · vhost /ops", "unset"],
    ["opaque · vhost /payments", "unknown"],
  ]) {
    const streamToggle = screen.getByText(`Limits and evidence for ${label}`);
    await user.click(streamToggle);
    const row = within(streamToggle.closest("li")!);
    expect(row.getByText(`stream · Stream retention ${status}`)).toBeVisible();
    expect(row.getByText("Applied size unknown")).toBeVisible();
  }
  const nonStream = screen.getByText("Limits and evidence for orders · vhost /payments");
  await user.click(nonStream);
  expect(within(nonStream.closest("li")!).queryByText("Stream segment size at creation")).toBeNull();
});

it("discards segment evidence when its request belongs to a previous workspace", async () => {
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
  expect(screen.getByText("Limits and evidence for orders · vhost /payments")).toBeVisible();
});
