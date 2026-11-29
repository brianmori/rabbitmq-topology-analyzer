import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, requestRoutingRun, startRoutingRun } from "../api/topology";
import { browserUuid } from "../browserUuid";
import type { RoutingResult, RoutingSelection, TopologyResponse } from "../types/topology";
import { operationRecoveryInvalid, retryOperationRequest } from "./retry";
import {
  ROUTING_OPEN_BRANCH_MESSAGE,
  ROUTING_UNCERTAINTY_LABELS,
  clearRoutingRecovery,
  matchesRoutingSnapshot,
  type RoutingRecovery,
  writeRoutingRecovery,
} from "./routing";
import { isActiveRunStatus } from "./scc";

const POLL_INTERVAL_MS = 600;

export function useRoutingRun(
  topology: TopologyResponse,
  recovery: RoutingRecovery | null,
  isWorkspaceCurrent: (() => boolean) | undefined,
  requestErrorMessage: (error: unknown, fallback: string) => string,
) {
  const [pending, setPending] = useState(recovery);
  const [paused, setPaused] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState<RoutingResult | null>(null);
  const [statusText, setStatusText] = useState(recovery ? "Recovering routing check…" : "");
  const request = useRef<AbortController | null>(null);

  // Abort at the workspace boundary, before a late response can write recovery.
  useLayoutEffect(() => () => request.current?.abort(), [topology]);

  useEffect(() => {
    if (!pending || paused || !matchesRoutingSnapshot(pending, topology)) return;
    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () => !controller.signal.aborted && (isWorkspaceCurrent?.() ?? true);
    let timeout: number | undefined;

    const readRun = async () => {
      try {
        const { runId, snapshotRevision, selection, idempotencyKey } = pending;
        const run = await retryOperationRequest(
          () => runId
            ? requestRoutingRun(runId, snapshotRevision, cancelling ? "DELETE" : "GET", controller.signal)
            : startRoutingRun(topology, selection, idempotencyKey, controller.signal),
          controller.signal,
          isCurrent,
          () => setStatusText("Routing check temporarily unavailable. Retrying…"),
        );
        if (!isCurrent()) return;
        if (
          run.operation !== "routing_expectation" || run.source !== pending.source ||
          run.analysisId !== pending.analysisId || run.snapshotRevision !== snapshotRevision ||
          (runId && run.runId !== runId)
        ) throw new ApiError(502, "invalid_routing_run", "The routing check response did not match the request.", null);

        if (isActiveRunStatus(run.status)) {
          setStatusText(`Routing check ${run.status}. Keep this tab open while it runs.`);
          if (!runId) {
            const knownRun = { ...pending, runId: run.runId };
            writeRoutingRecovery(knownRun);
            setPending(knownRun);
          } else {
            timeout = window.setTimeout(() => void readRun(), POLL_INTERVAL_MS);
          }
          return;
        }

        clearRoutingRecovery();
        setPending(null);
        setCancelling(false);
        if (run.status === "succeeded" && run.result) {
          setResult(run.result);
          setStatusText(`Routing check complete. Verdict ${run.result.verdict}.`);
        } else {
          setStatusText(run.status === "cancelled"
            ? "Routing check cancelled."
            : run.error?.message ?? "The routing check failed.");
        }
      } catch (error: unknown) {
        if (!isCurrent()) return;
        if (operationRecoveryInvalid(error, pending.runId === null)) {
          clearRoutingRecovery();
          setPending(null);
          setCancelling(false);
        } else {
          setPaused(true);
        }
        setStatusText(requestErrorMessage(error, "The routing check could not be reached."));
      }
    };

    timeout = window.setTimeout(() => void readRun(), pending.runId && !cancelling ? POLL_INTERVAL_MS : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [topology, pending, paused, cancelling, isWorkspaceCurrent, requestErrorMessage]);

  function start(selection: RoutingSelection) {
    if (pending || !(isWorkspaceCurrent?.() ?? true)) return;
    const { source, analysisId, snapshotRevision } = topology;
    const next = { source, analysisId, snapshotRevision, selection, idempotencyKey: browserUuid(), runId: null };
    writeRoutingRecovery(next);
    setResult(null);
    setStatusText("Starting routing check…");
    setPending(next);
  }

  function cancel() {
    if (!pending?.runId || cancelling) return;
    request.current?.abort();
    setStatusText("Cancelling routing check…");
    setPaused(false);
    setCancelling(true);
  }

  const firstIssue = result?.issues[0];
  const uncertainty = result?.openBranch
    ? ROUTING_OPEN_BRANCH_MESSAGE
    : firstIssue && ROUTING_UNCERTAINTY_LABELS[firstIssue.reason];

  return {
    active: pending !== null,
    canCancel: Boolean(pending?.runId) && !cancelling,
    canRetry: paused,
    statusText,
    announcement: uncertainty ? `${statusText} ${uncertainty}` : statusText,
    result,
    start,
    cancel,
    retry: () => {
      setStatusText(cancelling ? "Cancelling routing check…" : "Recovering routing check…");
      setPaused(false);
    },
  };
}
