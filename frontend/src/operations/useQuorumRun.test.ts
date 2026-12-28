import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as api from "../api/topology";
import { topologyFixture } from "../test/api-fixtures";
import type { QuorumRunResponse } from "../types/topology";
import {
  CAPTURED_QUORUM, readStoredQuorumRecovery, readStoredQuorumRetry, writeQuorumRecovery,
} from "./quorum";
import { useQuorumRun } from "./useQuorumRun";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  sessionStorage.clear();
});

const { source, analysisId, snapshotRevision } = topologyFixture;
const runId = "9cfd4492-5a80-4ec2-be96-822961a67ed9";
const recovery = { source, analysisId, snapshotRevision, idempotencyKey: "f55025da-857b-4992-853f-b0a1ad90388a" };
const inputs = {
  failedNodes: ["rabbit@a"],
  failedDomains: ["manual"],
  failureDomains: [{ broker: "rabbit@a", domain: "manual" }],
  nodeTags: [{ broker: "rabbit@a", key: "az", value: null }, { broker: "rabbit@a", key: "az", value: " West " }],
};
const baseline: QuorumRunResponse = {
  source, analysisId, snapshotRevision, operation: "quorum_resilience",
  runId, status: "succeeded",
  createdAt: "", startedAt: null, finishedAt: null, heartbeatExpiresAt: null, resultExpiresAt: null,
  error: null, parameters: CAPTURED_QUORUM, brokerNodes: null,
  result: { ...CAPTURED_QUORUM, queueCount: 1, brokerNodes: ["rabbit@a"] },
};
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

it("restores completion status without another run when a rejected edit is reverted", async () => {
  const start = vi.spyOn(api, "startQuorumRun")
    .mockResolvedValueOnce(baseline)
    .mockRejectedValueOnce(new api.ApiError(422, "quorum_node_tag_invalid", "Use a displayable tag value.", null));
  const { result } = renderHook(() => useQuorumRun(topologyFixture, null, undefined, message));
  act(() => result.current.start());
  await waitFor(() => expect(result.current.completed?.runId).toBe(baseline.runId));

  act(() => result.current.editScenario((current) => ({
    ...current, nodeTags: [{ broker: "rabbit@a", key: "az", value: "secret=fixture-marker" }],
  })));
  await waitFor(() => expect(result.current.statusText).toBe("Use a displayable tag value."));
  act(() => result.current.editScenario((current) => ({ ...current, nodeTags: [] })));

  expect(result.current.statusText).toBe("Quorum resilience complete. 1 captured quorum queue.");
  expect(result.current.active).toBe(false);
  expect(result.current.completed?.runId).toBe(baseline.runId);
  expect(start).toHaveBeenCalledTimes(2);
});

it("keeps the original identifier and recovers admission after the first lookup misses", async () => {
  vi.useFakeTimers();
  const pending = { ...recovery, runId: null };
  writeQuorumRecovery(pending);
  const lookup = vi.spyOn(api, "recoverQuorumRun")
    .mockRejectedValueOnce(new api.ApiError(404, "run_not_found", "Run not found.", null))
    .mockResolvedValueOnce({ ...baseline, parameters: inputs, result: { ...baseline.result!, ...inputs } });
  const start = vi.spyOn(api, "startQuorumRun");
  const requestErrorMessage = vi.fn(message);
  const { result } = renderHook(() => useQuorumRun(topologyFixture, pending, undefined, requestErrorMessage));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(readStoredQuorumRecovery()).toEqual(pending);
  expect(result.current.active).toBe(true);
  expect(requestErrorMessage).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenLastCalledWith(snapshotRevision, recovery.idempotencyKey, expect.any(AbortSignal));
  expect(start).not.toHaveBeenCalled();
  expect(result.current.parameters).toEqual(inputs);
  expect(readStoredQuorumRecovery()).toBeNull();
});

it("keeps recovery available after the automatic lookup attempts are exhausted", async () => {
  vi.useFakeTimers();
  const pending = { ...recovery, runId: null };
  writeQuorumRecovery(pending);
  const lookup = vi.spyOn(api, "recoverQuorumRun")
    .mockRejectedValue(new api.ApiError(404, "run_not_found", "Run not found.", null));
  const start = vi.spyOn(api, "startQuorumRun");
  const { result } = renderHook(() => useQuorumRun(topologyFixture, pending, undefined, message));
  await act(async () => vi.advanceTimersByTimeAsync(3001));
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(result.current.canRetry).toBe(true);
  expect(result.current.canStopWaiting).toBe(true);
  expect(readStoredQuorumRecovery()).toEqual(pending);
  act(() => result.current.stopWaiting());
  expect(result.current.active).toBe(false);
  expect(readStoredQuorumRecovery()).toBeNull();
  expect(start).not.toHaveBeenCalled();
});

it.each(["failed", "cancelled"] as const)("restores accepted inputs when reloading a %s run", async (status) => {
  const pending = { ...recovery, runId };
  writeQuorumRecovery(pending);
  const request = vi.spyOn(api, "requestQuorumRun").mockResolvedValue({
    ...baseline, status, parameters: inputs, brokerNodes: ["rabbit@a"], result: null,
    error: status === "failed" ? { code: "worker_failed", message: "The worker failed." } : null,
  });
  const start = vi.spyOn(api, "startQuorumRun").mockResolvedValue({
    ...baseline, parameters: inputs, result: { ...baseline.result!, ...inputs },
  });
  const first = renderHook(() => useQuorumRun(topologyFixture, pending, undefined, message));
  await waitFor(() => expect(first.result.current.active).toBe(false), { timeout: 2000 });
  expect(first.result.current.parameters).toEqual(inputs);
  expect(first.result.current.brokerNodes).toEqual(["rabbit@a"]);
  expect(readStoredQuorumRecovery()).toBeNull();
  expect(readStoredQuorumRetry()).toEqual(pending);
  expect(JSON.stringify(sessionStorage)).not.toContain(" West ");
  first.unmount();

  const { result } = renderHook(() => useQuorumRun(topologyFixture, readStoredQuorumRetry(), undefined, message));
  await waitFor(() => expect(result.current.parameters).toEqual(inputs), { timeout: 2000 });
  expect(request).toHaveBeenCalledTimes(2);
  expect(start).not.toHaveBeenCalled();
  act(() => result.current.start());
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  expect(start.mock.calls[0]?.[1]).toEqual(inputs);
  await waitFor(() => expect(readStoredQuorumRetry()).toBeNull());
});
