import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { ApiError, requestPolicyCheck, startPolicyCheck } from "../api/topology";
import { browserUuid } from "../browserUuid";
import type { PolicyCheckParameters, PolicyCheckResult, TopologyResponse } from "../types/topology";
import { clearPolicyCheckRecovery, samePolicyCondition, writePolicyCheckRecovery, type PolicyCheckRecovery } from "./policyCheck";
import { operationRecoveryInvalid, retryOperationRequest } from "./retry";
import { isActiveRunStatus } from "./scc";

const POLL_INTERVAL_MS = 600;

export function usePolicyCheckRun(
  topology: TopologyResponse,
  recovery: PolicyCheckRecovery | null,
  isWorkspaceCurrent: (() => boolean) | undefined,
  requestErrorMessage: (error: unknown, fallback: string) => string,
) {
  const [pending, setPending] = useState(recovery);
  const [paused, setPaused] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState<PolicyCheckResult | null>(null);
  const [checkedQueueId, setCheckedQueueId] = useState(recovery?.queueNodeId ?? null);
  const [statusText, setStatusText] = useState(recovery ? "Recovering policy check…" : "");
  const controllerRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => () => controllerRef.current?.abort(), [topology]);

  useEffect(() => {
    if (!pending || paused) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    const isCurrent = () => !controller.signal.aborted && (isWorkspaceCurrent?.() ?? true);
    const input = pending;
    const { runId, queueNodeId, conditions, idempotencyKey, source, analysisId, snapshotRevision } = input;
    let timeout: number | undefined;

    async function readRun() {
      try {
        const run = await retryOperationRequest(
          () => runId
            ? requestPolicyCheck(runId, snapshotRevision, cancelling ? "DELETE" : "GET", controller.signal)
            : startPolicyCheck(topology, { queueNodeId, conditions }, idempotencyKey, controller.signal),
          controller.signal, isCurrent, () => setStatusText("Policy check temporarily unavailable. Retrying…"),
        );
        if (!isCurrent()) return;
        if (run.operation !== "policy_check" || run.source !== source || run.analysisId !== analysisId ||
          run.snapshotRevision !== snapshotRevision || (runId && run.runId !== runId) ||
          (run.result && (run.result.queueNodeId !== queueNodeId || run.result.conditions.length !== conditions.length ||
            run.result.conditions.some((item, index) => !samePolicyCondition(item.condition, conditions[index]))))) {
          throw new ApiError(502, "invalid_policy_check_run", "The policy check response did not match the request.", null);
        }
        if (isActiveRunStatus(run.status)) {
          setStatusText(`Policy check ${run.status}. Keep this tab open while it runs.`);
          if (runId) timeout = window.setTimeout(() => void readRun(), POLL_INTERVAL_MS);
          else {
            const known = { ...input, runId: run.runId };
            writePolicyCheckRecovery(known);
            setPending(known);
          }
          return;
        }
        clearPolicyCheckRecovery();
        setPending(null);
        setCancelling(false);
        if (run.status === "succeeded" && run.result) {
          setResult(run.result);
          setStatusText(`Policy check complete. ${run.result.verdict}.`);
        } else {
          setStatusText(run.status === "cancelled" ? "Policy check cancelled." : run.error?.message ?? "Policy check failed.");
        }
      } catch (error) {
        if (!isCurrent()) return;
        if (operationRecoveryInvalid(error, runId === null)) {
          clearPolicyCheckRecovery();
          setPending(null);
          setCancelling(false);
        } else setPaused(true);
        setStatusText(requestErrorMessage(error, "Policy check could not be reached."));
      }
    }

    timeout = window.setTimeout(() => void readRun(), runId && !cancelling ? POLL_INTERVAL_MS : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [topology, pending, paused, cancelling, isWorkspaceCurrent, requestErrorMessage]);

  function start(parameters: PolicyCheckParameters) {
    if (pending || !(isWorkspaceCurrent?.() ?? true)) return;
    const { source, analysisId, snapshotRevision } = topology;
    const next = { source, analysisId, snapshotRevision, ...parameters, idempotencyKey: browserUuid(), runId: null };
    writePolicyCheckRecovery(next);
    setCheckedQueueId(parameters.queueNodeId);
    setPending(next);
    setStatusText("Starting policy check…");
  }

  function cancel() {
    if (!pending?.runId || cancelling) return;
    controllerRef.current?.abort();
    setStatusText("Cancelling policy check…");
    setPaused(false);
    setCancelling(true);
  }

  function retry() {
    setStatusText(cancelling ? "Cancelling policy check…" : "Recovering policy check…");
    setPaused(false);
  }

  return { active: pending !== null, checkedQueueId, result, statusText, start, retry, cancel,
    canCancel: Boolean(pending?.runId) && !cancelling, canRetry: paused };
}
