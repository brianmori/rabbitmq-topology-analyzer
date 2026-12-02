import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, requestQuorumRun, startQuorumRun } from "../api/topology";
import { browserUuid } from "../browserUuid";
import type { QuorumResult, QuorumRunResponse, TopologyResponse } from "../types/topology";
import { clearQuorumRecovery, writeQuorumRecovery, type QuorumRecovery } from "./quorum";
import { operationRecoveryInvalid, retryOperationRequest } from "./retry";
import { isActiveRunStatus } from "./scc";

const POLL_INTERVAL_MS = 600;
const BROKER_SELECTION_DELAY_MS = 250;

export function useQuorumRun(
  topology: TopologyResponse,
  recovery: QuorumRecovery | null,
  isWorkspaceCurrent: (() => boolean) | undefined,
  requestErrorMessage: (error: unknown, fallback: string) => string,
) {
  const [pending, setPending] = useState(recovery);
  const [scheduled, setScheduled] = useState<ReadonlyArray<string> | null>(null);
  const [paused, setPaused] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [completed, setCompleted] = useState<(QuorumRunResponse & { result: QuorumResult }) | null>(null);
  const [statusText, setStatusText] = useState(recovery ? "Recovering quorum resilience…" : "");
  const request = useRef<AbortController | null>(null);

  useLayoutEffect(() => () => request.current?.abort(), [topology]);

  useEffect(() => {
    if (!pending || paused) return;
    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () => !controller.signal.aborted && (isWorkspaceCurrent?.() ?? true);
    const input = pending;
    const { runId, idempotencyKey, source, analysisId, snapshotRevision, failedNodes } = input;
    let timeout: number | undefined;

    async function readRun() {
      try {
        const run = await retryOperationRequest(
          () => runId
            ? requestQuorumRun(runId, snapshotRevision, cancelling ? "DELETE" : "GET", controller.signal)
            : startQuorumRun(topology, failedNodes, idempotencyKey, controller.signal),
          controller.signal,
          isCurrent,
          () => setStatusText("Quorum resilience temporarily unavailable. Retrying…"),
        );
        if (!isCurrent()) return;
        const requestedNodes = new Set(failedNodes);
        if (run.operation !== "quorum_resilience" || run.source !== source ||
          run.analysisId !== analysisId || run.snapshotRevision !== snapshotRevision ||
          (runId && run.runId !== runId) || (run.result && (run.result.failedNodes.length !== requestedNodes.size ||
            run.result.failedNodes.some((node) => !requestedNodes.has(node))))) {
          throw new ApiError(502, "invalid_quorum_run", "The quorum response did not match the request.", null);
        }

        if (isActiveRunStatus(run.status)) {
          setStatusText(`Quorum resilience ${run.status}. Keep this tab open while it runs.`);
          if (runId) {
            timeout = window.setTimeout(() => void readRun(), POLL_INTERVAL_MS);
          } else {
            const knownRun = { ...input, runId: run.runId };
            writeQuorumRecovery(knownRun);
            setPending(knownRun);
          }
          return;
        }

        clearQuorumRecovery();
        setPending(null);
        setCancelling(false);
        if (run.status === "succeeded" && run.result) {
          setCompleted({ ...run, result: run.result });
          const count = run.result.queueCount;
          setStatusText(`Quorum resilience complete. ${count} captured quorum ${count === 1 ? "queue" : "queues"}.`);
        } else {
          setStatusText(run.status === "cancelled" ? "Quorum resilience cancelled."
            : run.error?.message ?? "Quorum resilience failed.");
        }
      } catch (error: unknown) {
        if (!isCurrent()) return;
        if (operationRecoveryInvalid(error, runId === null)) {
          clearQuorumRecovery();
          setPending(null);
          setCancelling(false);
        } else {
          setPaused(true);
        }
        setStatusText(requestErrorMessage(error, "Quorum resilience could not be reached."));
      }
    }

    timeout = window.setTimeout(() => void readRun(), runId && !cancelling ? POLL_INTERVAL_MS : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [topology, pending, paused, cancelling, isWorkspaceCurrent, requestErrorMessage]);

  const start = useCallback((failedNodes: ReadonlyArray<string>) => {
    if (pending || !(isWorkspaceCurrent?.() ?? true)) return;
    const { source, analysisId, snapshotRevision } = topology;
    const next = { source, analysisId, snapshotRevision, failedNodes, idempotencyKey: browserUuid(), runId: null };
    writeQuorumRecovery(next);
    setScheduled(null);
    setPending(next);
    setStatusText(failedNodes.length ? "Evaluating hypothetical broker loss…" : "Loading captured quorum placement…");
  }, [topology, pending, isWorkspaceCurrent]);

  useEffect(() => {
    if (scheduled === null) return;
    const timeout = window.setTimeout(() => start(scheduled), BROKER_SELECTION_DELAY_MS);
    return () => window.clearTimeout(timeout);
  }, [scheduled, start]);

  function scheduleBrokerSelection(failedNodes: ReadonlyArray<string>) {
    if (pending || !(isWorkspaceCurrent?.() ?? true)) return;
    const evaluatedNodes = completed?.result.failedNodes;
    const matchesResult = evaluatedNodes !== undefined && evaluatedNodes.length === failedNodes.length &&
      failedNodes.every((node) => evaluatedNodes.includes(node));
    setScheduled(matchesResult ? null : failedNodes);
  }

  function cancel() {
    if (!pending?.runId || cancelling) return;
    request.current?.abort();
    setStatusText("Cancelling quorum resilience…");
    setPaused(false);
    setCancelling(true);
  }

  function retry() {
    setStatusText(cancelling ? "Cancelling quorum resilience…" : "Recovering quorum resilience…");
    setPaused(false);
  }

  return { active: scheduled !== null || pending !== null, scheduling: scheduled !== null, completed,
    statusText: scheduled !== null ? "Updating quorum results…" : statusText,
    start, scheduleBrokerSelection, cancel, retry,
    canCancel: Boolean(pending?.runId) && !cancelling, canRetry: paused };
}
