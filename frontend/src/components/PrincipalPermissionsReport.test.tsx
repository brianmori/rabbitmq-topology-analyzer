import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import * as api from "../api/topology";
import { topologyFixture } from "../test/api-fixtures";
import type { PermissionExplanationResponse } from "../types/permissionOperations";
import type { PublicationResponse } from "../types/publication";
import type {
  PermissionExposureItem, PrincipalExposureEvidence, PrincipalPermissionDetail,
} from "../types/topology";
import { PrincipalPermissionsReport } from "./PrincipalPermissionsReport";

if (!HTMLDialogElement.prototype.showModal) {
  // jsdom has the dialog element but leaves its modal methods unimplemented.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { value(this: HTMLDialogElement) { this.open = true; } },
    close: { value(this: HTMLDialogElement) { this.open = false; } },
  });
}

const snapshotRevision = topologyFixture.snapshotRevision;
const detail: PrincipalPermissionDetail = {
  snapshotRevision, name: "svc/first", usersCaptured: false, managementTags: null,
  exposure: {
    ordinaryGrantCount: 0, topicGrantCount: 1, ordinaryWildcardCount: 0,
    topicWildcardCount: 1, conflictCount: 0,
  },
  permissions: [], topicPermissions: [], permissionTotal: 0, topicPermissionTotal: 1,
  permissionOffset: 0, topicPermissionOffset: 0, limit: 20,
};
const topicField: PermissionExposureItem = {
  vhost: "/billing", exchange: "billing.events", field: "read",
  grant: {
    exchange: "billing.events",
    write: { text: "^.*$", isWildcard: false },
    read: { text: ".*", isWildcard: true },
  },
};

it("keeps publication paging local to the submitted example and discards a late page after edits", async () => {
  const queue = { name: "A", vhost: "/", kind: "queue" } as const;
  const response: PublicationResponse = {
    snapshotRevision,
    publication: {
      origin: { vhost: "/", name: "", kind: "exchange" },
      permission: { operation: "basic.publish", status: "pass", applicability: "applicable", resources: [], checks: [], gaps: [] },
      openBranch: true, reachableCount: 0, establishedCount: 0, conditionalCount: 1,
    },
    page: { kind: "queues", offset: 0, limit: 20, total: 21, items: [
      { type: "publication_queue", queue, status: "undetermined", structural: "conditional", nodeId: null },
    ] },
  };
  let finish!: (value: PublicationResponse) => void;
  const read = vi.spyOn(api, "fetchPublicationReachability").mockResolvedValueOnce(response)
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { user, report } = openReport();
  await user.click(await report.findByRole("button", { name: "svc/first" }));
  await user.click(await report.findByText("Explain AMQP permissions"));
  await user.click(report.getByRole("button", { name: "Check publication reachability" }));
  const publication = within(await report.findByRole("region", { name: "Publication reachability" }));
  expect(await publication.findByText("Undetermined · Conditional route")).toBeVisible();
  expect(publication.getByText(/More destinations may be possible/)).toBeVisible();
  await user.click(publication.getByRole("button", { name: "Next" }));
  const [submitted, next] = read.mock.calls;
  expect(next?.[1].example).toBe(submitted?.[1].example);
  expect(next?.[1].offset).toBeGreaterThan(0);
  await user.selectOptions(report.getByRole("combobox", { name: "AMQP command" }), "queue.bind");
  expect(report.queryByRole("button", { name: "Check publication reachability" })).not.toBeInTheDocument();
  await act(async () => finish({ ...response, page: { ...response.page, offset: 20 } }));
  expect(report.queryByRole("region", { name: "Publication reachability" })).not.toBeInTheDocument();
});

function openReport() {
  const list = vi.spyOn(api, "fetchPrincipalPermissions").mockResolvedValue({
    snapshotRevision, offset: 0, limit: 20, total: 2, items: ["svc/first", "svc/second"],
    usersCaptured: false, permissionCount: 0, topicPermissionCount: 2,
  });
  vi.spyOn(api, "fetchPrincipalPermissionDetail").mockImplementation(async (_, { name }) => ({ ...detail, name }));
  render(<PrincipalPermissionsReport snapshot={topologyFixture} isWorkspaceCurrent={() => true}
    onClose={vi.fn()} onRefreshCapture={vi.fn()} />);
  return { user: userEvent.setup(), list, report: within(screen.getByRole("dialog")) };
}

it("combines name search and exposure filters and opens exact wildcard grant evidence", async () => {
  const read = vi.spyOn(api, "fetchPrincipalExposure").mockResolvedValue({
    snapshotRevision, name: "svc/first", kind: "topic_wildcards",
    page: { offset: 0, limit: 20, total: 1, items: [topicField] },
  });
  const { user, report, list } = openReport();
  const search = report.getByRole("searchbox", { name: "Search principals" });
  await user.type(search, "SVC/{Enter}");
  await user.click(report.getByRole("checkbox", { name: "Confirmed literal wildcards" }));
  await user.click(report.getByRole("checkbox", { name: "Conflicting declarations" }));
  expect(list).toHaveBeenLastCalledWith(topologyFixture, {
    search: "SVC/", offset: 0, wildcardsOnly: true, conflictsOnly: true,
  }, expect.any(AbortSignal));
  await user.click(await report.findByRole("button", { name: "svc/first" }));
  const count = await report.findByRole("button", { name: "Confirmed topic wildcard fields (1)" });
  await user.click(count);
  expect(count).toHaveFocus();
  expect(count).toHaveAttribute("aria-expanded", "true");
  expect(read).toHaveBeenCalledWith(topologyFixture, {
    name: "svc/first", kind: "topic_wildcards", offset: 0,
  }, expect.any(AbortSignal));
  const evidence = within(report.getByRole("region", { name: "Confirmed topic wildcard fields" }));
  expect(await evidence.findByText("billing.events")).toBeVisible();
  expect(evidence.getByText(/Read contains the literal/)).toBeVisible();
  await user.click(evidence.getByText("View grant patterns"));
  expect(evidence.getByText("^.*$", { exact: true })).toBeVisible();
  expect(evidence.getAllByText("Literal wildcard", { exact: true })).toHaveLength(1);
});

it("discards pending exposure evidence when a different principal is selected", async () => {
  let completeRead!: (value: PrincipalExposureEvidence) => void;
  const read = vi.spyOn(api, "fetchPrincipalExposure").mockReturnValue(new Promise((resolve) => {
    completeRead = resolve;
  }));
  const { user, report } = openReport();
  await user.click(await report.findByRole("button", { name: "svc/first" }));
  await user.click(await report.findByRole("button", { name: "Confirmed topic wildcard fields (1)" }));
  expect(read).toHaveBeenCalledOnce();
  await user.click(report.getByRole("button", { name: "svc/second" }));
  await act(async () => {
    completeRead({
      snapshotRevision, name: "svc/first", kind: "topic_wildcards",
      page: { offset: 0, limit: 20, total: 1, items: [topicField] },
    });
  });
  expect(await report.findByRole("heading", { name: "svc/second" })).toBeVisible();
  expect(report.queryByText("billing.events")).not.toBeInTheDocument();
  expect(report.getByRole("button", { name: "Confirmed topic wildcard fields (1)" }))
    .toHaveAttribute("aria-expanded", "false");
});

it("submits only command-specific fields and discards obsolete permission evidence", async () => {
  let finish!: (result: PermissionExplanationResponse) => void;
  const pending = new Promise<PermissionExplanationResponse>((resolve) => { finish = resolve; });
  const read = vi.spyOn(api, "fetchPermissionExplanation").mockReturnValueOnce(pending).mockResolvedValueOnce({
    snapshotRevision,
    explanation: { operation: "basic.consume", status: "pass", applicability: "applicable", resources: [], checks: [], gaps: [] },
  });
  const { user, report } = openReport();
  await user.click(await report.findByRole("button", { name: "svc/first" }));
  await user.click(await report.findByText("Explain AMQP permissions"));
  expect(report.getByText(/sole authorization backend/)).toBeVisible();
  await user.type(report.getByRole("textbox", { name: /Exchange name for permission example/ }), "events");
  await user.selectOptions(report.getByRole("combobox", { name: "Effective key context" }), "concrete");
  expect(report.queryByRole("textbox", { name: "Queue name for permission example" })).not.toBeInTheDocument();
  const run = report.getByRole("button", { name: "Explain permissions" });
  await user.click(run);
  expect(read).toHaveBeenCalledWith(topologyFixture, {
    principal: "svc/first", vhost: "/", operation: "basic.publish", exchange: "events", routingKey: "",
  }, expect.any(AbortSignal));

  await user.selectOptions(report.getByRole("combobox", { name: "AMQP command" }), "basic.consume");
  expect(report.queryByRole("textbox", { name: /Exchange name for permission example/ })).not.toBeInTheDocument();
  expect(report.queryByRole("combobox", { name: "Effective key context" })).not.toBeInTheDocument();
  await user.type(report.getByRole("textbox", { name: "Queue name for permission example" }), "inbox + ");
  await user.click(run);
  await act(async () => finish({ snapshotRevision,
    explanation: { operation: "basic.publish", status: "fail", applicability: "applicable", resources: [], checks: [], gaps: [] },
  }));
  expect(read).toHaveBeenLastCalledWith(topologyFixture, {
    principal: "svc/first", vhost: "/", operation: "basic.consume", queue: "inbox + ",
  }, expect.any(AbortSignal));
  const explanation = within(report.getByRole("region", { name: "Permission explanation" }));
  expect(await explanation.findByText("Pass", { exact: true })).toBeVisible();
  expect(explanation.queryByText("Fail", { exact: true })).not.toBeInTheDocument();
  await user.click(report.getByRole("button", { name: "svc/second" }));
  expect(await report.findByRole("heading", { name: "svc/second" })).toBeVisible();
  expect(report.queryByText("Pass", { exact: true })).not.toBeInTheDocument();
});
