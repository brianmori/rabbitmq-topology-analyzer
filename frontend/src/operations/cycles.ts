import { ApiError, startCycleRun } from "../api/topology";
import type { AnalysisSource, CycleRunResponse, CycleSearchMode, TopologyResponse } from "../types/topology";
import { operationRecoveryInvalid } from "./retry";

export const ACTIVE_CYCLE_RUN_STORAGE_KEY = "rabbitmq-topology-active-cycle-run";

export interface ActiveCycleRunRecovery {
  operation: CycleSearchMode;
  source: AnalysisSource;
  analysisId: string;
  snapshotRevision: string;
  maxCycles: number;
  includeAllCrossVhost?: boolean;
  idempotencyKey: string;
  runId: string | null;
}

/** Reads a structurally valid recovery record before its catalogue snapshot is selected. */
export function readStoredCycleRecovery(): ActiveCycleRunRecovery | null {
  const encoded = sessionStorage.getItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
  if (!encoded) return null;
  try {
    const value = JSON.parse(encoded) as Partial<ActiveCycleRunRecovery>;
    if (
      (value.operation !== "structural_cycles" && value.operation !== "message_loop_candidates") ||
      (value.source !== "static" && value.source !== "session") ||
      typeof value.analysisId !== "string" ||
      typeof value.snapshotRevision !== "string" ||
      typeof value.maxCycles !== "number" ||
      !Number.isSafeInteger(value.maxCycles) ||
      value.maxCycles < 0 ||
      (value.includeAllCrossVhost !== undefined && typeof value.includeAllCrossVhost !== "boolean") ||
      (value.operation === "message_loop_candidates" && value.includeAllCrossVhost === true) ||
      typeof value.idempotencyKey !== "string" ||
      (value.runId !== null && typeof value.runId !== "string")
    ) {
      sessionStorage.removeItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
      return null;
    }
    return value as ActiveCycleRunRecovery;
  } catch {
    sessionStorage.removeItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
    return null;
  }
}

/** Reads only a valid cycle recovery record for the loaded immutable snapshot. */
export function readCycleRecovery(topology: TopologyResponse): ActiveCycleRunRecovery | null {
  const value = readStoredCycleRecovery();
  if (!value) return null;
  if (
    value.source !== topology.source ||
    value.analysisId !== topology.analysisId ||
    value.snapshotRevision !== topology.snapshotRevision
  ) {
    sessionStorage.removeItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
    return null;
  }
  return value;
}

export function writeCycleRecovery(recovery: ActiveCycleRunRecovery): void {
  sessionStorage.setItem(ACTIVE_CYCLE_RUN_STORAGE_KEY, JSON.stringify(recovery));
}

export function clearCycleRecovery(run?: CycleRunResponse): void {
  if (!run) {
    sessionStorage.removeItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
    return;
  }
  const encoded = sessionStorage.getItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
  if (!encoded) return;
  try {
    const value = JSON.parse(encoded) as Partial<ActiveCycleRunRecovery>;
    if (value.operation === run.operation && (value.runId === null || value.runId === run.runId)) {
      sessionStorage.removeItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
    }
  } catch {
    sessionStorage.removeItem(ACTIVE_CYCLE_RUN_STORAGE_KEY);
  }
}

/** Replays the exact start parameters, including the search mode, after a reload. */
export function startStoredCycleRun(recovery: ActiveCycleRunRecovery): Promise<CycleRunResponse> {
  return startCycleRun(
    recovery.source,
    recovery.analysisId,
    recovery.snapshotRevision,
    recovery.maxCycles,
    recovery.idempotencyKey,
    recovery.includeAllCrossVhost,
    recovery.operation,
  ).then((run) => requireMatchingCycleRun(run, recovery.operation, recovery.runId));
}

export function requireMatchingCycleRun(
  run: CycleRunResponse,
  mode: CycleSearchMode,
  runId: string | null,
): CycleRunResponse {
  if (run.operation !== mode || (runId !== null && run.runId !== runId)) {
    throw new ApiError(409, "cycle_run_mismatch", "The cycle run did not match the requested search.", null);
  }
  return run;
}

export function cycleRecoveryInvalid(error: unknown, admission = false): boolean {
  return (error instanceof ApiError && error.code === "cycle_run_mismatch") ||
    operationRecoveryInvalid(error, admission);
}
