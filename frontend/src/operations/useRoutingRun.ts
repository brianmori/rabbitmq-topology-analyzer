import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, requestRoutingRun, startRoutingRun } from "../api/topology";
import { browserUuid } from "../browserUuid";
import type {
  DeadLetterCoverageRunResponse, NamedRoutingResult, RoutingCoverageResult, RoutingCoverageRunResponse,
  RoutingResult, TopologyResponse,
} from "../types/topology";
import { operationRecoveryInvalid, retryOperationRequest } from "./retry";
import {
  ROUTING_OPEN_BRANCH_MESSAGE,
  ROUTING_UNCERTAINTY_LABELS,
  clearRoutingRecovery,
  matchesRoutingSnapshot,
  type RoutingInput,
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
  const [batchResults, setBatchResults] = useState<ReadonlyArray<NamedRoutingResult> | null>(null);
  const [coverageResult, setCoverageResult] = useState<
    (RoutingCoverageRunResponse & { result: RoutingCoverageResult }) | null
  >(null);
  const [deadLetterResult, setDeadLetterResult] = useState<
    (DeadLetterCoverageRunResponse & { result: { queueCount: number } }) | null
  >(null);
  const [isBatch, setIsBatch] = useState(recovery !== null && "checks" in recovery);
  const isCoverage = pending !== null && "routingKey" in pending;
  const isDeadLetterCoverage = pending !== null && "deadLetterCoverage" in pending;
  const isExpectation = !isCoverage && !isDeadLetterCoverage;
  const expectationLabel = isBatch ? "Routing batch" : "Routing check";
  const label = isDeadLetterCoverage ? "Dead-letter coverage" : isCoverage ? "Exchange routing coverage" : expectationLabel;
  const [statusText, setExpectationStatus] = useState(
    recovery && isExpectation ? `Recovering ${expectationLabel.toLowerCase()}…` : "",
  );
  const [coverageStatus, setCoverageStatus] = useState(
    recovery && "routingKey" in recovery ? "Recovering exchange routing coverage…" : "",
  );
  const [deadLetterStatus, setDeadLetterStatus] = useState(
    isDeadLetterCoverage ? "Recovering dead-letter coverage…" : "",
  );
  const setStatusText = isDeadLetterCoverage ? setDeadLetterStatus : isCoverage ? setCoverageStatus : setExpectationStatus;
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
        const { runId, snapshotRevision, idempotencyKey } = pending;
        const parameters = "selection" in pending ? pending.selection
          : "checks" in pending ? { checks: pending.checks }
            : "routingKey" in pending ? { routingKey: pending.routingKey } : null;
        const operation = "selection" in pending ? "routing_expectation"
          : "checks" in pending ? "routing_expectation_batch"
            : "routingKey" in pending ? "exchange_routing_coverage" : "dead_letter_coverage";
        const run = await retryOperationRequest(
          () => runId
            ? requestRoutingRun(runId, snapshotRevision, cancelling ? "DELETE" : "GET", controller.signal)
            : startRoutingRun(topology, parameters, idempotencyKey, controller.signal),
          controller.signal,
          isCurrent,
          () => setStatusText(`${label} temporarily unavailable. Retrying…`),
        );
        if (!isCurrent()) return;
        if (
          run.operation !== operation ||
          run.source !== pending.source ||
          run.analysisId !== pending.analysisId || run.snapshotRevision !== snapshotRevision ||
          (runId && run.runId !== runId) ||
          (run.operation === "exchange_routing_coverage" && run.result &&
            (!("routingKey" in pending) || run.result.routingKey !== pending.routingKey))
        ) throw new ApiError(502, "invalid_routing_run", `The ${label.toLowerCase()} response did not match the request.`, null);

        if (isActiveRunStatus(run.status)) {
          setStatusText(`${label} ${run.status}. Keep this tab open while it runs.`);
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
          if (run.operation === "routing_expectation_batch") {
            setBatchResults(run.result.checks);
            const count = run.result.checks.length;
            setStatusText(`Routing batch complete. ${count} ${count === 1 ? "check" : "checks"}.`);
          } else if (run.operation === "exchange_routing_coverage") {
            setCoverageResult({ ...run, result: run.result });
            const count = run.result.exchangeCount;
            setStatusText(`Exchange routing coverage complete. ${count} ${count === 1 ? "exchange" : "exchanges"}.`);
          } else if (run.operation === "dead_letter_coverage") {
            setDeadLetterResult({ ...run, result: run.result });
            const count = run.result.queueCount;
            setStatusText(`Dead-letter coverage complete. ${count} ${count === 1 ? "queue" : "queues"}.`);
          } else {
            setResult(run.result);
            setStatusText(`Routing check complete. Verdict ${run.result.verdict}.`);
          }
        } else {
          setStatusText(run.status === "cancelled"
            ? `${label} cancelled.`
            : run.error?.message ?? `The ${label.toLowerCase()} failed.`);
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
        setStatusText(requestErrorMessage(error, `The ${label.toLowerCase()} could not be reached.`));
      }
    };

    timeout = window.setTimeout(() => void readRun(), pending.runId && !cancelling ? POLL_INTERVAL_MS : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [topology, pending, paused, cancelling, label, isWorkspaceCurrent, requestErrorMessage, setStatusText]);

  const start = useCallback((input: RoutingInput) => {
    if (pending || !(isWorkspaceCurrent?.() ?? true)) return;
    const { source, analysisId, snapshotRevision } = topology;
    const next = { source, analysisId, snapshotRevision, ...input, idempotencyKey: browserUuid(), runId: null };
    writeRoutingRecovery(next);
    if ("deadLetterCoverage" in input) {
      setDeadLetterResult(null);
      setDeadLetterStatus("Starting dead-letter coverage…");
    } else if ("routingKey" in input) {
      setCoverageResult(null);
      setCoverageStatus("Starting exchange routing coverage…");
    } else {
      const batch = "checks" in input;
      setIsBatch(batch);
      if (batch) setBatchResults(null);
      else setResult(null);
      setExpectationStatus(batch ? "Starting routing batch…" : "Starting routing check…");
    }
    setPending(next);
  }, [pending, isWorkspaceCurrent, topology]);

  function cancel() {
    if (!pending?.runId || cancelling) return;
    request.current?.abort();
    setStatusText(`Cancelling ${label.toLowerCase()}…`);
    setPaused(false);
    setCancelling(true);
  }

  const firstIssue = isBatch ? undefined : result?.issues[0];
  const uncertainty = !isBatch && result?.openBranch
    ? ROUTING_OPEN_BRANCH_MESSAGE
    : firstIssue && ROUTING_UNCERTAINTY_LABELS[firstIssue.reason];
  const canCancel = Boolean(pending?.runId) && !cancelling;
  function retry() {
    setStatusText(`${cancelling ? "Cancelling" : "Recovering"} ${label.toLowerCase()}…`);
    setPaused(false);
  }

  return {
    active: pending !== null,
    expectationActive: pending !== null && isExpectation,
    isBatch,
    canCancel: isExpectation && canCancel,
    canRetry: isExpectation && paused,
    statusText,
    announcement: uncertainty ? `${statusText} ${uncertainty}` : statusText,
    result,
    batchResults,
    start,
    cancel,
    retry,
    coverage: {
      canCancel: isCoverage && canCancel,
      canRetry: isCoverage && paused,
      statusText: coverageStatus,
      result: coverageResult,
      cancel,
      retry,
    },
    deadLetter: {
      active: isDeadLetterCoverage,
      canCancel: isDeadLetterCoverage && canCancel,
      canRetry: isDeadLetterCoverage && paused,
      statusText: deadLetterStatus,
      result: deadLetterResult,
      cancel,
      retry,
    },
  };
}
