import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, requestQuorumRun, startQuorumRun } from "../api/topology";
import { browserUuid } from "../browserUuid";
import type { QuorumParameters, QuorumResult, QuorumRunResponse, TopologyResponse } from "../types/topology";
import { CAPTURED_QUORUM, clearQuorumRecovery, sameQuorumParameters, writeQuorumRecovery, type QuorumRecovery } from "./quorum";
import { operationRecoveryInvalid, retryOperationRequest } from "./retry";
import { isActiveRunStatus } from "./scc";

const POLL_INTERVAL_MS = 600;
const SCENARIO_EDIT_DELAY_MS = 250;

export function useQuorumRun(
  topology: TopologyResponse,
  recovery: QuorumRecovery | null,
  isWorkspaceCurrent: (() => boolean) | undefined,
  requestErrorMessage: (error: unknown, fallback: string) => string,
) {
  const [pending, setPending] = useState(recovery);
  const [parameters, setParameters] = useState<QuorumParameters>(() => recovery ? {
    failedNodes: recovery.failedNodes, failedDomains: recovery.failedDomains, failureDomains: recovery.failureDomains,
  } : CAPTURED_QUORUM);
  const latestParameters = useRef(parameters);
  const [scheduled, setScheduled] = useState<QuorumParameters | null>(null);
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
    const { runId, idempotencyKey, source, analysisId, snapshotRevision } = input;
    let timeout: number | undefined;

    async function readRun() {
      try {
        const run = await retryOperationRequest(
          () => runId
            ? requestQuorumRun(runId, snapshotRevision, cancelling ? "DELETE" : "GET", controller.signal)
            : startQuorumRun(topology, input, idempotencyKey, controller.signal),
          controller.signal,
          isCurrent,
          () => setStatusText("Quorum resilience temporarily unavailable. Retrying…"),
        );
        if (!isCurrent()) return;
        if (run.operation !== "quorum_resilience" || run.source !== source ||
          run.analysisId !== analysisId || run.snapshotRevision !== snapshotRevision ||
          (runId && run.runId !== runId) || (run.result && !sameQuorumParameters(input, run.result))) {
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

  const start = useCallback((scenario = latestParameters.current) => {
    if (pending || !(isWorkspaceCurrent?.() ?? true)) return;
    const { source, analysisId, snapshotRevision } = topology;
    const next = { source, analysisId, snapshotRevision, ...scenario, idempotencyKey: browserUuid(), runId: null };
    writeQuorumRecovery(next);
    setScheduled(null);
    setPending(next);
    setStatusText(scenario.failedNodes.length || scenario.failedDomains.length
      ? "Evaluating hypothetical failure…" : "Loading captured quorum placement…");
  }, [topology, pending, isWorkspaceCurrent]);

  useEffect(() => {
    if (scheduled === null) return;
    const timeout = window.setTimeout(() => start(scheduled), SCENARIO_EDIT_DELAY_MS);
    return () => window.clearTimeout(timeout);
  }, [scheduled, start]);

  function editScenario(update: (current: QuorumParameters) => QuorumParameters) {
    if (pending || !(isWorkspaceCurrent?.() ?? true)) return;
    const next = update(latestParameters.current);
    latestParameters.current = next;
    setParameters(next);
    setScheduled(completed && sameQuorumParameters(next, completed.result) ? null : next);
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

  return { active: scheduled !== null || pending !== null, scheduling: scheduled !== null, completed, parameters,
    statusText: scheduled !== null ? "Updating quorum results…" : statusText,
    start, editScenario, cancel, retry,
    canCancel: Boolean(pending?.runId) && !cancelling, canRetry: paused };
}
