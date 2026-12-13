import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { selectResultsTab } from "../test/results";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import * as topologyApi from "../api/topology";
import type { GraphSelection } from "./DetailsPanel";
import type { VisibleTopology } from "../graph/presentation";
import {
  accessFixture,
  cycleDetailFixture,
  cyclePageFixture,
  runningCycleRunFixture,
  runningSccRunFixture,
  succeededCycleRunFixture,
  succeededSccRunFixture,
  topologyFixture,
} from "../test/api-fixtures";
import { ACTIVE_SCC_RUN_STORAGE_KEY } from "../operations/scc";
import { ACTIVE_CYCLE_RUN_STORAGE_KEY } from "../operations/cycles";
import { readStoredRoutingRecovery, writeRoutingRecovery } from "../operations/routing";
import type {
  CycleDetail,
  CyclePage,
  CycleRunResponse,
  DeadLetterCoverageRunResponse,
  RoutingCoverageRunResponse,
  RoutingRunResponse,
  SccRunResponse,
  TopologyDirectReferencesResponse,
  TopologyFindingsPage,
  TopologyResponse,
  TopologyTraceResponse,
} from "../types/topology";
import { TopologyExplorer } from "./TopologyExplorer";

vi.mock("../graph/TopologyCanvas", () => ({
  TopologyCanvas: ({
    topology,
    searchMatchIds,
    onSelectionChange,
    cycleStepByNode,
    cycleStepByEdge,
  }: {
    topology: VisibleTopology;
    searchMatchIds: ReadonlySet<string>;
    cycleStepByNode?: ReadonlyMap<string, number>;
    cycleStepByEdge?: ReadonlyMap<string, number>;
    onSelectionChange: (selection: GraphSelection) => void;
  }) => (
    <div aria-label="Test topology canvas">
      <span>Node IDs: {topology.nodes.map((node) => node.id).join(",")}</span>
      <span>Edge IDs: {topology.edges.map((edge) => edge.id).join(",")}</span>
      <span>Search IDs: {[...searchMatchIds].join(",")}</span>
      {topology.nodes.some((node) => node.id === "n1.orders-queue") && (
        <button
          type="button"
          onClick={() => onSelectionChange({ kind: "node", id: "n1.orders-queue" })}
        >
          Inspect test queue
        </button>
      )}
      {topology.nodes.some((node) => node.id === "n1.orders-exchange") && (
        <button
          type="button"
          onClick={() => onSelectionChange({ kind: "node", id: "n1.orders-exchange" })}
        >
          Inspect test exchange
        </button>
      )}
      <button type="button" onClick={() => onSelectionChange(null)}>
        Clear test selection
      </button>
      <span>
        Cycle node steps:{" "}
        {[...(cycleStepByNode ?? new Map())].map(([id, step]) => `${id}:P${step + 1}`).join(",")}
      </span>
      <span>
        Cycle edge steps:{" "}
        {[...(cycleStepByEdge ?? new Map())].map(([id, step]) => `${id}:P${step + 1}`).join(",")}
      </span>
    </div>
  ),
}));

function resultRegion(name: "Cyclic components" | "Structural cycles") {
  return within(screen.getByRole("region", { name }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("TopologyExplorer", () => {
  function mockRunningOperations() {
    const sccStart = vi.spyOn(topologyApi, "startSccRun").mockResolvedValue(runningSccRunFixture);
    const cycleStart = vi
      .spyOn(topologyApi, "startCycleRun")
      .mockResolvedValue(runningCycleRunFixture);
    const sccPoll = vi.spyOn(topologyApi, "fetchSccRun").mockResolvedValue(succeededSccRunFixture);
    const cyclePoll = vi
      .spyOn(topologyApi, "fetchCycleRun")
      .mockResolvedValue(succeededCycleRunFixture);
    vi.spyOn(topologyApi, "fetchCyclePage").mockResolvedValue(cyclePageFixture);
    vi.spyOn(topologyApi, "cancelSccRun").mockResolvedValue({
      ...runningSccRunFixture,
      status: "cancelled",
    });
    vi.spyOn(topologyApi, "cancelCycleRun").mockResolvedValue({
      ...runningCycleRunFixture,
      status: "cancelled",
    });
    return { sccStart, cycleStart, sccPoll, cyclePoll };
  }

  async function advance(milliseconds: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(milliseconds);
    });
  }

  it("recovers exchange coverage with a concrete empty key and pages the retained result", async () => {
    vi.useFakeTimers();
    const { source, analysisId, snapshotRevision } = topologyFixture;
    const run: RoutingCoverageRunResponse = {
      ...succeededSccRunFixture,
      operation: "exchange_routing_coverage",
      result: { routingKey: "", exchangeCount: 21 },
    };
    writeRoutingRecovery({ source, analysisId, snapshotRevision, routingKey: "",
      runId: run.runId, idempotencyKey: "test-coverage" });
    const start = vi.spyOn(topologyApi, "startRoutingRun");
    const poll = vi.spyOn(topologyApi, "requestRoutingRun").mockResolvedValue(run);
    const readPage = vi.spyOn(topologyApi, "fetchRoutingCoveragePage").mockImplementation(
      async (runId, revision, filters) => ({
        runId, snapshotRevision: revision, routingKey: "", limit: 20,
        offset: filters.offset, total: filters.search ? 0 : 21, items: [],
      }),
    );
    const view = render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);
    try {
      const panel = within(screen.getByRole("tabpanel", { name: "Exchange routing coverage" }));
      expect(panel.getByLabelText("Routing key context")).toHaveValue("concrete");
      expect(panel.getByLabelText("Routing key", { exact: true })).toHaveValue("");
      await advance(600);
      expect(poll).toHaveBeenCalledWith(run.runId, snapshotRevision, "GET", expect.any(AbortSignal));
      expect(start).not.toHaveBeenCalled();
      expect(readStoredRoutingRecovery()).toBeNull();
      await advance(180);
      const next = panel.getByRole("button", { name: "Next page" });
      next.focus();
      fireEvent.click(next);
      await advance(180);
      expect(readPage).toHaveBeenLastCalledWith(run.runId, snapshotRevision,
        { search: "", offset: 20, status: null, vhost: null }, expect.any(AbortSignal));
      expect(next).toHaveFocus();
      expect(next).toHaveAttribute("aria-disabled", "true");

      fireEvent.change(panel.getByRole("searchbox", { name: "Search exchanges" }), { target: { value: "ORDERS" } });
      fireEvent.change(panel.getByLabelText("Result status"), { target: { value: "undetermined" } });
      await advance(180);
      expect(readPage).toHaveBeenLastCalledWith(run.runId, snapshotRevision,
        { search: "ORDERS", offset: 0, status: "undetermined", vhost: null }, expect.any(AbortSignal));
      expect(panel.getByText("No exchanges match these filters.")).toBeVisible();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("recovers dead-letter coverage and keeps keyboard focus while paging retained queue evidence", async () => {
    vi.useFakeTimers();
    const { source, analysisId, snapshotRevision } = topologyFixture;
    const run: DeadLetterCoverageRunResponse = {
      ...succeededSccRunFixture,
      operation: "dead_letter_coverage",
      result: { queueCount: 2 },
    };
    writeRoutingRecovery({ source, analysisId, snapshotRevision, deadLetterCoverage: true,
      runId: run.runId, idempotencyKey: "test-dead-letter" });
    const start = vi.spyOn(topologyApi, "startRoutingRun");
    const poll = vi.spyOn(topologyApi, "requestRoutingRun").mockResolvedValue(run);
    const readPage = vi.spyOn(topologyApi, "fetchDeadLetterCoveragePage").mockImplementation(
      async (runId, revision, offset) => ({
        runId, snapshotRevision: revision, offset, limit: 1, total: 2,
        items: [{ queue: { nodeId: `queue-${offset}`, kind: "queue", name: `queue ${offset}`, vhost: "/" },
          status: "no_dlx", deadLetterExchange: null, routingKey: null, destinations: [], issues: [] }],
      }),
    );
    const view = render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);
    try {
      const panel = within(screen.getByRole("tabpanel", { name: "Dead-letter coverage" }));
      await advance(600);
      expect(poll).toHaveBeenCalledWith(run.runId, snapshotRevision, "GET", expect.any(AbortSignal));
      expect(start).not.toHaveBeenCalled();
      expect(panel.getByText("Queues 1–1 of 2")).toBeVisible();
      const next = panel.getByRole("button", { name: "Next page" });
      next.focus();
      fireEvent.click(next);
      await advance(0);
      expect(readPage).toHaveBeenLastCalledWith(run.runId, snapshotRevision, 1, expect.any(AbortSignal));
      expect(panel.getByText("Queues 2–2 of 2")).toBeVisible();
      expect(next).toHaveFocus();
      expect(next).toHaveAttribute("aria-disabled", "true");
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("starts dead-letter coverage on open and offers a new run if its results expire", async () => {
    vi.useFakeTimers();
    const run: DeadLetterCoverageRunResponse = {
      ...succeededSccRunFixture, operation: "dead_letter_coverage", result: { queueCount: 0 },
    };
    const replacement = { ...run, runId: "replacement-run" };
    const start = vi.spyOn(topologyApi, "startRoutingRun")
      .mockResolvedValueOnce(run).mockResolvedValueOnce(replacement);
    vi.spyOn(topologyApi, "fetchDeadLetterCoveragePage")
      .mockRejectedValueOnce(new topologyApi.ApiError(404, "not_found", "Run not found.", null))
      .mockResolvedValueOnce({
        runId: replacement.runId, snapshotRevision: replacement.snapshotRevision, offset: 0, limit: 20, total: 0, items: [],
      });
    const view = render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);
    const tab = screen.getByRole("tab", { name: "Dead-letter coverage" });
    const inspection = screen.getByRole("tab", { name: "Inspection" });
    try {
      fireEvent.click(tab);
      fireEvent.click(inspection);
      await advance(500);
      expect(start).not.toHaveBeenCalled();

      fireEvent.click(tab);
      await advance(500);
      await advance(0);
      expect(start).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("alert")).toHaveTextContent("The analysis or retained result is no longer available.");

      fireEvent.click(inspection);
      fireEvent.click(tab);
      await advance(500);
      expect(start).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Run dead-letter coverage again" }));
      await advance(0);
      expect(start).toHaveBeenCalledTimes(2);
      expect(screen.getByText("No captured queues.")).toBeVisible();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("distinguishes a queue routing-key conflict from an exchange alternate-route conflict", async () => {
    const run: DeadLetterCoverageRunResponse = {
      ...succeededSccRunFixture, operation: "dead_letter_coverage", result: { queueCount: 1 },
    };
    const queue = { nodeId: "n1.source", kind: "queue", name: "source", vhost: "/" } as const;
    const exchange = { nodeId: "n1.dead", kind: "exchange", name: "dead", vhost: "/" } as const;
    vi.spyOn(topologyApi, "startRoutingRun").mockResolvedValue(run);
    vi.spyOn(topologyApi, "fetchDeadLetterCoveragePage").mockResolvedValue({
      runId: run.runId, snapshotRevision: run.snapshotRevision, offset: 0, limit: 20, total: 1,
      items: [{
        queue, status: "undetermined", deadLetterExchange: exchange, routingKey: null, destinations: [],
        issues: [
          { resource: queue, reason: "conflicting_routes" },
          { resource: exchange, reason: "conflicting_routes" },
          { resource: exchange, reason: "bindings_not_captured" },
        ],
      }],
    });
    render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);
    selectResultsTab("Dead-letter coverage");
    const panel = within(screen.getByRole("tabpanel", { name: "Dead-letter coverage" }));
    await userEvent.click(await panel.findByText("Evidence for source · vhost /"));
    expect(panel.getByText("Conflicting routing-key evidence")).toBeVisible();
    expect(panel.getByText(/Captured policy evidence disagrees on the dead-letter routing key/)).toBeVisible();
    expect(panel.getByText(/The capture contains conflicting alternate routes/)).toBeVisible();
    expect(panel.getByText(/The bindings section was not captured/)).toBeVisible();
    expect(panel.queryByText(/no override/i)).not.toBeInTheDocument();
  });

  it.each(["failed", "cancelled"] as const)(
    "hides the previous verdict for a %s follow-up routing check",
    async (status) => {
      vi.useFakeTimers();
      const origin = { nodeId: "n1.orders-exchange", name: "orders.events", vhost: "/orders", kind: "exchange" } as const;
      const queue = { nodeId: "n1.orders-queue", name: "Orders.Process", vhost: "/orders", kind: "queue" } as const;
      const running: RoutingRunResponse = {
        ...runningSccRunFixture, operation: "routing_expectation", result: null,
      };
      const nextRun = { ...running, runId: runningCycleRunFixture.runId };
      vi.spyOn(topologyApi, "startRoutingRun")
        .mockResolvedValueOnce({
          ...running,
          status: "succeeded",
          result: {
            origin, routingKey: null, expectation: "reaches_all", queues: [queue], verdict: "satisfied",
            originStatus: "evaluated", establishedDestinations: [queue], conditionalDestinations: [],
            openBranch: false, issues: [],
          },
        })
        .mockResolvedValueOnce(nextRun);
      vi.spyOn(topologyApi, "requestRoutingRun").mockResolvedValueOnce({ ...nextRun, status });
      const view = render(
        <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
      );
      try {
        selectResultsTab("Routing expectation");
        fireEvent.change(screen.getByLabelText("Origin virtual host"), { target: { value: "orders" } });
        fireEvent.click(screen.getByRole("option", { name: "/orders" }));
        fireEvent.change(screen.getByLabelText("Origin exchange"), { target: { value: "events" } });
        fireEvent.click(screen.getByRole("option", { name: origin.name }));
        fireEvent.click(screen.getByRole("checkbox", { name: /Orders.Process · vhost/ }));
        const start = screen.getByRole("button", { name: "Run routing check" });
        fireEvent.click(start);
        await advance(0);
        expect(screen.getByRole("region", { name: "Verdict: satisfied" })).toBeVisible();

        fireEvent.change(screen.getByLabelText("Expectation"), { target: { value: "exactly" } });
        fireEvent.click(start);
        expect(screen.queryByRole("region", { name: /^Verdict:/ })).not.toBeInTheDocument();
        await advance(0);
        if (status === "cancelled") {
          fireEvent.click(screen.getByRole("button", { name: "Cancel routing check" }));
        }
        await advance(600);
        expect(screen.getByRole("status", { name: "Routing operation status" }))
          .toHaveTextContent(status === "failed" ? "The routing check failed." : "Routing check cancelled.");
        expect(screen.queryByRole("region", { name: /^Verdict:/ })).not.toBeInTheDocument();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(["SCC", "cycle"] as const)(
    "retains the original %s run through a 503 and network polling failure",
    async (operation) => {
      vi.useFakeTimers();
      const mocks = mockRunningOperations();
      const failure = new topologyApi.ApiError(
        503,
        "authentication_capacity_unavailable",
        "Busy.",
        "2",
      );
      mocks.sccPoll
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(new TypeError("Network failure"));
      mocks.cyclePoll
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(new TypeError("Network failure"));
      const storageKey =
        operation === "SCC" ? ACTIVE_SCC_RUN_STORAGE_KEY : ACTIVE_CYCLE_RUN_STORAGE_KEY;
      const poll = operation === "SCC" ? mocks.sccPoll : mocks.cyclePoll;
      const start = operation === "SCC" ? mocks.sccStart : mocks.cycleStart;
      const view = render(
        <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
      );
      try {
        selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
        fireEvent.click(
          screen.getByRole("button", {
            name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
          }),
        );
        await advance(0);
        const recovery = sessionStorage.getItem(storageKey);
        expect(recovery).not.toBeNull();
        await advance(600);
        expect(poll).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem(storageKey)).toBe(recovery);
        expect(screen.getByRole("button", { name: /^(Cancel analysis|Cancel cycle search)$/ })).toBeEnabled();
        expect(screen.getByRole("button", { name: /running…/ })).toHaveAttribute("aria-disabled", "true");
        await advance(1999);
        expect(poll).toHaveBeenCalledTimes(1);
        await advance(1);
        expect(poll).toHaveBeenCalledTimes(2);
        expect(sessionStorage.getItem(storageKey)).toBe(recovery);
        await advance(2000);
        expect(poll).toHaveBeenCalledTimes(3);
        expect(start).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem(storageKey)).toBeNull();
        expect(screen.queryByRole("button", { name: /^(Cancel analysis|Cancel cycle search)$/ })).not.toBeInTheDocument();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(["SCC", "cycle"] as const)(
    "bounds uncertain %s admission retries and manually recovers with the original key",
    async (operation) => {
      vi.useFakeTimers();
      const mocks = mockRunningOperations();
      mocks.sccStart
        .mockRejectedValueOnce(new TypeError("Lost admission response"))
        .mockRejectedValueOnce(new TypeError("Offline"))
        .mockRejectedValueOnce(new TypeError("Offline"));
      mocks.cycleStart
        .mockRejectedValueOnce(new TypeError("Lost admission response"))
        .mockRejectedValueOnce(new TypeError("Offline"))
        .mockRejectedValueOnce(new TypeError("Offline"));
      const start = operation === "SCC" ? mocks.sccStart : mocks.cycleStart;
      const storageKey =
        operation === "SCC" ? ACTIVE_SCC_RUN_STORAGE_KEY : ACTIVE_CYCLE_RUN_STORAGE_KEY;
      const view = render(
        <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
      );
      try {
        selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
        fireEvent.click(
          screen.getByRole("button", {
            name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
          }),
        );
        await advance(0);
        const recovery = sessionStorage.getItem(storageKey);
        expect(JSON.parse(recovery!).runId).toBeNull();
        await advance(1000);
        await advance(2000);
        expect(start).toHaveBeenCalledTimes(3);
        expect(sessionStorage.getItem(storageKey)).toBe(recovery);
        expect(screen.getByRole("button", { name: /^(Retry analysis recovery|Retry cycle search recovery)$/ })).toBeEnabled();
        await advance(30_000);
        expect(start).toHaveBeenCalledTimes(3);
        fireEvent.click(screen.getByRole("button", { name: /^(Retry analysis recovery|Retry cycle search recovery)$/ }));
        await advance(0);
        expect(start).toHaveBeenCalledTimes(4);
        expect(
          start.mock.calls.every(
            (args) => JSON.stringify(args) === JSON.stringify(start.mock.calls[0]),
          ),
        ).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: /^(Cancel analysis|Cancel cycle search)$/ }));
        await advance(0);
        expect(sessionStorage.getItem(storageKey)).toBeNull();
        await advance(30_000);
        expect(start).toHaveBeenCalledTimes(4);
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(["SCC", "cycle"] as const)(
    "keeps known %s reload recovery cancellable through transient failures",
    async (operation) => {
      vi.useFakeTimers();
      const mocks = mockRunningOperations();
      const failure = new topologyApi.ApiError(503, "service_unavailable", "Busy.", "1");
      mocks.sccPoll.mockRejectedValueOnce(failure).mockRejectedValueOnce(new TypeError("Offline"));
      mocks.cyclePoll
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(new TypeError("Offline"));
      const storageKey =
        operation === "SCC" ? ACTIVE_SCC_RUN_STORAGE_KEY : ACTIVE_CYCLE_RUN_STORAGE_KEY;
      const recovery = JSON.stringify({
        operation: operation === "SCC" ? "cyclic_scc" : "structural_cycles",
        source: topologyFixture.source,
        analysisId: topologyFixture.analysisId,
        snapshotRevision: topologyFixture.snapshotRevision,
        idempotencyKey: "original-key",
        runId: operation === "SCC" ? runningSccRunFixture.runId : runningCycleRunFixture.runId,
        maxCycles: 20,
      });
      sessionStorage.setItem(storageKey, recovery);
      const view = render(
        <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
      );
      try {
        await advance(0);
        expect(sessionStorage.getItem(storageKey)).toBe(recovery);
        expect(screen.getByRole("button", { name: /^(Cancel analysis|Cancel cycle search)$/ })).toBeEnabled();
        await advance(1000);
        expect(sessionStorage.getItem(storageKey)).toBe(recovery);
        await advance(2000);
        expect(sessionStorage.getItem(storageKey)).toBeNull();
        expect(mocks.sccStart).not.toHaveBeenCalled();
        expect(mocks.cycleStart).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(
    (["SCC", "cycle"] as const).flatMap((operation) =>
      [401, 404, 409].map((status) => ({ operation, status })),
    ),
  )(
    "clears $operation recovery for definitive status $status without retrying",
    async ({ operation, status }) => {
      vi.useFakeTimers();
      const mocks = mockRunningOperations();
      const failure = new topologyApi.ApiError(
        status,
        status === 409 ? "snapshot_revision_mismatch" : "not_found",
        "Unavailable.",
        null,
      );
      mocks.sccPoll.mockRejectedValue(failure);
      mocks.cyclePoll.mockRejectedValue(failure);
      const storageKey =
        operation === "SCC" ? ACTIVE_SCC_RUN_STORAGE_KEY : ACTIVE_CYCLE_RUN_STORAGE_KEY;
      const view = render(
        <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
      );
      try {
        selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
        fireEvent.click(
          screen.getByRole("button", {
            name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
          }),
        );
        await advance(0);
        await advance(600);
        expect(sessionStorage.getItem(storageKey)).toBeNull();
        await advance(30_000);
        expect(operation === "SCC" ? mocks.sccPoll : mocks.cyclePoll).toHaveBeenCalledTimes(1);
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(["SCC", "cycle"] as const)(
    "stops %s backoff callbacks when authentication workspace replacement starts",
    async (operation) => {
      vi.useFakeTimers();
      const mocks = mockRunningOperations();
      mocks.sccStart.mockRejectedValue(new TypeError("Offline"));
      mocks.cycleStart.mockRejectedValue(new TypeError("Offline"));
      let current = true;
      const storageKey =
        operation === "SCC" ? ACTIVE_SCC_RUN_STORAGE_KEY : ACTIVE_CYCLE_RUN_STORAGE_KEY;
      const view = render(
        <TopologyExplorer
          access={accessFixture}
          topology={topologyFixture}
          resetGeneration={0}
          isWorkspaceCurrent={() => current}
        />,
      );
      try {
        selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
        fireEvent.click(
          screen.getByRole("button", {
            name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
          }),
        );
        await advance(0);
        current = false;
        sessionStorage.setItem(storageKey, "replacement-workspace");
        await advance(30_000);
        expect(operation === "SCC" ? mocks.sccStart : mocks.cycleStart).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem(storageKey)).toBe("replacement-workspace");
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(["SCC", "cycle"] as const)(
    "keeps exhausted %s status recovery cancellable without creating a new run",
    async (operation) => {
      vi.useFakeTimers();
      const mocks = mockRunningOperations();
      mocks.sccPoll.mockRejectedValue(new TypeError("Offline"));
      mocks.cyclePoll.mockRejectedValue(new TypeError("Offline"));
      const storageKey =
        operation === "SCC" ? ACTIVE_SCC_RUN_STORAGE_KEY : ACTIVE_CYCLE_RUN_STORAGE_KEY;
      const poll = operation === "SCC" ? mocks.sccPoll : mocks.cyclePoll;
      const view = render(
        <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
      );
      try {
        selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
        fireEvent.click(
          screen.getByRole("button", {
            name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
          }),
        );
        await advance(0);
        const recovery = sessionStorage.getItem(storageKey);
        await advance(600);
        await advance(1000);
        await advance(2000);
        expect(poll).toHaveBeenCalledTimes(3);
        expect(sessionStorage.getItem(storageKey)).toBe(recovery);
        expect(screen.getByRole("button", { name: /^(Retry analysis recovery|Retry cycle search recovery)$/ })).toBeEnabled();
        await advance(30_000);
        expect(poll).toHaveBeenCalledTimes(3);
        fireEvent.click(screen.getByRole("button", { name: /^(Cancel analysis|Cancel cycle search)$/ }));
        await advance(0);
        expect(sessionStorage.getItem(storageKey)).toBeNull();
        expect(
          screen.queryByRole("button", { name: /^(Retry analysis recovery|Retry cycle search recovery)$/ }),
        ).not.toBeInTheDocument();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(["SCC", "cycle"] as const)(
    "does not retry or automatically restart a terminal %s failure",
    async (operation) => {
      vi.useFakeTimers();
      const mocks = mockRunningOperations();
      mocks.sccStart.mockResolvedValue({
        ...runningSccRunFixture,
        status: "failed",
        error: { code: "worker_failed", message: "Analysis failed." },
      });
      mocks.cycleStart.mockResolvedValue({
        ...runningCycleRunFixture,
        status: "failed",
        error: { code: "worker_failed", message: "Analysis failed." },
      });
      const view = render(
        <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
      );
      try {
        selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
        const start = screen.getByRole("button", {
          name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
        });
        fireEvent.click(start);
        await advance(30_000);
        expect(operation === "SCC" ? mocks.sccStart : mocks.cycleStart).toHaveBeenCalledTimes(1);
        expect(start).toBeEnabled();
        expect(
          screen.queryByRole("button", { name: /^(Retry analysis recovery|Retry cycle search recovery)$/ }),
        ).not.toBeInTheDocument();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  const teardownCases = (["SCC", "cycle"] as const).flatMap((operation) =>
    (["start", "cancel"] as const).flatMap((action) =>
      (["running", "404"] as const).map((response) => ({ operation, action, response })),
    ),
  );

  it.each(teardownCases)(
    "ignores late $operation $action $response after teardown",
    async ({ operation, action, response }) => {
      const user = userEvent.setup();
      const pendingScc = deferred<SccRunResponse>();
      const pendingCycle = deferred<CycleRunResponse>();
      const onSnapshotUnavailable = vi.fn();
      const storageKey =
        operation === "SCC" ? ACTIVE_SCC_RUN_STORAGE_KEY : ACTIVE_CYCLE_RUN_STORAGE_KEY;
      if (operation === "SCC") {
        vi.spyOn(topologyApi, "startSccRun").mockReturnValue(
          action === "start" ? pendingScc.promise : Promise.resolve(runningSccRunFixture),
        );
        vi.spyOn(topologyApi, "cancelSccRun").mockReturnValue(pendingScc.promise);
      } else {
        vi.spyOn(topologyApi, "startCycleRun").mockReturnValue(
          action === "start" ? pendingCycle.promise : Promise.resolve(runningCycleRunFixture),
        );
        vi.spyOn(topologyApi, "cancelCycleRun").mockReturnValue(pendingCycle.promise);
      }
      const view = render(
        <TopologyExplorer
          access={accessFixture}
          topology={topologyFixture}
          resetGeneration={0}
          onSnapshotUnavailable={onSnapshotUnavailable}
        />,
      );
      selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
      await user.click(
        screen.getByRole("button", {
          name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
        }),
      );
      if (action === "cancel")
        await user.click(await screen.findByRole("button", { name: /^(Cancel analysis|Cancel cycle search)$/ }));

      sessionStorage.clear();
      view.unmount();
      const replacementRecovery = response === "404" ? "new-workspace-recovery" : null;
      if (replacementRecovery) sessionStorage.setItem(storageKey, replacementRecovery);
      await act(async () => {
        if (response === "404") {
          const error = new topologyApi.ApiError(
            404,
            "not_found",
            "The requested resource was not found.",
            null,
          );
          if (operation === "SCC") pendingScc.reject(error);
          else pendingCycle.reject(error);
        } else if (operation === "SCC") pendingScc.resolve(runningSccRunFixture);
        else pendingCycle.resolve(runningCycleRunFixture);
        await (operation === "SCC" ? pendingScc.promise : pendingCycle.promise).catch(
          () => undefined,
        );
      });

      expect(sessionStorage.getItem(storageKey)).toBe(replacementRecovery);
      expect(onSnapshotUnavailable).not.toHaveBeenCalled();
    },
  );

  it("does not reconcile a stale cycle-detail failure after unmount", async () => {
    const user = userEvent.setup();
    const detail = deferred<CycleDetail>();
    const onSnapshotUnavailable = vi.fn();
    vi.spyOn(topologyApi, "startCycleRun").mockResolvedValue(succeededCycleRunFixture);
    vi.spyOn(topologyApi, "fetchCyclePage").mockResolvedValue(cyclePageFixture);
    vi.spyOn(topologyApi, "fetchCycleDetail").mockReturnValue(detail.promise);
    const view = render(
      <TopologyExplorer
        access={accessFixture}
        topology={topologyFixture}
        resetGeneration={0}
        onSnapshotUnavailable={onSnapshotUnavailable}
      />,
    );
    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await user.click(await screen.findByRole("button", { name: /Cycle 2/ }));
    view.unmount();

    await act(async () => {
      detail.reject(
        new topologyApi.ApiError(404, "not_found", "The requested resource was not found.", null),
      );
      await detail.promise.catch(() => undefined);
    });

    expect(onSnapshotUnavailable).not.toHaveBeenCalled();
  });

  it.each(["SCC", "cycle"])(
    "invalidates pending %s callbacks when workspace cleanup begins before unmount",
    async (operation) => {
      const user = userEvent.setup();
      const pendingScc = deferred<SccRunResponse>();
      const pendingCycle = deferred<CycleRunResponse>();
      vi.spyOn(topologyApi, "startSccRun").mockReturnValue(pendingScc.promise);
      vi.spyOn(topologyApi, "startCycleRun").mockReturnValue(pendingCycle.promise);
      let workspaceCurrent = true;
      render(
        <TopologyExplorer
          access={accessFixture}
          topology={topologyFixture}
          resetGeneration={0}
          isWorkspaceCurrent={() => workspaceCurrent}
        />,
      );
      selectResultsTab(operation === "SCC" ? "Components" : "Cycles");
      await user.click(
        screen.getByRole("button", {
          name: operation === "SCC" ? "Run cyclic components" : "Run structural cycles",
        }),
      );
      workspaceCurrent = false;
      sessionStorage.clear();

      await act(async () => {
        if (operation === "SCC") pendingScc.resolve(runningSccRunFixture);
        else pendingCycle.resolve(runningCycleRunFixture);
        await (operation === "SCC" ? pendingScc.promise : pendingCycle.promise);
      });

      expect(sessionStorage.getItem(ACTIVE_SCC_RUN_STORAGE_KEY)).toBeNull();
      expect(sessionStorage.getItem(ACTIVE_CYCLE_RUN_STORAGE_KEY)).toBeNull();
      expect(screen.queryByRole("button", { name: /^(Cancel analysis|Cancel cycle search)$/ })).not.toBeInTheDocument();
    },
  );

  it("starts with default exchanges visible and applies the SDK-backed toggle", async () => {
    const user = userEvent.setup();
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    expect(screen.getByText(/Node IDs:/)).toHaveTextContent("n1.default-exchange");
    const toggle = screen.getByRole("checkbox", { name: "Hide default exchanges" });
    expect(toggle).not.toBeChecked();

    await user.click(toggle);

    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.default-exchange");
    expect(screen.getByText(/Node IDs:/)).toHaveTextContent("n1.orders-exchange");
  });

  it("shows an explicit empty state when no vhost is selected", async () => {
    const user = userEvent.setup();
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    await user.click(screen.getByRole("button", { name: "Select none" }));

    expect(
      screen.getByText("No vhosts selected. Select at least one vhost to render resources."),
    ).toBeVisible();
    expect(screen.queryByLabelText("Test topology canvas")).not.toBeInTheDocument();
  });

  it("removes hidden kinds and their incident relationships", async () => {
    const user = userEvent.setup();
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    await user.click(screen.getByRole("checkbox", { name: "Exchanges ◇" }));

    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.orders-exchange");
    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("m1.missing-dlx");
    expect(screen.getByText(/Edge IDs:/)).toHaveTextContent("e1.2,e1.3,e1.4");
  });

  it("highlights a case-insensitive search without filtering membership", async () => {
    const user = userEvent.setup();
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    const originalNodeIds = screen.getByText(/Node IDs:/).textContent;

    await user.type(screen.getByRole("searchbox", { name: "Resource name" }), "ORDERS.PRO");

    expect(screen.getByText("1 visible match")).toBeVisible();
    expect(screen.getByText(/Search IDs:/)).toHaveTextContent("n1.orders-queue");
    expect(screen.getByText(/Node IDs:/).textContent).toBe(originalNodeIds);
  });

  it("clears hidden inspection without resurrecting it when the resource is revealed", async () => {
    const user = userEvent.setup();
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    await user.click(screen.getByRole("button", { name: "Inspect test queue" }));
    const details = within(screen.getByRole("region", { name: "Resource details" }));
    expect(
      details.queryByText("Select a resource or relationship to inspect it."),
    ).not.toBeInTheDocument();
    const queues = screen.getByRole("checkbox", { name: "Queues ▤" });
    await user.click(queues);
    expect(details.getByText("Select a resource or relationship to inspect it.")).toBeVisible();
    await user.click(queues);
    expect(details.getByText("Select a resource or relationship to inspect it.")).toBeVisible();
  });

  it("lists parallel references and reveals the exact same-named endpoint by wire ID", async () => {
    const user = userEvent.setup();
    const missing = {
      ...topologyFixture.nodes[0],
      id: "m1.audit-exchange",
      data: { ...topologyFixture.nodes[0].data, vhost: "/audit", isMissing: true },
    };
    const topology: TopologyResponse = { ...topologyFixture, nodes: [...topologyFixture.nodes, missing] };
    const bind = { role: "binding_target", relatedNodeId: "n1.orders-exchange", routingKey: "orders.*" } as const;
    const lookup = vi.spyOn(topologyApi, "fetchTopologyDirectReferences")
      .mockResolvedValueOnce({
        snapshotRevision: topology.snapshotRevision,
        resourceNodeId: "n1.orders-queue",
        isPresent: true,
        references: [bind, bind, { role: "binding_target", relatedNodeId: missing.id, routingKey: "" }],
      })
      .mockResolvedValueOnce({
        snapshotRevision: topology.snapshotRevision,
        resourceNodeId: missing.id,
        isPresent: false,
        references: [{ role: "binding_source", relatedNodeId: "n1.orders-queue", routingKey: "" }],
      });
    render(<TopologyExplorer access={accessFixture} topology={topology} resetGeneration={0} />);
    await user.click(screen.getByRole("checkbox", { name: "/audit" }));
    await user.click(screen.getByRole("button", { name: "Inspect test queue" }));
    const openReferences = () => user.click(screen.getByRole("button", { name: "Direct references" }));
    expect(lookup).not.toHaveBeenCalled();
    await openReferences();

    const list = await screen.findByRole("list", { name: "Captured direct references" });
    expect(within(list).getAllByText("Binding target")).toHaveLength(3);
    expect(within(list).getAllByRole("button", { name: "exchange orders.events in vhost /orders" })).toHaveLength(2);
    expect(within(list).getByText("Routing key (empty)")).toBeVisible();
    await user.click(within(list).getByRole("button", { name: "Reveal MISSING exchange orders.events in vhost /audit" }));
    const details = within(screen.getByRole("region", { name: "Resource details" }));
    expect(details.getByText(missing.id)).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "/audit" })).toBeChecked();
    await openReferences();
    expect(await details.findByText(/MISSING · Referenced in the capture/)).toBeVisible();
    expect(details.getByText("Binding source")).toBeVisible();
    expect(lookup).toHaveBeenLastCalledWith(topology, missing.id, expect.any(AbortSignal));
  });

  it("drops an obsolete reference request and refreshes only for a current stale revision", async () => {
    const user = userEvent.setup();
    const pending = deferred<TopologyDirectReferencesResponse>();
    const unavailable = vi.fn();
    const stale = new topologyApi.ApiError(409, "snapshot_revision_mismatch", "Capture changed.", null);
    const lookup = vi.spyOn(topologyApi, "fetchTopologyDirectReferences")
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(stale);
    render(
      <TopologyExplorer
        access={accessFixture}
        topology={topologyFixture}
        resetGeneration={0}
        onSnapshotUnavailable={unavailable}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Inspect test queue" }));
    await user.click(screen.getByRole("button", { name: "Direct references" }));
    expect(screen.getByText("Loading direct references…")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Inspect test exchange" }));
    expect(lookup.mock.calls[0][2].aborted).toBe(true);
    await act(async () => pending.reject(stale));
    expect(unavailable).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Direct references" }));
    await waitFor(() => expect(unavailable).toHaveBeenCalledExactlyOnceWith("changed"));
  });

  it("discards pending findings when the displayed capture revision changes", async () => {
    const user = userEvent.setup();
    const pending = deferred<TopologyFindingsPage>();
    const next = { ...topologyFixture, snapshotRevision: `sha256:${"b".repeat(64)}` };
    const page = { offset: 0, limit: 20, total: 0, items: [] };
    const lookup = vi.spyOn(topologyApi, "fetchTopologyFindings")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...page, snapshotRevision: next.snapshotRevision });
    const unavailable = vi.fn();
    const { rerender } = render(<TopologyExplorer access={accessFixture} topology={topologyFixture}
      resetGeneration={0} onSnapshotUnavailable={unavailable} />);
    const tab = screen.getByRole("tab", { name: "Topology findings" });
    await user.click(tab);
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    expect(tab).toHaveFocus();
    rerender(<TopologyExplorer access={accessFixture} topology={next}
      resetGeneration={0} onSnapshotUnavailable={unavailable} />);
    expect(lookup.mock.calls[0][2].aborted).toBe(true);

    expect(await screen.findByText("No findings match these filters.")).toBeVisible();
    expect(tab).toHaveFocus();
    await act(async () => pending.resolve({ ...page, snapshotRevision: topologyFixture.snapshotRevision,
      total: 1, items: [{ kind: "queue_without_declared_ingress", nodeId: "n1.orders-queue" }],
    }));
    expect(screen.getByText("No findings match these filters.")).toBeVisible();
    expect(screen.queryByRole("list", { name: "Topology findings" })).not.toBeInTheDocument();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus on findings feedback and the final page control", async () => {
    const user = userEvent.setup();
    const panelName = "Topology findings";
    const pendingPage = deferred<TopologyFindingsPage>();
    const page = { snapshotRevision: topologyFixture.snapshotRevision, limit: 1, total: 2 };
    const lookup = vi.spyOn(topologyApi, "fetchTopologyFindings")
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValueOnce({ ...page, offset: 0, items: [
        { kind: "queue_without_declared_ingress", nodeId: "n1.orders-queue" },
      ] })
      .mockReturnValueOnce(pendingPage.promise);
    render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);
    const tab = screen.getByRole("tab", { name: panelName });
    await user.click(tab);
    const panel = within(screen.getByRole("tabpanel", { name: panelName }));
    expect(await panel.findByText("Topology findings could not be loaded.")).toBeVisible();
    expect(tab).toHaveFocus();

    panel.getByRole("button", { name: "Retry loading findings" }).focus();
    await user.keyboard("{Enter}");
    expect(await panel.findByText("Findings 1–1 of 2")).toHaveFocus();

    const next = panel.getByRole("button", { name: "Next page" });
    next.focus();
    await user.keyboard("{Enter}");
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute("aria-disabled", "true");
    await act(async () => pendingPage.resolve({ ...page, offset: 1, items: [
      { kind: "exchange_without_outgoing_route", nodeId: "n1.orders-exchange" },
    ] }));
    expect(panel.getByText("Findings 2–2 of 2")).toBeVisible();
    expect(next).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("distinguishes an empty reference list from an unknown resource", async () => {
    const user = userEvent.setup();
    const unavailable = vi.fn();
    vi.spyOn(topologyApi, "fetchTopologyDirectReferences")
      .mockResolvedValueOnce({
        snapshotRevision: topologyFixture.snapshotRevision,
        resourceNodeId: "n1.orders-queue",
        isPresent: true,
        references: [],
      })
      .mockRejectedValueOnce(new topologyApi.ApiError(
        404, "direct_reference_resource_not_found", "The resource identity is unknown in this capture.", null,
      ));
    render(
      <TopologyExplorer
        access={accessFixture}
        topology={topologyFixture}
        resetGeneration={0}
        onSnapshotUnavailable={unavailable}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Inspect test queue" }));
    await user.click(screen.getByRole("button", { name: "Direct references" }));
    expect(await screen.findByText("No captured direct references.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Inspect test exchange" }));
    await user.click(screen.getByRole("button", { name: "Direct references" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The resource identity is unknown in this capture.");
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each([
    { action: "Clear test selection", nextRoot: null },
    { action: "Inspect test exchange", nextRoot: "Trace from orders.events (/orders)" },
  ])("announces a trace failure for the submitted resource after $action", async ({ action, nextRoot }) => {
    const user = userEvent.setup();
    const request = deferred<TopologyTraceResponse>();
    vi.spyOn(topologyApi, "fetchTopologyTrace").mockReturnValue(request.promise);
    const { container } = render(
      <TopologyExplorer
        access={accessFixture}
        topology={{ ...topologyFixture, traceSupported: true }}
        resetGeneration={0}
      />,
    );
    const liveRegion = container.querySelector('[aria-live="assertive"]');
    expect(liveRegion).toBeEmptyDOMElement();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Inspect test queue" }));
    await user.click(screen.getByRole("button", { name: "Apply trace" }));
    await user.click(screen.getByRole("button", { name: action }));
    expect(screen.getByText("Trace from Orders.Process (/orders)")).toBeVisible();

    await act(async () => {
      request.reject(new topologyApi.ApiError(
        503, "analysis_capacity_unavailable", "Analysis workers are busy.", "1",
      ));
    });

    const alert = screen.getByText(
      "Trace from queue Orders.Process in vhost /orders failed. Analysis workers are busy.",
    );
    expect(alert).toBeVisible();
    expect(liveRegion).toContainElement(alert);
    if (nextRoot) {
      const form = screen.getByRole("form", { name: "Trace controls" });
      expect(within(form).getByText(nextRoot)).toBeVisible();
      expect(form).not.toContainElement(alert);
    } else {
      expect(screen.queryByRole("form", { name: "Trace controls" })).not.toBeInTheDocument();
    }
  });

  it("shares the operation guard between trace and background analysis", async () => {
    const user = userEvent.setup();
    const traceResponse = deferred<TopologyTraceResponse>();
    const trace = vi.spyOn(topologyApi, "fetchTopologyTrace").mockReturnValue(traceResponse.promise);
    const sccResponse = deferred<SccRunResponse>();
    const scc = vi.spyOn(topologyApi, "startSccRun").mockReturnValue(sccResponse.promise);
    const cycle = vi.spyOn(topologyApi, "startCycleRun").mockResolvedValue(runningCycleRunFixture);
    render(
      <TopologyExplorer
        access={accessFixture}
        topology={{ ...topologyFixture, traceSupported: true }}
        resetGeneration={0}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Inspect test queue" }));
    const controls = screen.getByRole("form", { name: "Trace controls" });
    const apply = within(controls).getByRole("button", { name: "Apply trace" });

    await user.click(apply);
    selectResultsTab("Components");
    const startScc = screen.getByRole("button", { name: "Run cyclic components" });
    expect(startScc).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(startScc);
    selectResultsTab("Cycles");
    const startCycle = screen.getByRole("button", { name: "Run structural cycles" });
    expect(startCycle).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(startCycle);
    expect(scc).not.toHaveBeenCalled();
    expect(cycle).not.toHaveBeenCalled();

    await user.click(within(controls).getByRole("button", { name: "Clear trace" }));
    expect(trace.mock.calls[0][4].aborted).toBe(true);
    await act(async () => traceResponse.reject(new DOMException("Cancelled", "AbortError")));
    selectResultsTab("Components");
    await user.click(screen.getByRole("button", { name: "Run cyclic components" }));
    expect(scc).toHaveBeenCalledTimes(1);
    expect(apply).toBeDisabled();
    fireEvent.submit(controls);
    expect(trace).toHaveBeenCalledTimes(1);

    await act(async () => sccResponse.resolve(succeededSccRunFixture));
    expect(apply).toBeEnabled();
  });

  it("clears the preceding SCC focus atomically when a new run succeeds", async () => {
    const user = userEvent.setup();
    vi.spyOn(topologyApi, "startSccRun")
      .mockResolvedValueOnce(succeededSccRunFixture)
      .mockResolvedValueOnce({ ...succeededSccRunFixture, runId: "new-scc-run" });
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    selectResultsTab("Components");
    const start = screen.getByRole("button", { name: "Run cyclic components" });
    await user.click(start);
    await user.click(await screen.findByRole("checkbox", { name: /Cyclic component 1/ }));
    expect(screen.getByRole("checkbox", { name: /Cyclic component 1/ })).toBeChecked();
    await user.click(start);
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: /Cyclic component 1/ })).not.toBeChecked(),
    );
    expect(screen.getByText(/Node IDs:/)).toHaveTextContent("n1.default-exchange");
  });

  it("initializes the recovered cycle limit before the recovery request finishes", () => {
    const pending = deferred<CycleRunResponse>();
    vi.spyOn(topologyApi, "fetchCycleRun").mockReturnValue(pending.promise);
    sessionStorage.setItem(
      ACTIVE_CYCLE_RUN_STORAGE_KEY,
      JSON.stringify({
        operation: "structural_cycles",
        source: topologyFixture.source,
        analysisId: topologyFixture.analysisId,
        snapshotRevision: topologyFixture.snapshotRevision,
        maxCycles: 0,
        idempotencyKey: "recover-cycle",
        runId: runningCycleRunFixture.runId,
      }),
    );
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    const maxCycles = resultRegion("Structural cycles").getByRole("spinbutton", { name: "Single-vhost cycle limit" });
    expect(maxCycles).toHaveValue(0);
    expect(maxCycles).toBeDisabled();
    expect(screen.getByLabelText("Structural-cycle operation status")).toHaveTextContent(
      "Recovering active structural-cycle analysis…",
    );
  });

  it("derives loading for the latest cycle query and ignores an obsolete page response", async () => {
    const user = userEvent.setup();
    const obsolete = deferred<CyclePage>();
    const latest = deferred<CyclePage>();
    vi.spyOn(topologyApi, "startCycleRun").mockResolvedValue(succeededCycleRunFixture);
    vi.spyOn(topologyApi, "fetchCyclePage")
      .mockResolvedValueOnce(cyclePageFixture)
      .mockReturnValueOnce(obsolete.promise)
      .mockReturnValueOnce(latest.promise);
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await screen.findByRole("button", { name: /Cycle 2/ });
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Sort summaries" }),
      "length_desc",
    );
    await user.type(screen.getByRole("spinbutton", { name: "Minimum length" }), "2");
    expect(screen.getByLabelText("Cycle summary status")).toHaveTextContent(
      "Loading cycle summaries…",
    );
    await act(async () => obsolete.resolve({ ...cyclePageFixture, total: 99 }));
    expect(screen.getByLabelText("Cycle summary status")).toHaveTextContent(
      "Loading cycle summaries…",
    );
    await act(async () =>
      latest.resolve({ ...cyclePageFixture, total: 1, items: [cyclePageFixture.items[0]!] }),
    );
    expect(screen.getByLabelText("Cycle summary status")).toHaveTextContent(
      "1 cycle match the current filters.",
    );
    expect(screen.queryByRole("button", { name: /Cycle 2/ })).not.toBeInTheDocument();
  });

  it("keeps a newer completed cycle run when an old page expires in the same update", async () => {
    const user = userEvent.setup();
    const oldPage = deferred<CyclePage>();
    const newStart = deferred<CycleRunResponse>();
    const newerRun = { ...succeededCycleRunFixture, runId: "newer-cycle-run" };
    const newerPage = { ...cyclePageFixture, runId: newerRun.runId };
    const onSnapshotUnavailable = vi.fn();
    vi.spyOn(topologyApi, "startCycleRun")
      .mockResolvedValueOnce(succeededCycleRunFixture)
      .mockReturnValueOnce(newStart.promise);
    vi.spyOn(topologyApi, "fetchCyclePage")
      .mockResolvedValueOnce(cyclePageFixture)
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValue(newerPage);
    render(
      <TopologyExplorer
        access={accessFixture}
        topology={topologyFixture}
        resetGeneration={0}
        onSnapshotUnavailable={onSnapshotUnavailable}
      />,
    );
    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await screen.findByRole("button", { name: /Cycle 2/ });
    await user.selectOptions(screen.getByRole("combobox", { name: "Sort summaries" }), "length_desc");
    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await act(async () => {
      newStart.resolve(newerRun);
      await newStart.promise;
      oldPage.reject(new topologyApi.ApiError(404, "not_found", "Not found.", null));
      await oldPage.promise.catch(() => undefined);
    });

    expect(await screen.findByRole("button", { name: /Cycle 2/ })).toBeVisible();
    expect(onSnapshotUnavailable).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Structural-cycle operation status")).not.toHaveTextContent(
      "no longer available",
    );
  });

  it("shows run controls only in their report tabs and when the user can run the analysis", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    const sidebar = within(screen.getByRole("complementary", { name: "Topology exploration controls" }));
    expect(sidebar.queryByRole("button", { name: /^(Run|Review|Open (results|cycles|components|policy inventory))/ }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Open inspection|Components|Cycles)$/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Components" }));
    expect(resultRegion("Cyclic components").getByRole("button", { name: "Run cyclic components" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Cycles" }));
    expect(resultRegion("Structural cycles").getByRole("button", { name: "Run structural cycles" })).toBeVisible();

    const access = {
      ...accessFixture,
      capabilities: { ...accessFixture.capabilities, runGraphOperations: false },
    };
    rerender(<TopologyExplorer access={access} topology={topologyFixture} resetGeneration={0} />);
    expect(resultRegion("Structural cycles").queryByRole("button", { name: "Run structural cycles" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Components" }));
    expect(resultRegion("Cyclic components").queryByRole("button", { name: "Run cyclic components" })).not.toBeInTheDocument();
  });

  it("runs SCC analysis and lets selected complete memberships override exploration hiding", async () => {
    const user = userEvent.setup();
    vi.spyOn(topologyApi, "startSccRun").mockResolvedValue(succeededSccRunFixture);
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    await user.click(screen.getByRole("checkbox", { name: "Exchanges ◇" }));
    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.orders-exchange");

    selectResultsTab("Components");
    await user.click(screen.getByRole("button", { name: "Run cyclic components" }));
    const component = await screen.findByRole("checkbox", { name: /Cyclic component 1/ });
    expect(resultRegion("Cyclic components").getByText("2 cyclic components found.")).toBeVisible();
    await user.click(component);

    expect(screen.getByText(/Node IDs:/)).toHaveTextContent("n1.orders-exchange,n1.orders-queue");
    expect(screen.getByText(/Edge IDs:/)).toHaveTextContent("e1.0");
    await user.click(screen.getAllByText("Show all resources")[0]!);
    expect(screen.getByText("exchange orders.events in /orders")).toBeVisible();

    await user.click(resultRegion("Cyclic components").getByRole("button", { name: "Clear component filter" }));
    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.orders-exchange");
    expect(screen.getByText(/Node IDs:/)).toHaveTextContent("n1.orders-queue");
  });

  it("reconciles a missing operation snapshot without discarding the rendered graph first", async () => {
    const user = userEvent.setup();
    const onSnapshotUnavailable = vi.fn();
    vi.spyOn(topologyApi, "startSccRun").mockRejectedValue(
      new topologyApi.ApiError(404, "not_found", "The requested resource was not found.", null),
    );
    render(
      <TopologyExplorer
        access={accessFixture}
        topology={topologyFixture}
        resetGeneration={0}
        onSnapshotUnavailable={onSnapshotUnavailable}
      />,
    );

    selectResultsTab("Components");
    await user.click(screen.getByRole("button", { name: "Run cyclic components" }));

    await waitFor(() => expect(onSnapshotUnavailable).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Test topology canvas")).toBeVisible();
    expect(
      screen.getByRole("status", { name: "Cyclic-component operation status" }),
    ).toHaveTextContent("no longer available");
  });

  it("restores an active run from session storage without starting duplicate work", async () => {
    const fetchRun = vi.spyOn(topologyApi, "fetchSccRun").mockResolvedValue(succeededSccRunFixture);
    const startRun = vi.spyOn(topologyApi, "startSccRun");
    sessionStorage.setItem(
      ACTIVE_SCC_RUN_STORAGE_KEY,
      JSON.stringify({
        operation: "cyclic_scc",
        source: topologyFixture.source,
        analysisId: topologyFixture.analysisId,
        snapshotRevision: topologyFixture.snapshotRevision,
        idempotencyKey: "20000000-0000-4000-8000-000000000002",
        runId: succeededSccRunFixture.runId,
      }),
    );

    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    expect(
      await resultRegion("Cyclic components").findByText("2 cyclic components found."),
    ).toBeVisible();
    expect(fetchRun).toHaveBeenCalledWith(
      succeededSccRunFixture.runId,
      topologyFixture.snapshotRevision,
    );
    expect(startRun).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ACTIVE_SCC_RUN_STORAGE_KEY)).toBeNull();
  });

  it("shows a cancel action while a run is active", async () => {
    const user = userEvent.setup();
    vi.spyOn(topologyApi, "startSccRun").mockResolvedValue(runningSccRunFixture);
    vi.spyOn(topologyApi, "cancelSccRun").mockResolvedValue({
      ...runningSccRunFixture,
      status: "cancelled",
      finishedAt: "2026-08-11T08:00:01Z",
      heartbeatExpiresAt: null,
      resultExpiresAt: "2026-08-11T12:00:01Z",
    });
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    selectResultsTab("Components");
    await user.click(screen.getByRole("button", { name: "Run cyclic components" }));
    await user.click(await screen.findByRole("button", { name: "Cancel analysis" }));

    await waitFor(() => {
      expect(
        resultRegion("Cyclic components").getByText("Cyclic-component analysis cancelled."),
      ).toBeVisible();
    });
    expect(screen.queryByRole("button", { name: "Cancel analysis" })).not.toBeInTheDocument();
  });

  it("warns before unbounded cycle enumeration and rejects invalid integer input", async () => {
    const user = userEvent.setup();
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );
    selectResultsTab("Cycles");
    const maxCycles = screen.getByRole("spinbutton", { name: "Single-vhost cycle limit" });

    await user.clear(maxCycles);
    await user.type(maxCycles, "0");

    expect(
      screen.getByText(/Searching without a limit may take a long time or use substantial memory/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Run structural cycles" })).toBeEnabled();

    fireEvent.change(maxCycles, { target: { value: "00" } });

    expect(
      screen.getByText(/Searching without a limit may take a long time or use substantial memory/),
    ).toBeVisible();

    await user.clear(maxCycles);

    expect(screen.getByText("Enter a whole number of 0 or more for the single-vhost cycle limit.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Run structural cycles" })).toHaveAttribute("aria-disabled", "true");
  });

  it("pages and filters cycle summaries without starting new work, then loads exact detail", async () => {
    const user = userEvent.setup();
    const startRun = vi
      .spyOn(topologyApi, "startCycleRun")
      .mockResolvedValue({
        ...succeededCycleRunFixture,
        result: { cycleCount: 2, truncated: true, maxCycles: 20, crossVhostCount: 1 },
      });
    const fetchPage = vi.spyOn(topologyApi, "fetchCyclePage").mockResolvedValue(cyclePageFixture);
    const fetchDetail = vi
      .spyOn(topologyApi, "fetchCycleDetail")
      .mockResolvedValue(cycleDetailFixture);
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));

    expect(
      await resultRegion("Structural cycles").findByText(/2 structural cycles found/),
    ).toHaveTextContent("1 cycle spans multiple vhosts. Single-vhost results were limited to 20.");
    expect(screen.queryByRole("group", { name: "Touches vhost" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Sort summaries" })).toHaveValue("sdk");
    expect(startRun).toHaveBeenCalledWith(
      topologyFixture.source,
      topologyFixture.analysisId,
      topologyFixture.snapshotRevision,
      20,
      expect.any(String),
      true,
      "structural_cycles",
    );
    expect(await screen.findByRole("button", { name: /Cycle 2/ })).toBeVisible();

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Sort summaries" }),
      "length_desc",
    );
    await user.type(screen.getByRole("spinbutton", { name: "Minimum length" }), "2");

    await waitFor(() => {
      expect(fetchPage).toHaveBeenLastCalledWith(
        succeededCycleRunFixture.runId,
        topologyFixture.snapshotRevision,
        {
          offset: 0,
          limit: 50,
          sort: "length_desc",
          minLength: 2,
          maxLength: undefined,
        },
      );
    });
    expect(startRun).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /Cycle 2/ }));

    expect(await screen.findByRole("article", { name: "Cycle 2 path" })).toHaveTextContent(
      "queue Orders.Process in /orders",
    );
    expect(screen.getByRole("article", { name: "Cycle 2 path" })).toHaveTextContent(
      "shovel orders-to-audit in /orders",
    );
    expect(fetchDetail).toHaveBeenCalledWith(
      succeededCycleRunFixture.runId,
      1,
      topologyFixture.snapshotRevision,
    );
  });

  it("switches cycle modes without applying the previous run's pending detail", async () => {
    const user = userEvent.setup();
    vi.mocked(crypto.randomUUID)
      .mockReturnValueOnce("40000000-0000-4000-8000-000000000004")
      .mockReturnValueOnce("50000000-0000-4000-8000-000000000005");
    const lateStructuralDetail = deferred<CycleDetail>();
    const candidateRun = {
      ...succeededCycleRunFixture,
      operation: "message_loop_candidates",
      runId: "60000000-0000-4000-8000-000000000006",
    } as const satisfies CycleRunResponse;
    const startRun = vi.spyOn(topologyApi, "startCycleRun")
      .mockResolvedValueOnce(succeededCycleRunFixture)
      .mockResolvedValueOnce(candidateRun);
    const fetchPage = vi.spyOn(topologyApi, "fetchCyclePage").mockImplementation(async (runId) => ({
      ...cyclePageFixture, runId,
    }));
    const fetchDetail = vi.spyOn(topologyApi, "fetchCycleDetail")
      .mockReturnValueOnce(lateStructuralDetail.promise)
      .mockResolvedValueOnce({ ...cycleDetailFixture, runId: candidateRun.runId });
    render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await user.click(await screen.findByRole("button", { name: /^Cycle 2/ }));
    const mode = screen.getByRole("combobox", { name: "Cycle search mode" });
    await user.selectOptions(mode, "message_loop_candidates");
    expect(screen.getByText(/configured cycle containing a republishing hop/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Cycle 2/ })).not.toBeInTheDocument();

    const candidateLimit = screen.getByRole("spinbutton", { name: "Candidate limit" });
    await user.clear(candidateLimit);
    await user.type(candidateLimit, "2");
    await user.click(screen.getByRole("button", { name: "Search cycles" }));
    expect(startRun).toHaveBeenLastCalledWith(
      topologyFixture.source, topologyFixture.analysisId, topologyFixture.snapshotRevision,
      2, expect.any(String), undefined, "message_loop_candidates",
    );
    expect(startRun.mock.calls[0]?.[4]).not.toBe(startRun.mock.calls[1]?.[4]);
    expect(await screen.findByText(/more candidates may exist/)).toBeVisible();
    expect(fetchPage).toHaveBeenLastCalledWith(
      candidateRun.runId, topologyFixture.snapshotRevision, expect.any(Object),
    );

    await act(async () => lateStructuralDetail.resolve(cycleDetailFixture));
    expect(screen.queryByRole("article", { name: "Cycle 2 path" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /^Cycle 2/ }));
    expect(await screen.findByRole("article", { name: "Cycle 2 path" })).toBeVisible();
    expect(fetchDetail).toHaveBeenLastCalledWith(candidateRun.runId, 1, topologyFixture.snapshotRevision);
    expect(screen.getByText("Edge IDs: e1.2,e1.3,e1.4")).toBeVisible();
    await user.selectOptions(mode, "structural_cycles");
    expect(screen.queryByRole("article", { name: "Cycle 2 path" })).not.toBeInTheDocument();
    expect(screen.getByText("Edge IDs: e1.0,e1.1,e1.2,e1.3,e1.4")).toBeVisible();
  });

  it("replays the saved candidate search and cancels its recovered run", async () => {
    const user = userEvent.setup();
    const candidateRun = { ...runningCycleRunFixture, operation: "message_loop_candidates" } as const;
    const idempotencyKey = "40000000-0000-4000-8000-000000000004";
    sessionStorage.setItem(ACTIVE_CYCLE_RUN_STORAGE_KEY, JSON.stringify({
      operation: candidateRun.operation,
      source: topologyFixture.source,
      analysisId: topologyFixture.analysisId,
      snapshotRevision: topologyFixture.snapshotRevision,
      maxCycles: 7,
      idempotencyKey,
      runId: null,
    }));
    const startRun = vi.spyOn(topologyApi, "startCycleRun").mockResolvedValue(candidateRun);
    vi.spyOn(topologyApi, "fetchCycleRun").mockResolvedValue(candidateRun);
    const cancelRun = vi.spyOn(topologyApi, "cancelCycleRun").mockResolvedValue({
      ...candidateRun, status: "cancelled",
    });
    render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);

    expect(screen.getByRole("spinbutton", { name: "Candidate limit" })).toHaveValue(7);
    expect(screen.getByRole("combobox", { name: "Cycle search mode" })).toBeDisabled();
    await user.click(await screen.findByRole("button", { name: "Cancel cycle search" }));
    expect(startRun).toHaveBeenCalledExactlyOnceWith(
      topologyFixture.source, topologyFixture.analysisId, topologyFixture.snapshotRevision,
      7, idempotencyKey, undefined, "message_loop_candidates",
    );
    expect(cancelRun).toHaveBeenCalledWith(candidateRun.runId, topologyFixture.snapshotRevision);
    await waitFor(() => expect(screen.getByRole("status", { name: "Message-loop candidate search status" }))
      .toHaveTextContent("Message-loop candidate search cancelled."));
    expect(sessionStorage.getItem(ACTIVE_CYCLE_RUN_STORAGE_KEY)).toBeNull();
  });

  it("moves through cycle summary pages with Next and Previous without restarting SDK work", async () => {
    const user = userEvent.setup();
    const startRun = vi
      .spyOn(topologyApi, "startCycleRun")
      .mockResolvedValue(succeededCycleRunFixture);
    const fetchPage = vi
      .spyOn(topologyApi, "fetchCyclePage")
      .mockImplementation(async (runId, snapshotRevision, options = {}) => ({
        ...cyclePageFixture,
        runId,
        snapshotRevision,
        offset: options.offset ?? 0,
        total: 101,
        items: [cyclePageFixture.items[0]!],
      }));
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    const pagination = await screen.findByLabelText("Cycle summary pages");
    const next = within(pagination).getByRole("button", { name: "Next" });
    const previous = within(pagination).getByRole("button", { name: "Previous" });

    expect(previous).toBeDisabled();
    await user.click(next);

    await waitFor(() => {
      expect(fetchPage).toHaveBeenLastCalledWith(
        succeededCycleRunFixture.runId,
        topologyFixture.snapshotRevision,
        expect.objectContaining({ offset: 50, limit: 50 }),
      );
    });
    expect(within(pagination).getByText("51–51 of 101")).toBeVisible();

    await user.click(previous);

    await waitFor(() => {
      expect(fetchPage).toHaveBeenLastCalledWith(
        succeededCycleRunFixture.runId,
        topologyFixture.snapshotRevision,
        expect.objectContaining({ offset: 0, limit: 50 }),
      );
    });
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it("renders exact ordered edge hops and excludes an unselected same-endpoint parallel edge", async () => {
    const user = userEvent.setup();
    const parallelEdge = {
      ...topologyFixture.edges[2],
      id: "e1.parallel-shovel",
    } as const;
    const topologyWithParallelEdge = {
      ...topologyFixture,
      cluster: {
        ...topologyFixture.cluster,
        edgeCount: topologyFixture.cluster.edgeCount + 1,
      },
      edges: [...topologyFixture.edges, parallelEdge],
    } as const satisfies TopologyResponse;
    vi.spyOn(topologyApi, "startCycleRun").mockResolvedValue(succeededCycleRunFixture);
    vi.spyOn(topologyApi, "fetchCyclePage").mockResolvedValue(cyclePageFixture);
    vi.spyOn(topologyApi, "fetchCycleDetail").mockResolvedValue(cycleDetailFixture);
    render(
      <TopologyExplorer
        access={accessFixture}
        topology={topologyWithParallelEdge}
        resetGeneration={0}
      />,
    );

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await user.click(await screen.findByRole("button", { name: /Cycle 2/ }));

    const detail = await screen.findByRole("article", { name: "Cycle 2 path" });
    expect(detail).toHaveTextContent("Hop 1:");
    expect(detail).toHaveTextContent("shovel edge e1.2");
    expect(detail).toHaveTextContent("dead letter edge e1.4");
    expect(detail).toHaveTextContent("closes the cycle");
    expect(detail).not.toHaveTextContent(parallelEdge.id);
    expect(screen.getByText(/Edge IDs:/)).toHaveTextContent("e1.2,e1.3,e1.4");
    expect(screen.getByText(/Edge IDs:/)).not.toHaveTextContent(parallelEdge.id);
  });

  it("ignores a late detail from an older completed run after a newer run succeeds", async () => {
    const user = userEvent.setup();
    const lateDetail = deferred<CycleDetail>();
    const newerRun = {
      ...succeededCycleRunFixture,
      runId: "60000000-0000-4000-8000-000000000006",
      result: { cycleCount: 1, truncated: false, maxCycles: 20 },
    } as const satisfies CycleRunResponse;
    const newerPage = {
      ...cyclePageFixture,
      runId: newerRun.runId,
      total: 1,
      truncated: false,
      items: [cyclePageFixture.items[0]!],
    } as const satisfies CyclePage;
    vi.spyOn(topologyApi, "startCycleRun")
      .mockResolvedValueOnce(succeededCycleRunFixture)
      .mockResolvedValueOnce(newerRun);
    const fetchPage = vi
      .spyOn(topologyApi, "fetchCyclePage")
      .mockImplementation(async (runId) =>
        runId === newerRun.runId ? newerPage : cyclePageFixture,
      );
    vi.spyOn(topologyApi, "fetchCycleDetail").mockReturnValue(lateDetail.promise);
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await user.click(await screen.findByRole("button", { name: /Cycle 2/ }));
    expect(screen.getByRole("status", { name: "Cycle detail status" })).toHaveTextContent(
      "Loading exact cycle path",
    );

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await waitFor(() => {
      expect(fetchPage).toHaveBeenCalledWith(
        newerRun.runId,
        topologyFixture.snapshotRevision,
        expect.any(Object),
      );
    });

    await act(async () => {
      lateDetail.resolve(cycleDetailFixture);
    });

    expect(screen.queryByRole("article", { name: "Cycle 2 path" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear cycle filter" })).not.toBeInTheDocument();
    expect(screen.getByText(/Edge IDs:/)).toHaveTextContent("e1.0,e1.1,e1.2,e1.3,e1.4");
    expect(screen.getByRole("status", { name: "Cycle detail status" })).toBeEmptyDOMElement();
  });

  it("keeps cycle completion and truncation announcements mounted while the drawer is collapsed", async () => {
    const user = userEvent.setup();
    const pending = deferred<CycleRunResponse>();
    vi.spyOn(topologyApi, "startCycleRun").mockReturnValue(pending.promise);
    vi.spyOn(topologyApi, "fetchCyclePage").mockResolvedValue(cyclePageFixture);
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await user.click(screen.getByRole("button", { name: "Topology analysis" }));
    expect(screen.queryByRole("region", { name: "Structural cycles" })).not.toBeInTheDocument();
    await act(async () => pending.resolve(succeededCycleRunFixture));

    const status = screen.getByRole("status", { name: "Structural-cycle operation status" });
    await waitFor(() => {
      expect(status).toHaveTextContent("2 structural cycles found");
      expect(status).toHaveTextContent("Results were truncated at the limit of 2.");
    });
    expect(
      screen.getAllByRole("status", { name: "Structural-cycle operation status" }),
    ).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Structural cycles" })).not.toBeInTheDocument();
  });

  it("restores an active cycle run and its maxCycles without duplicate work", async () => {
    const fetchRun = vi
      .spyOn(topologyApi, "fetchCycleRun")
      .mockResolvedValue(succeededCycleRunFixture);
    const startRun = vi.spyOn(topologyApi, "startCycleRun");
    vi.spyOn(topologyApi, "fetchCyclePage").mockResolvedValue(cyclePageFixture);
    sessionStorage.setItem(
      ACTIVE_CYCLE_RUN_STORAGE_KEY,
      JSON.stringify({
        operation: "structural_cycles",
        source: topologyFixture.source,
        analysisId: topologyFixture.analysisId,
        snapshotRevision: topologyFixture.snapshotRevision,
        maxCycles: 2,
        idempotencyKey: "40000000-0000-4000-8000-000000000004",
        runId: succeededCycleRunFixture.runId,
      }),
    );

    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    expect(
      await resultRegion("Structural cycles").findByText(/2 structural cycles found/),
    ).toBeVisible();
    expect(resultRegion("Structural cycles").getByRole("spinbutton", { name: "Single-vhost cycle limit" })).toHaveValue(2);
    expect(fetchRun).toHaveBeenCalledWith(
      succeededCycleRunFixture.runId,
      topologyFixture.snapshotRevision,
    );
    expect(startRun).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ACTIVE_CYCLE_RUN_STORAGE_KEY)).toBeNull();
  });

  it("cancels an active structural-cycle worker from the Cycles tab", async () => {
    const user = userEvent.setup();
    vi.spyOn(topologyApi, "startCycleRun").mockResolvedValue(runningCycleRunFixture);
    const cancelRun = vi.spyOn(topologyApi, "cancelCycleRun").mockResolvedValue({
      ...runningCycleRunFixture,
      status: "cancelled",
      finishedAt: "2026-08-11T09:00:01Z",
      heartbeatExpiresAt: null,
      resultExpiresAt: "2026-08-11T13:00:01Z",
    });
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    selectResultsTab("Components");
    expect(screen.getByRole("button", { name: "Run cyclic components" })).toHaveAttribute("aria-disabled", "true");
    selectResultsTab("Cycles");
    await user.click(await screen.findByRole("button", { name: "Cancel cycle search" }));

    expect(
      await resultRegion("Structural cycles").findByText("Structural-cycle analysis cancelled."),
    ).toBeVisible();
    expect(cancelRun).toHaveBeenCalledWith(
      runningCycleRunFixture.runId,
      topologyFixture.snapshotRevision,
    );
  });

  it("reopens inspection for an explicit selection from a collapsed result tab", async () => {
    const user = userEvent.setup();
    render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);
    await user.click(screen.getByRole("tab", { name: "Cycles" }));
    await user.click(screen.getByRole("button", { name: "Topology analysis" }));
    await user.click(screen.getByRole("button", { name: "Inspect test queue" }));
    expect(screen.getByRole("button", { name: "Topology analysis" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("tab", { name: "Inspection" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "Resource details" })).toHaveTextContent("Orders.Process");
    expect(screen.getByRole("button", { name: "View details for queue Orders.Process, vhost /orders" })).toBeVisible();
  });

  it("disambiguates search choices by wire ID and clears a choice removed by visibility", async () => {
    const user = userEvent.setup();
    const original = topologyFixture.nodes.find((node) => node.id === "n1.orders-queue")!;
    const duplicate = { ...original, id: "n1.other-queue", data: { ...original.data, vhost: "/other" } };
    const topology = { ...topologyFixture, nodes: [...topologyFixture.nodes, duplicate] };
    const fetchTopology = vi.spyOn(topologyApi, "fetchTopology");
    render(<TopologyExplorer access={accessFixture} topology={topology} resetGeneration={0} />);
    const search = screen.getByRole("searchbox", { name: "Resource name" });
    await user.type(search, "ORDERS.PROCESS");
    expect(screen.getByText("2 visible matches")).toBeVisible();
    const choices = screen.getByRole("group", { name: "Visible resource matches" });
    await user.keyboard("{ArrowDown}");
    expect(within(choices).getByRole("button", { name: "queue Orders.Process, vhost /orders" })).toHaveFocus();
    await user.keyboard("{End}{Enter}");
    let details = within(screen.getByRole("region", { name: "Resource details" }));
    expect(details.getByText("/other", { exact: true })).toBeVisible();
    expect(details.getByText(duplicate.id, { exact: true })).toBeVisible();
    await user.keyboard("{Home}{Enter}");
    details = within(screen.getByRole("region", { name: "Resource details" }));
    expect(details.getByText("/orders", { exact: true })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(search).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(within(choices).getByRole("button", { name: "queue Orders.Process, vhost /other" })).toHaveFocus();
    await user.click(within(screen.getByRole("group", { name: "Vhost scope" })).getByRole("checkbox", { name: "/orders" }));
    expect(within(choices).queryByRole("button", { pressed: true })).not.toBeInTheDocument();
    expect(screen.getByText("1 visible match")).toBeVisible();
    expect(screen.getByRole("region", { name: /^Details$/ })).toHaveTextContent("Select a resource");
    await user.clear(search);
    await user.type(search, "no-such-resource");
    expect(screen.getByText("0 visible matches")).toBeVisible();
    expect(screen.queryByRole("group", { name: "Visible resource matches" })).not.toBeInTheDocument();
    expect(screen.getByText(/Node IDs:/)).toHaveTextContent(duplicate.id);
    expect(fetchTopology).not.toHaveBeenCalled();
  });

  it("explains complete component focus after selecting no vhosts and clears it from the graph", async () => {
    const user = userEvent.setup();
    vi.spyOn(topologyApi, "startSccRun").mockResolvedValue(succeededSccRunFixture);
    const fetchTopology = vi.spyOn(topologyApi, "fetchTopology");
    render(<TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />);
    await user.click(screen.getByRole("button", { name: "Select none" }));
    selectResultsTab("Components");
    await user.click(screen.getByRole("button", { name: "Run cyclic components" }));
    await user.click(await screen.findByRole("checkbox", { name: /Cyclic component 1/ }));
    await user.click(screen.getByRole("button", { name: "Topology analysis" }));
    const mode = screen.getByRole("region", { name: "Graph presentation" });
    expect(mode).toHaveTextContent("Component focus: Cyclic component 1");
    expect(mode).toHaveTextContent("overrides vhost scope: 2 resources hidden by exploration settings");
    await user.click(within(mode).getByRole("button", { name: "Clear component filter" }));
    expect(mode).toHaveTextContent("Exploration view");
    expect(screen.getByText(/No vhosts selected/)).toBeVisible();
    expect(fetchTopology).not.toHaveBeenCalled();
  });

  it("composes exact cycle focus over retained SCC and exploration state without refetching", async () => {
    const user = userEvent.setup();
    vi.spyOn(topologyApi, "startSccRun").mockResolvedValue(succeededSccRunFixture);
    vi.spyOn(topologyApi, "startCycleRun").mockResolvedValue(succeededCycleRunFixture);
    vi.spyOn(topologyApi, "fetchCyclePage").mockResolvedValue(cyclePageFixture);
    vi.spyOn(topologyApi, "fetchCycleDetail").mockResolvedValue(cycleDetailFixture);
    const fetchTopology = vi.spyOn(topologyApi, "fetchTopology");
    render(
      <TopologyExplorer access={accessFixture} topology={topologyFixture} resetGeneration={0} />,
    );

    const explorationVhosts = screen.getByRole("group", { name: "Vhost scope" });
    await user.click(within(explorationVhosts).getByRole("checkbox", { name: "/audit" }));
    await user.click(screen.getByRole("checkbox", { name: "Shovels ⇢" }));
    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.audit-queue");
    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.cross-vhost-shovel");

    selectResultsTab("Components");
    await user.click(screen.getByRole("button", { name: "Run cyclic components" }));
    const firstComponent = await screen.findByRole("checkbox", { name: /Cyclic component 1/ });
    await user.click(firstComponent);
    expect(screen.getByText(/Node IDs:/)).toHaveTextContent("n1.orders-exchange,n1.orders-queue");

    selectResultsTab("Cycles");
    await user.click(screen.getByRole("button", { name: "Run structural cycles" }));
    await user.click(await screen.findByRole("button", { name: /Cycle 2/ }));

    expect(await resultRegion("Structural cycles").findByRole("button", { name: "Clear cycle filter" })).toBeVisible();
    expect(screen.getByText(/Node IDs:/)).toHaveTextContent(
      "n1.orders-queue,n1.audit-queue,n1.cross-vhost-shovel",
    );
    expect(screen.getByText(/Edge IDs:/)).toHaveTextContent("e1.2,e1.3,e1.4");
    expect(screen.getByText(/Cycle node steps:/)).toHaveTextContent(
      "n1.orders-queue:P1,n1.cross-vhost-shovel:P2,n1.audit-queue:P3",
    );
    expect(screen.getByText(/Cycle edge steps:/)).toHaveTextContent("e1.2:P1,e1.3:P2,e1.4:P3");
    expect(screen.getByRole("region", { name: "Graph presentation" })).toHaveTextContent("Cycle 2 focus");
    expect(screen.getByRole("region", { name: "Graph presentation" })).toHaveTextContent("overrides vhost scope, resource visibility");
    expect(resultRegion("Structural cycles").getByText(/2 structural cycles found/)).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Components" }));
    expect(resultRegion("Cyclic components").getByText("2 cyclic components found.")).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Cycles" }));

    await user.click(within(screen.getByRole("region", { name: "Graph presentation" })).getByRole("button", { name: "Clear cycle filter" }));

    expect(screen.getByText(/Node IDs:/)).toHaveTextContent("n1.orders-exchange,n1.orders-queue");
    expect(screen.getByText(/Cycle node steps:/)).not.toHaveTextContent("P1");
    expect(screen.getByRole("region", { name: "Graph presentation" })).toHaveTextContent("Component focus");
    await user.click(screen.getByRole("tab", { name: "Components" }));
    await user.click(firstComponent);
    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.audit-queue");
    expect(screen.getByText(/Node IDs:/)).not.toHaveTextContent("n1.cross-vhost-shovel");
    expect(fetchTopology).not.toHaveBeenCalled();
  });
});
