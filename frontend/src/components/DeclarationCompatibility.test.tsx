import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import * as api from "../api/topology";
import { topologyFixture } from "../test/api-fixtures";
import type { DeclarationCompatibilityPage, TopicBindingCompatibilityPage } from "../types/topology";
import { DeclarationCompatibility } from "./DeclarationCompatibility";

const queuePage: DeclarationCompatibilityPage = {
  snapshotRevision: topologyFixture.snapshotRevision,
  rule: "rabbitmq_4_3_queue_declaration", offset: 0, limit: 20, total: 0, items: [],
};
const topicPage: TopicBindingCompatibilityPage = {
  snapshotRevision: topologyFixture.snapshotRevision,
  rule: "topic_binding_wildcard_limit", targetVersion: "4.4.2", targetVerified: true,
  limit: 2, capturedBrokerVersions: ["4.2.9"], bindingsCaptured: true,
  offset: 0, pageSize: 20, filter: "all", total: 21,
  items: Array.from({ length: 20 }, (_, index) => ({
    edgeId: `e1.${index}`, hashWildcardCount: 3, limit: 2, status: "exceeds_limit",
  })),
};

function openReport() {
  const onNavigateEdge = vi.fn();
  render(<DeclarationCompatibility active snapshot={topologyFixture}
    nodesById={new Map(topologyFixture.nodes.map((node) => [node.id, node]))}
    edgesById={new Map(topologyFixture.edges.map((edge) => [edge.id, edge]))}
    computeRunActive={false} onPendingChange={vi.fn()}
    resourceVisibility={() => ({ kind: "visible" })}
    edgeVisibility={() => ({ kind: "hidden", reason: "Hidden by graph filters." })}
    onNavigateResource={vi.fn()} onNavigateEdge={onNavigateEdge}
    requestErrorMessage={(_, fallback) => fallback} />);
  return { user: userEvent.setup(), onNavigateEdge };
}

it("keeps pagination focused and resets to the first page for a topic filter", async () => {
  const lastPage: TopicBindingCompatibilityPage = {
    ...topicPage, offset: 20,
    items: [{ edgeId: "e1.20", hashWildcardCount: null, limit: 2, status: "routing_key_not_captured" }],
  };
  const fetch = vi.spyOn(api, "fetchDeclarationCompatibility")
    .mockResolvedValueOnce(queuePage)
    .mockResolvedValueOnce(topicPage)
    .mockResolvedValueOnce(lastPage)
    .mockResolvedValueOnce({ ...lastPage, offset: 0, filter: "indeterminate", total: 1 });
  const { user, onNavigateEdge } = openReport();
  await screen.findByText("No non-durable classic queues in this capture.");
  await user.selectOptions(screen.getByRole("combobox", { name: "Compatibility rule" }), topicPage.rule);
  await screen.findByText("Bindings 1–20 of 21");
  expect(screen.getByRole("textbox", { name: "Target RabbitMQ version" })).toHaveValue("4.4.2");
  const next = screen.getByRole("button", { name: "Next page" });
  next.focus();
  await user.keyboard("{Enter}");
  expect(await screen.findByText("Bindings 21–21 of 21")).toBeVisible();
  expect(next).toHaveFocus();
  expect(next).toHaveAttribute("aria-disabled", "true");
  await user.click(screen.getByRole("button", { name: "Reveal Binding e1.20" }));
  expect(onNavigateEdge).toHaveBeenCalledExactlyOnceWith("e1.20");
  const filter = screen.getByRole("combobox", { name: "Show bindings" });
  filter.focus();
  await user.selectOptions(filter, "indeterminate");
  expect(await screen.findByText("Bindings 1–1 of 1")).toBeVisible();
  expect(filter).toHaveFocus();
  expect(screen.getByText("Routing key not captured")).toBeVisible();
  expect(fetch).toHaveBeenLastCalledWith(topologyFixture, {
    rule: topicPage.rule, targetVersion: "4.4.2", filter: "indeterminate",
  }, 0, expect.any(AbortSignal));
});

it("applies a new target and discards a late response for the old target", async () => {
  let finishOld!: (page: DeclarationCompatibilityPage) => void;
  const fetch = vi.spyOn(api, "fetchDeclarationCompatibility")
    .mockResolvedValueOnce(queuePage)
    .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
    .mockResolvedValueOnce({
      ...topicPage, targetVersion: "4.3.4", targetVerified: true, limit: null, total: 1,
      items: [{ edgeId: "e1.0", hashWildcardCount: 3, limit: null, status: "within_limit" }],
    });
  const { user } = openReport();
  await screen.findByText("No non-durable classic queues in this capture.");
  await user.selectOptions(screen.getByRole("combobox", { name: "Compatibility rule" }), topicPage.rule);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const target = screen.getByRole("textbox", { name: "Target RabbitMQ version" });
  await user.clear(target);
  await user.type(target, "4.3.4{Enter}");
  expect(await screen.findByText("Target 4.3.4 · Verified · No wildcard cap")).toBeVisible();
  expect(target).toHaveFocus();
  expect(fetch.mock.calls[1]?.[3].aborted).toBe(true);
  await act(async () => finishOld(topicPage));
  expect(screen.getByText("Within limit")).toBeVisible();
  expect(screen.queryByText("Target 4.4.2 · Verified · Wildcard limit: 2")).not.toBeInTheDocument();
});
