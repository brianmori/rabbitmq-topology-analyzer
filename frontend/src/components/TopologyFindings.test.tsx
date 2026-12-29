import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import * as api from "../api/topology";
import { topologyFixture } from "../test/api-fixtures";
import type { ShovelSafetyFinding, TopologyFindingsPage } from "../types/topology";
import { TopologyFindings } from "./TopologyFindings";

afterEach(() => vi.restoreAllMocks());

it.each([
  {
    acknowledgement: { mode: "on-publish", source: "explicit", timing: "after_destination_publish" },
    sourceTransport: { kind: "network_amqp" }, destinationTransport: { kind: "network_amqps" },
    labels: ["on-publish", "Explicit", "After publishing to the destination", "Network AMQP (plaintext)", "Network AMQPS (TLS)"],
  },
  {
    acknowledgement: { mode: "on-confirm", source: "broker_default", timing: "after_destination_confirm" },
    sourceTransport: { kind: "local" }, destinationTransport: { kind: "mixed" },
    labels: ["on-confirm", "Broker default", "After destination confirmation", "Local", "Mixed"],
  },
  {
    acknowledgement: { mode: "unknown", source: "invalid_value", timing: "unknown" },
    sourceTransport: { kind: "mixed" }, destinationTransport: { kind: "unknown" },
    labels: ["Unknown", "Invalid value", "Unknown", "Mixed", "Unknown"],
  },
  {
    acknowledgement: { mode: "unknown", source: "unknown", timing: "unknown" },
    sourceTransport: { kind: "unknown" }, destinationTransport: { kind: "local" },
    labels: ["Unknown", "Unknown", "Unknown", "Unknown", "Local"],
  },
  {
    acknowledgement: { mode: "no-ack", source: "explicit", timing: "automatic" },
    sourceTransport: { kind: "local" }, destinationTransport: { kind: "local" },
    labels: ["no-ack", "Explicit", "Automatic", "Local", "Local"],
  },
] as const)("shows shovel configuration for $acknowledgement.mode with $acknowledgement.source evidence", async ({
  acknowledgement, sourceTransport, destinationTransport, labels,
}) => {
  const user = userEvent.setup();
  const navigate = vi.fn();
  const shovelId = "n1.cross-vhost-shovel";
  const finding: ShovelSafetyFinding = {
    kind: "shovel_safety", nodeId: shovelId, acknowledgement, sourceTransport, destinationTransport,
  };
  const page = { snapshotRevision: topologyFixture.snapshotRevision, offset: 0, limit: 20, total: 1 };
  const allFindings: TopologyFindingsPage = { ...page, items: [{ kind: "cross_vhost_shovel", nodeId: shovelId }] };
  let finishLoadingAll!: (findings: TopologyFindingsPage) => void;
  const fetchFindings = vi.spyOn(api, "fetchTopologyFindings")
    .mockResolvedValueOnce(allFindings)
    .mockResolvedValueOnce({ ...page, items: [finding] })
    .mockImplementationOnce(() => new Promise((resolve) => { finishLoadingAll = resolve; }));
  render(<TopologyFindings active snapshot={topologyFixture} vhosts={["/orders", "/audit"]}
    nodesById={new Map(topologyFixture.nodes.map((node) => [node.id, node]))} edgesById={new Map()}
    computeRunActive={false} onPendingChange={vi.fn()} onNavigateResource={navigate}
    onNavigateEdge={vi.fn()} resourceVisibility={() => ({ kind: "hidden", reason: "Hidden by graph filters." })}
    edgeVisibility={() => ({ kind: "visible" })} requestErrorMessage={(_, fallback) => fallback} />);

  const list = await screen.findByRole("list", { name: "Topology findings" });
  expect(within(list).getByText("Cross-vhost shovel (informational)", { exact: true })).toBeVisible();
  expect(fetchFindings.mock.calls[0][1]).toEqual({ kind: null, vhost: null, offset: 0 });
  expect(screen.queryByText("Source acknowledgement", { exact: true })).not.toBeInTheDocument();

  const category = screen.getByRole("combobox", { name: "Finding category" });
  await user.selectOptions(category, "shovel_safety");
  await screen.findByText("Source acknowledgement", { exact: true });
  expect(category).toHaveFocus();
  expect(fetchFindings.mock.calls[1][1]).toEqual({ kind: "shovel_safety", vhost: null, offset: 0 });
  const row = within(screen.getByRole("listitem"));
  const fields = ["Source acknowledgement", "Acknowledgement evidence", "Acknowledgement timing", "Source transport", "Destination transport"];
  fields.forEach((field, index) => {
    expect(row.getByText(field, { exact: true }).nextElementSibling).toHaveTextContent(labels[index]);
  });
  expect(screen.getByText(/Peer verification and successful negotiation require separate evidence/)).toBeVisible();
  expect(screen.getByText(/On-confirm cannot prove exactly-once delivery/)).toBeVisible();
  row.getByRole("button", { name: "Reveal shovel orders-to-audit in vhost /orders" }).focus();
  await user.keyboard("{Enter}");
  expect(navigate).toHaveBeenCalledExactlyOnceWith(shovelId);

  await user.selectOptions(category, "");
  expect(screen.getByText("Updating topology findings… Showing the previous results.")).toBeVisible();
  expect(row.getByText("Source acknowledgement", { exact: true })).toBeVisible();
  expect(screen.getByText(/On-confirm cannot prove exactly-once delivery/)).toBeVisible();
  await act(async () => finishLoadingAll(allFindings));
  expect(screen.queryByText(/On-confirm cannot prove exactly-once delivery/)).not.toBeInTheDocument();
});
