import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, recoverQuorumRun, requestQuorumRun, startQuorumRun } from "../api/topology";
import { browserUuid } from "../browserUuid";
import type { QuorumParameters, QuorumResult, QuorumRunResponse, TopologyResponse } from "../types/topology";
import {
  CAPTURED_QUORUM, clearQuorumRecovery, clearQuorumRetry, sameQuorumParameters,
  writeQuorumRecovery, writeQuorumRetry, type QuorumRecovery,
} from "./quorum";
import { isTransientOperationError, operationRecoveryInvalid, retryOperationRequest } from "./retry";
import { isActiveRunStatus } from "./scc";

const POLL_INTERVAL_MS = 600;
const SCENARIO_EDIT_DELAY_MS = 250;

type PendingQuorum = QuorumRecovery & { submitted?: QuorumParameters };

function completionStatus(queueCount: number) {
  return `Quorum resilience complete. ${queueCount} captured quorum ${queueCount === 1 ? "queue" : "queues"}.`;
}

export function useQuorumRun(
  topology: TopologyResponse,
  recovery: QuorumRecovery | null,
  isWorkspaceCurrent: (() => boolean) | undefined,
  requestErrorMessage: (error: unknown, fallback: string) => string,
) {
  const [pending, setPending] = useState<PendingQuorum | null>(recovery);
  const [parameters, setParameters] = useState(CAPTURED_QUORUM);
  const latestParameters = useRef(parameters);
  const [scheduled, setScheduled] = useState<QuorumParameters | null>(null);
  const [paused, setPaused] = useState(false);
  const [admissionMissing, setAdmissionMissing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [completed, setCompleted] = useState<(QuorumRunResponse & { result: QuorumResult }) | null>(null);
  const [brokerNodes, setBrokerNodes] = useState<ReadonlyArray<string>>([]);
  const [statusText, setStatusText] = useState(recovery ? "Recovering quorum resilience…" : "");
  const request = useRef<AbortController | null>(null);

  useLayoutEffect(() => () => request.current?.abort(), [topology]);

  useEffect(() => {
    if (!pending || paused) return;
    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () => !controller.signal.aborted && (isWorkspaceCurrent?.() ?? true);
    const input = pending;
    const { runId, idempotencyKey, source, analysisId, snapshotRevision, submitted } = input;
    const awaitingAdmission = runId === null && submitted === undefined;
    const admissionNotFound = (error: unknown) =>
      awaitingAdmission && error instanceof ApiError && error.status === 404;
    let timeout: number | undefined;

    async function readRun() {
      try {
        const run = await retryOperationRequest(
          () => {
            if (runId) return requestQuorumRun(runId, snapshotRevision, cancelling ? "DELETE" : "GET", controller.signal);
            if (submitted) return startQuorumRun(topology, submitted, idempotencyKey, controller.signal);
            return recoverQuorumRun(snapshotRevision, idempotencyKey, controller.signal);
          },
          controller.signal,
          isCurrent,
          () => setStatusText(awaitingAdmission
            ? "Looking for the submitted quorum run…" : "Quorum resilience temporarily unavailable. Retrying…"),
          (error) => admissionNotFound(error) || isTransientOperationError(error),
        );
        if (!isCurrent()) return;
        if (run.operation !== "quorum_resilience" || run.source !== source ||
          run.analysisId !== analysisId || run.snapshotRevision !== snapshotRevision ||
          (runId && run.runId !== runId) ||
          (submitted && !sameQuorumParameters(submitted, run.parameters)) ||
          (run.result && !sameQuorumParameters(run.parameters, run.result))) {
          throw new ApiError(502, "invalid_quorum_run", "The quorum response did not match the request.", null);
        }

        if (isActiveRunStatus(run.status)) {
          setStatusText(`Quorum resilience ${run.status}. Keep this tab open while it runs.`);
          if (runId) {
            timeout = window.setTimeout(() => void readRun(), POLL_INTERVAL_MS);
          } else {
            const knownRun = { ...input, runId: run.runId };
            clearQuorumRetry();
            writeQuorumRecovery(knownRun);
            setPending(knownRun);
          }
          return;
        }

        if (run.status === "failed" || run.status === "cancelled") {
          writeQuorumRetry({ ...input, runId: run.runId });
        } else {
          clearQuorumRetry();
        }
        clearQuorumRecovery();
        setPending(null);
        setCancelling(false);
        latestParameters.current = run.parameters;
        setParameters(run.parameters);
        setBrokerNodes(run.result?.brokerNodes ?? run.brokerNodes ?? []);
        if (run.status === "succeeded" && run.result) {
          setCompleted({ ...run, result: run.result });
          setStatusText(completionStatus(run.result.queueCount));
        } else {
          setStatusText(run.status === "cancelled" ? "Quorum resilience cancelled."
            : run.error?.message ?? "Quorum resilience failed.");
        }
      } catch (error: unknown) {
        if (!isCurrent()) return;
        if (admissionNotFound(error)) {
          // A read can overtake the original POST. Preserve its identifier so a
          // later lookup can resume that run without reposting any inputs.
          setAdmissionMissing(true);
          setPaused(true);
          setStatusText("The quorum run has not appeared yet. Retry recovery or stop waiting.");
          return;
        }
        if (operationRecoveryInvalid(error, runId === null)) {
          clearQuorumRecovery();
          if (runId && error instanceof ApiError && error.status === 404) clearQuorumRetry();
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
    const next = { source, analysisId, snapshotRevision, submitted: scenario, idempotencyKey: browserUuid(), runId: null };
    writeQuorumRecovery(next);
    setScheduled(null);
    setPending(next);
    setStatusText(scenario.failedNodes.length || scenario.failedDomains.length || scenario.nodeTags.length
      ? "Evaluating quorum evidence…" : "Loading captured quorum placement…");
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
    if (completed && sameQuorumParameters(next, completed.result)) {
      setScheduled(null);
      setStatusText(completionStatus(completed.result.queueCount));
    } else {
      setScheduled(next);
    }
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
    setAdmissionMissing(false);
    setPaused(false);
  }

  function stopWaiting() {
    if (!admissionMissing || !(isWorkspaceCurrent?.() ?? true)) return;
    clearQuorumRecovery();
    setPending(null);
    setAdmissionMissing(false);
    setPaused(false);
    setStatusText("Stopped looking for the quorum run.");
  }

  return { active: scheduled !== null || pending !== null, scheduling: scheduled !== null, completed, parameters, brokerNodes,
    statusText: scheduled !== null ? "Updating quorum results…" : statusText,
    start, editScenario, cancel, retry, stopWaiting, canStopWaiting: admissionMissing,
    canCancel: Boolean(pending?.runId) && !cancelling, canRetry: paused };
}
