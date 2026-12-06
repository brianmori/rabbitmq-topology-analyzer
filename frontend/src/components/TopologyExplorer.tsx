import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  cancelCycleRun,
  cancelSccRun,
  fetchCycleDetail,
  fetchCyclePage,
  fetchCycleRun,
  fetchSccRun,
  fetchTopologyTrace,
  startSccRun,
} from "../api/topology";
import { browserUuid } from "../browserUuid";
import { TopologyCanvas, type ResourceFocus } from "../graph/TopologyCanvas";
import {
  ALL_NODE_KINDS,
  TRACE_DIRECTION_LABELS,
  componentIndexByNode,
  cycleSteps,
  deriveCycleVisibleTopology,
  deriveSccVisibleTopology,
  deriveTraceVisibleTopology,
  deriveVisibleTopology,
  findResourceMatches,
  topologyVhosts,
  traceBoundaryLabels,
} from "../graph/presentation";
import {
  type ActiveCycleRunRecovery,
  clearCycleRecovery,
  cycleRecoveryInvalid,
  readCycleRecovery,
  readStoredCycleRecovery,
  requireMatchingCycleRun,
  startStoredCycleRun,
  writeCycleRecovery,
} from "../operations/cycles";
import {
  clearSccRecovery,
  isActiveRunStatus,
  readSccRecovery,
  writeSccRecovery,
} from "../operations/scc";
import {
  isSnapshotRevisionMismatch,
  operationRecoveryInvalid,
  retryOperationRequest,
} from "../operations/retry";
import {
  clearRoutingRecovery, EMPTY_ROUTING_SELECTION, readRoutingRecovery, routingCheckDraft,
  type RoutingBatchDraft,
} from "../operations/routing";
import { useRoutingRun } from "../operations/useRoutingRun";
import { clearPolicyCheckRecovery, readPolicyCheckRecovery } from "../operations/policyCheck";
import { usePolicyCheckRun } from "../operations/usePolicyCheckRun";
import { clearQuorumRecovery, readQuorumRecovery } from "../operations/quorum";
import { useQuorumRun } from "../operations/useQuorumRun";
import { useReportOnOpen } from "../operations/useReportOnOpen";
import type {
  AccessResponse,
  CycleDetail,
  CyclePage,
  CycleRunResponse,
  CycleSearchMode,
  CycleSort,
  RoutingCoverageFilters,
  RoutingSelection,
  SccRunResponse,
  TopologyNode,
  TopologyNodeKind,
  TopologyResponse,
  TopologyTraceResponse,
  TraceDirection,
} from "../types/topology";
import { DetailsPanel, type GraphSelection } from "./DetailsPanel";
import { DirectReferences } from "./DirectReferences";
import { CycleResults } from "./CycleResults";
import { ExplorerSidebar, GraphLegend } from "./ExplorerSidebar";
import type { ResourceVisibility } from "./ResourceNavigation";
import { DeadLetterCoveragePanel } from "./DeadLetterCoveragePanel";
import { DeclarationCompatibility } from "./DeclarationCompatibility";
import { PolicyInventory } from "./PolicyInventory";
import { PolicyCheckPanel } from "./PolicyCheckPanel";
import { QueueLimitsPanel } from "./QueueLimitsPanel";
import { QuorumResiliencePanel } from "./QuorumResiliencePanel";
import { RoutingCoveragePanel } from "./RoutingCoveragePanel";
import { RoutingPanel } from "./RoutingPanel";
import { SccResults } from "./SccResults";
import { TopologyFindings } from "./TopologyFindings";
import { TraceControls } from "./TraceControls";
import { TraceMembership } from "./TraceMembership";
import { TraceSummary } from "./TraceSummary";
import { relationshipEndpointDescription } from "./details";

const RUN_POLL_INTERVAL_MS = 600;
const COVERAGE_TAB = "Exchange routing coverage";
const DEAD_LETTER_TAB = "Dead-letter coverage";
const QUEUE_LIMITS_TAB = "Queue limits and stream retention";
const FINDINGS_TAB = "Topology findings";
const POLICIES_TAB = "Policy inventory";
const QUORUM_TAB = "Quorum resilience";
const COMPATIBILITY_TAB = "RabbitMQ 4.3 declaration compatibility";
const POLICY_CHECK_TAB = "Policy check";
const DRAWER_TABS = ["Inspection", "Components", "Cycles", "Trace", "Routing expectation", COVERAGE_TAB, DEAD_LETTER_TAB, FINDINGS_TAB, QUEUE_LIMITS_TAB, POLICIES_TAB, QUORUM_TAB, COMPATIBILITY_TAB, POLICY_CHECK_TAB] as const;
const FILTER_LIST = new Intl.ListFormat("en");
type DrawerTab = (typeof DRAWER_TABS)[number];

function drawerTabId(tab: DrawerTab): string {
  if (tab === "Routing expectation") return "Routing";
  if (tab === FINDINGS_TAB) return "TopologyFindings";
  if (tab === DEAD_LETTER_TAB) return "DeadLetterCoverage";
  if (tab === QUEUE_LIMITS_TAB) return "QueueLimits";
  if (tab === POLICIES_TAB) return "PolicyInventory";
  if (tab === QUORUM_TAB) return "QuorumResilience";
  if (tab === COMPATIBILITY_TAB) return "DeclarationCompatibility";
  if (tab === POLICY_CHECK_TAB) return "PolicyCheck";
  return tab === COVERAGE_TAB ? "RoutingCoverage" : tab;
}

function nonNegativeInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function optionalPositiveInteger(value: string): number | undefined | null {
  if (value === "") return undefined;
  const parsed = nonNegativeInteger(value);
  return parsed !== null && parsed >= 1 ? parsed : null;
}

function sccStatusText(
  starting: boolean,
  recovering: boolean,
  activeRun: SccRunResponse | null,
  error: string | null,
  completedRun: SccRunResponse | null,
): string {
  if (error) return error;
  if (starting) return "Starting cyclic-component analysis…";
  if (recovering) return "Recovering active cyclic-component analysis…";
  if (activeRun) {
    return `Cyclic-component analysis ${activeRun.status}. Keep this tab open while it runs.`;
  }
  const components = completedRun?.result?.components;
  return components
    ? `${components.length} cyclic component${components.length === 1 ? "" : "s"} found.`
    : "";
}

function cycleRunStatusText(
  mode: CycleSearchMode,
  starting: boolean,
  recovering: boolean,
  activeRun: CycleRunResponse | null,
  error: string | null,
  completedRun: CycleRunResponse | null,
): string {
  if (error) return error;
  const isCandidate = mode === "message_loop_candidates";
  const search = isCandidate ? "message-loop candidate search" : "structural-cycle analysis";
  if (starting) return `Starting ${search}…`;
  if (recovering) return `Recovering active ${search}…`;
  if (activeRun) {
    const label = isCandidate ? "Message-loop candidate search" : "Structural-cycle analysis";
    return `${label} ${activeRun.status}. Keep this tab open while it runs.`;
  }
  const result = completedRun?.result;
  if (!result) return "";
  const noun = isCandidate ? "message-loop candidate" : "structural cycle";
  const count = `${result.cycleCount} ${noun}${result.cycleCount === 1 ? "" : "s"} found.`;
  if (result.crossVhostCount !== undefined) {
    const scope = `${result.crossVhostCount} cycle${result.crossVhostCount === 1 ? " spans" : "s span"} multiple vhosts.`;
    return `${count} ${scope}${result.truncated ? ` Single-vhost results were limited to ${result.maxCycles}.` : ""}`;
  }
  return `${count}${result.truncated ? ` Results were truncated at the limit of ${result.maxCycles}.` : ""}`;
}

function cyclePageStatusText(
  loading: boolean,
  error: string | null,
  page: CyclePage | null,
): string {
  if (loading) return "Loading cycle summaries…";
  if (error) return error;
  return page ? `${page.total} cycle${page.total === 1 ? "" : "s"} match the current filters.` : "";
}

function cycleDetailStatusText(loading: boolean, error: string | null): string {
  if (loading) return "Loading exact cycle path…";
  return error ?? "";
}

interface TopologyExplorerProps {
  access: AccessResponse;
  topology: TopologyResponse;
  resetGeneration: number;
  onActiveRunChange?: (active: boolean) => void;
  onSnapshotUnavailable?: (reason: "missing" | "changed") => void;
  isWorkspaceCurrent?: () => boolean;
}

interface CyclePageResult {
  requestKey: string;
  page: CyclePage | null;
  error: string | null;
}

export function TopologyExplorer({
  access,
  topology,
  resetGeneration,
  onActiveRunChange,
  onSnapshotUnavailable,
  isWorkspaceCurrent,
}: TopologyExplorerProps) {
  const vhosts = useMemo(() => topologyVhosts(topology), [topology]);
  const [selectedVhosts, setSelectedVhosts] = useState<ReadonlySet<string>>(() => new Set(vhosts));
  const [visibleKinds, setVisibleKinds] = useState<ReadonlySet<TopologyNodeKind>>(
    () => new Set(ALL_NODE_KINDS),
  );
  const [hideDefaultExchanges, setHideDefaultExchanges] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCentering, setSearchCentering] = useState<"enabled" | "outside-trace" | "paused">("enabled");
  const [resourceFocus, setResourceFocus] = useState<ResourceFocus | null>(null);
  const [selection, setSelection] = useState<GraphSelection>(null);
  const [trace, setTrace] = useState<TopologyTraceResponse | null>(null);
  const [tracePendingRoot, setTracePendingRoot] = useState<string | null>(null);
  const [findingsPending, setFindingsPending] = useState(false);
  const [queueLimitsPending, setQueueLimitsPending] = useState(false);
  const [policyInventoryPending, setPolicyInventoryPending] = useState(false);
  const [declarationCompatibilityPending, setDeclarationCompatibilityPending] = useState(false);
  const [traceError, setTraceError] = useState<{ root: TopologyNode; message: string } | null>(null);
  const [expandedInputs, setExpandedInputs] = useState<ReadonlySet<string>>(new Set());
  const traceRequest = useRef<AbortController | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>(() => {
    if (readSccRecovery(topology)) return "Components";
    if (readCycleRecovery(topology)) return "Cycles";
    const recovery = access.capabilities.runGraphOperations && readRoutingRecovery(topology);
    if (recovery) {
      if ("deadLetterCoverage" in recovery) return DEAD_LETTER_TAB;
      return "routingKey" in recovery ? COVERAGE_TAB : "Routing expectation";
    }
    if (access.capabilities.runGraphOperations && readQuorumRecovery(topology)) return QUORUM_TAB;
    return access.capabilities.runGraphOperations && readPolicyCheckRecovery(topology) ? POLICY_CHECK_TAB : "Inspection";
  });
  const [controlsOpen, setControlsOpen] = useState(
    () => !window.matchMedia("(max-width: 780px)").matches,
  );
  const graphEntryRef = useRef<HTMLButtonElement>(null);
  const graphDrawingRef = useRef<HTMLElement>(null);
  const controlsDisclosureRef = useRef<HTMLDetailsElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const focusDrawerRef = useRef(false);
  const focusSelectedDrawerTab = useCallback(() => {
    const tab = drawerRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    tab?.focus();
    tab?.scrollIntoView?.({ block: "start" });
  }, []);

  function openDrawer(tab: DrawerTab, focus = true) {
    focusDrawerRef.current = focus;
    setDrawerTab(tab);
    setDrawerOpen(true);
    // Opening an already selected tab still needs to move focus on request.
    if (focus && drawerOpen && drawerTab === tab) {
      focusSelectedDrawerTab();
      focusDrawerRef.current = false;
    }
  }

  useLayoutEffect(() => {
    if (drawerOpen && focusDrawerRef.current) {
      focusSelectedDrawerTab();
      focusDrawerRef.current = false;
    }
  }, [drawerOpen, drawerTab, focusSelectedDrawerTab]);

  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 780px)");
    const change = () => setControlsOpen(!narrow.matches);
    narrow.addEventListener("change", change);
    return () => narrow.removeEventListener("change", change);
  }, []);

  const inspect = useCallback((next: GraphSelection) => {
    setSelection(next);
    setResourceFocus((current) => current?.kind === "search" ? current : null);
    if (next) {
      setDrawerTab("Inspection");
      setDrawerOpen(true);
    }
  }, []);

  const focusResultSelection = useCallback((target: NonNullable<GraphSelection>, focus: ResourceFocus) => {
    inspect(target);
    setResourceFocus(focus);
    const drawing = graphDrawingRef.current;
    drawing?.focus({ preventScroll: true });
    drawing?.scrollIntoView?.({ block: "nearest" });
  }, [inspect]);
  const focusResultResource = useCallback((id: string, kind: "trace" | "jump") => {
    focusResultSelection({ kind: "node", id }, { kind, id });
  }, [focusResultSelection]);
  const focusTraceResource = useCallback((id: string) => focusResultResource(id, "trace"), [focusResultResource]);

  function focusGraph(preferFullDrawing = true) {
    if (window.matchMedia("(max-width: 780px)").matches) {
      // Close the native disclosure before positioning the page, including
      // when the browser still has an opening toggle event queued.
      const disclosure = controlsDisclosureRef.current;
      if (disclosure?.open) disclosure.open = false;
      setControlsOpen(false);
    }
    const entry = graphEntryRef.current;
    const toolbar = entry?.parentElement;
    const drawing = graphDrawingRef.current;
    // When the controls and drawing cannot fit together, bring the drawing
    // into view and keep keyboard focus inside the visible part of the page.
    if (
      preferFullDrawing &&
      toolbar &&
      drawing &&
      drawing.getBoundingClientRect().bottom - toolbar.getBoundingClientRect().top > window.innerHeight
    ) {
      drawing.focus({ preventScroll: true });
      drawing.scrollIntoView?.({ block: "start", inline: "nearest" });
      return;
    }
    entry?.focus({ preventScroll: true });
    toolbar?.scrollIntoView?.({ block: "start", inline: "nearest" });
  }

  function returnToGraph() {
    setDrawerOpen(false);
    focusGraph();
  }
  const [activeSccRun, setActiveSccRun] = useState<SccRunResponse | null>(null);
  const [completedSccRun, setCompletedSccRun] = useState<SccRunResponse | null>(null);
  const [sccError, setSccError] = useState<string | null>(null);
  const [selectedComponentIndexes, setSelectedComponentIndexes] = useState<ReadonlySet<number>>(
    new Set(),
  );
  const [pendingSccRecovery, setPendingSccRecovery] = useState(() => readSccRecovery(topology));
  const [pendingCycleRecovery, setPendingCycleRecovery] = useState(() => {
    if (pendingSccRecovery) {
      clearCycleRecovery();
      return null;
    }
    return readCycleRecovery(topology);
  });
  const [routingRecovery] = useState(() => {
    if (pendingSccRecovery || pendingCycleRecovery || !access.capabilities.runGraphOperations) {
      clearRoutingRecovery();
      return null;
    }
    return readRoutingRecovery(topology);
  });
  const [quorumRecovery] = useState(() => {
    if (pendingSccRecovery || pendingCycleRecovery || routingRecovery || !access.capabilities.runGraphOperations) {
      clearQuorumRecovery();
      return null;
    }
    return readQuorumRecovery(topology);
  });
  const [policyCheckRecovery] = useState(() => {
    if (pendingSccRecovery || pendingCycleRecovery || routingRecovery || quorumRecovery || !access.capabilities.runGraphOperations) {
      clearPolicyCheckRecovery();
      return null;
    }
    return readPolicyCheckRecovery(topology);
  });
  const [policyQueueId, setPolicyQueueId] = useState<string | null>(policyCheckRecovery?.queueNodeId ?? null);
  const [failedBrokerNodes, setFailedBrokerNodes] = useState<ReadonlyArray<string>>(quorumRecovery?.failedNodes ?? []);
  const [routingSelection, setRoutingSelection] = useState<RoutingSelection>(() =>
    routingRecovery && "selection" in routingRecovery ? routingRecovery.selection : EMPTY_ROUTING_SELECTION,
  );
  const [coverageKey, setCoverageKey] = useState<string | null>(() =>
    routingRecovery && "routingKey" in routingRecovery ? routingRecovery.routingKey : null,
  );
  const [coverageFilters, setCoverageFilters] = useState<RoutingCoverageFilters>({
    search: "", vhost: null, status: null, offset: 0,
  });
  const [deadLetterOffset, setDeadLetterOffset] = useState(0);
  const [routingBatch, setRoutingBatch] = useState<RoutingBatchDraft>(() => {
    const recovered = routingRecovery && "checks" in routingRecovery ? routingRecovery.checks : null;
    const checks = recovered ? recovered.map(routingCheckDraft) : [routingCheckDraft()];
    return { enabled: recovered !== null, checks, activeId: checks[0].id };
  });
  const [startingScc, setStartingScc] = useState(false);
  const [recoveringScc, setRecoveringScc] = useState(pendingSccRecovery !== null);
  const [cycleMode, setCycleMode] = useState<CycleSearchMode>(
    pendingCycleRecovery?.operation ?? "structural_cycles",
  );
  const [cycleMaxCycles, setCycleMaxCycles] = useState(() =>
    String(pendingCycleRecovery?.operation === "structural_cycles" ? pendingCycleRecovery.maxCycles : 20),
  );
  const [candidateMaxCycles, setCandidateMaxCycles] = useState(() =>
    String(pendingCycleRecovery?.operation === "message_loop_candidates" ? pendingCycleRecovery.maxCycles : 20),
  );
  const [activeCycleRun, setActiveCycleRun] = useState<CycleRunResponse | null>(null);
  const [completedCycleRun, setCompletedCycleRun] = useState<CycleRunResponse | null>(null);
  const [cycleError, setCycleError] = useState<string | null>(null);
  const [cyclePageResult, setCyclePageResult] = useState<CyclePageResult | null>(null);
  const [cycleOffset, setCycleOffset] = useState(0);
  const [cycleSort, setCycleSort] = useState<CycleSort>("sdk");
  const [cycleMinLength, setCycleMinLength] = useState("");
  const [cycleMaxLength, setCycleMaxLength] = useState("");
  const [selectedCycleDetail, setSelectedCycleDetail] = useState<CycleDetail | null>(null);
  const [cycleDetailLoading, setCycleDetailLoading] = useState(false);
  const [cycleDetailError, setCycleDetailError] = useState<string | null>(null);
  const [startingCycle, setStartingCycle] = useState(false);
  const [recoveringCycle, setRecoveringCycle] = useState(pendingCycleRecovery !== null);
  const [sccRequestPaused, setSccRequestPaused] = useState(false);
  const [cycleRequestPaused, setCycleRequestPaused] = useState(false);
  const [cancellationPending, setCancellationPending] = useState<string | null>(null);
  const activeIdempotencyKey = useRef<string | null>(null);
  const activeCycleOptions = useRef<Pick<ActiveCycleRunRecovery, "maxCycles" | "includeAllCrossVhost">>({
    maxCycles: 20,
  });
  const cancellingRunId = useRef<string | null>(null);
  const cycleDetailGeneration = useRef(0);
  const currentCycleResultId = useRef<string | null>(null);
  const unavailableCycleRunId = useRef<string | null>(null);
  const requestLifetime = useRef(0);
  const operationRequests = useRef(new Set<AbortController>());
  // Layout cleanup runs synchronously at teardown, before any late promise
  // can write recovery state. StrictMode's setup/cleanup/setup gets a new epoch.
  useLayoutEffect(() => {
    requestLifetime.current += 1;
    const requests = operationRequests.current;
    return () => {
      requestLifetime.current += 1;
      cycleDetailGeneration.current += 1;
      for (const controller of requests) controller.abort();
      requests.clear();
    };
  }, [topology.source, topology.analysisId, topology.snapshotRevision]);
  const isRequestCurrent = useCallback(
    (lifetime: number) => lifetime === requestLifetime.current && (isWorkspaceCurrent?.() ?? true),
    [isWorkspaceCurrent],
  );
  const requestOperation = useCallback(
    <T,>(
      request: () => Promise<T>,
      lifetime: number,
      onRetry: () => void,
      current: () => boolean = () => true,
      controller: AbortController = new AbortController(),
    ) => {
      operationRequests.current.add(controller);
      return retryOperationRequest(
        request,
        controller.signal,
        () => isRequestCurrent(lifetime) && current(),
        onRetry,
      ).finally(() => operationRequests.current.delete(controller));
    },
    [isRequestCurrent],
  );
  const parsedMaxCycles = nonNegativeInteger(cycleMaxCycles);
  const cycleMaxCyclesError =
    parsedMaxCycles === null ? "Enter a whole number of 0 or more for the single-vhost cycle limit." : null;
  const parsedCandidateMaxCycles = nonNegativeInteger(candidateMaxCycles);
  const candidateMode = cycleMode === "message_loop_candidates";
  const parsedMinLength = optionalPositiveInteger(cycleMinLength);
  const parsedMaxLength = optionalPositiveInteger(cycleMaxLength);
  const cycleLengthError =
    parsedMinLength === null || parsedMaxLength === null
      ? "Cycle lengths must be positive integers."
      : parsedMinLength !== undefined &&
          parsedMaxLength !== undefined &&
          parsedMaxLength < parsedMinLength
        ? "Maximum length must be at least minimum length."
        : null;
  // A response belongs to one exact query. Changing filters immediately derives
  // a loading/validation state instead of resetting several states in an effect.
  const cyclePageRequestKey = JSON.stringify([
    completedCycleRun?.runId,
    topology.snapshotRevision,
    cycleOffset,
    cycleSort,
    parsedMinLength,
    parsedMaxLength,
  ]);
  const currentPageResult =
    cyclePageResult?.requestKey === cyclePageRequestKey ? cyclePageResult : null;
  const retainedPage =
    cyclePageResult?.page?.runId === completedCycleRun?.runId
      ? (cyclePageResult?.page ?? null)
      : null;
  const cyclePage = cycleLengthError
    ? null
    : currentPageResult
      ? currentPageResult.page
      : retainedPage;
  const cyclePageLoading =
    Boolean(completedCycleRun?.result) && !cycleLengthError && !currentPageResult;
  const cyclePageError = completedCycleRun?.result
    ? (cycleLengthError ?? currentPageResult?.error ?? null)
    : null;

  const requestErrorMessage = useCallback(
    (error: unknown, fallback: string): string => {
      if (!(error instanceof ApiError)) return fallback;
      if (isSnapshotRevisionMismatch(error)) {
        onSnapshotUnavailable?.("changed");
        return "The selected snapshot changed. Refreshing the current analysis…";
      }
      if (error.status === 404) {
        onSnapshotUnavailable?.("missing");
        return "The analysis or retained result is no longer available.";
      }
      return error.message || fallback;
    },
    [onSnapshotUnavailable],
  );
  const routing = useRoutingRun(topology, routingRecovery, isWorkspaceCurrent, requestErrorMessage);
  const quorum = useQuorumRun(topology, quorumRecovery, isWorkspaceCurrent, requestErrorMessage);
  const policyCheck = usePolicyCheckRun(topology, policyCheckRecovery, isWorkspaceCurrent, requestErrorMessage);
  const tracePending = tracePendingRoot !== null;
  const computeRunActive =
    tracePending || findingsPending || queueLimitsPending || policyInventoryPending ||
    declarationCompatibilityPending ||
    routing.active || quorum.active || policyCheck.active ||
    pendingSccRecovery !== null ||
    pendingCycleRecovery !== null ||
    startingScc ||
    recoveringScc ||
    activeSccRun !== null ||
    startingCycle ||
    recoveringCycle ||
    activeCycleRun !== null;

  function startDeadLetterCoverage() {
    setDeadLetterOffset(0);
    routing.start({ deadLetterCoverage: true });
  }

  const canOpenOperationReport = drawerOpen && access.capabilities.runGraphOperations && !computeRunActive;
  useReportOnOpen(canOpenOperationReport && drawerTab === DEAD_LETTER_TAB && !routing.deadLetter.statusText,
    startDeadLetterCoverage);
  useReportOnOpen(canOpenOperationReport && drawerTab === QUORUM_TAB && !quorum.statusText,
    () => quorum.start([]));

  const settleUnavailableCycleResult = useCallback(
    (run: CycleRunResponse, error: ApiError) => {
      if (currentCycleResultId.current !== run.runId) return;
      // Invalidate pending page/detail callbacks before React commits the reset.
      currentCycleResultId.current = null;
      unavailableCycleRunId.current = run.runId;
      cycleDetailGeneration.current += 1;
      setCompletedCycleRun(null);
      setCyclePageResult(null);
      setCycleOffset(0);
      setSelectedCycleDetail(null);
      setCycleDetailLoading(false);
      setCycleDetailError(null);
      setSelection(null);
      if (readStoredCycleRecovery()?.runId === run.runId) clearCycleRecovery(run);
      setCycleError(requestErrorMessage(error, "Cycle results are no longer available."));
    },
    [requestErrorMessage],
  );

  const clearTrace = useCallback(() => {
    traceRequest.current?.abort();
    traceRequest.current = null;
    setTrace(null);
    setTracePendingRoot(null);
    setTraceError(null);
    setExpandedInputs((current) => current.size > 0 ? new Set() : current);
    setResourceFocus((current) => current?.kind === "trace" ? null : current);
    setDrawerTab((current) => current === "Trace" ? "Inspection" : current);
  }, []);

  async function applyTrace(root: TopologyNode, direction: TraceDirection, maxHops: number | null) {
    const lifetime = requestLifetime.current;
    if (computeRunActive || traceRequest.current || !isRequestCurrent(lifetime) || !topology.traceSupported) {
      return;
    }
    const rootNodeId = root.id;
    const controller = new AbortController();
    traceRequest.current = controller;
    operationRequests.current.add(controller);
    setTracePendingRoot(rootNodeId);
    setTraceError(null);

    try {
      const result = await fetchTopologyTrace(
        topology, rootNodeId, direction, maxHops, controller.signal,
      );
      if (controller.signal.aborted || !isRequestCurrent(lifetime)) return;
      if (
        result.snapshotRevision !== topology.snapshotRevision || result.rootNodeId !== rootNodeId ||
        result.direction !== direction || result.maxHops !== maxHops
      ) {
        setTraceError({
          root,
          message: "The trace response did not match the requested resource and depth.",
        });
        return;
      }
      if (trace?.rootNodeId !== rootNodeId || trace.direction !== direction) {
        setExpandedInputs((current) => current.size > 0 ? new Set() : current);
      }
      setResourceFocus(null);
      setSearchCentering("outside-trace");
      setTrace(result);
    } catch (error) {
      if (!controller.signal.aborted && isRequestCurrent(lifetime)) {
        setTraceError({ root, message: requestErrorMessage(error, "Try again.") });
      }
    } finally {
      operationRequests.current.delete(controller);
      if (traceRequest.current === controller && isRequestCurrent(lifetime)) {
        traceRequest.current = null;
        setTracePendingRoot(null);
      }
    }
  }

  const explorationTopology = useMemo(
    () => deriveVisibleTopology(topology, selectedVhosts, visibleKinds, hideDefaultExchanges),
    [hideDefaultExchanges, selectedVhosts, topology, visibleKinds],
  );
  const sccComponents = useMemo(() => completedSccRun?.result?.components ?? [], [completedSccRun]);
  const sccFocusActive = selectedComponentIndexes.size > 0;
  const cycleFocusActive = selectedCycleDetail !== null;
  const traceTopology = useMemo(
    () => trace && deriveTraceVisibleTopology(topology, trace, expandedInputs),
    [expandedInputs, topology, trace],
  );
  const visibleTopology = useMemo(
    () =>
      traceTopology ??
      (selectedCycleDetail
        ? deriveCycleVisibleTopology(topology, selectedCycleDetail)
        : sccFocusActive
          ? deriveSccVisibleTopology(topology, sccComponents, selectedComponentIndexes)
          : explorationTopology),
    [
      explorationTopology,
      sccComponents,
      sccFocusActive,
      selectedComponentIndexes,
      selectedCycleDetail,
      topology,
      traceTopology,
    ],
  );
  const visibleNodeIds = useMemo(
    () => new Set(visibleTopology.nodes.map(({ id }) => id)),
    [visibleTopology.nodes],
  );
  const nodesById = useMemo(
    () => new Map(topology.nodes.map((node) => [node.id, node])),
    [topology.nodes],
  );
  const edgesById = useMemo(
    () => new Map(topology.edges.map((edge) => [edge.id, edge])),
    [topology.edges],
  );
  const visibleEdgeIds = useMemo(
    () => new Set(visibleTopology.edges.map(({ id }) => id)),
    [visibleTopology.edges],
  );
  const selectionStillVisible =
    selection === null ||
    (selection.kind === "node"
      ? visibleNodeIds.has(selection.id)
      : visibleEdgeIds.has(selection.id));
  if (!selectionStillVisible) {
    // Adjust this component's state before committing children, so hidden
    // details cannot flash or reappear when a visibility filter is cleared.
    setSelection(null);
  }
  const visibleComponentByNode = useMemo(
    () =>
      cycleFocusActive || trace
        ? new Map<string, number>()
        : componentIndexByNode(sccComponents, selectedComponentIndexes),
    [cycleFocusActive, sccComponents, selectedComponentIndexes, trace],
  );
  const visibleCycleSteps = useMemo(
    () => cycleSteps(trace ? null : selectedCycleDetail),
    [selectedCycleDetail, trace],
  );
  const traceLabels = useMemo(() => traceBoundaryLabels(trace), [trace]);
  const traceEdgeIds = useMemo(() => new Set(trace?.edgeIds), [trace]);
  const explorationNodeIds = useMemo(
    () => new Set(explorationTopology.nodes.map((node) => node.id)),
    [explorationTopology.nodes],
  );
  const revealedNodes = visibleTopology.nodes.filter((node) => !explorationNodeIds.has(node.id));
  const overriddenFilters = [
    revealedNodes.some((node) => !selectedVhosts.has(node.data.vhost)) ? "vhost scope" : null,
    revealedNodes.some((node) => !visibleKinds.has(node.data.kind)) ? "resource visibility" : null,
    revealedNodes.some(
      (node) => hideDefaultExchanges && node.data.kind === "exchange" && node.data.isDefault,
    )
      ? "Hide default exchanges"
      : null,
  ].filter(Boolean);
  const traceDepthLabel = trace?.maxHops == null
    ? "All hops"
    : `${trace.maxHops} ${trace.maxHops === 1 ? "hop" : "hops"}`;
  const graphMode = trace
    ? `Trace · ${TRACE_DIRECTION_LABELS[trace.direction]} · ${traceDepthLabel}`
    : selectedCycleDetail
      ? `Cycle ${selectedCycleDetail.cycleIndex + 1} focus`
      : sccFocusActive
        ? `Component focus: ${[...selectedComponentIndexes]
            .sort((a, b) => a - b)
            .map((index) => `Cyclic component ${index + 1}`)
            .join(", ")}`
        : "Exploration view";
  const searchMatchIds = useMemo(
    () => findResourceMatches(visibleTopology.nodes, searchQuery),
    [searchQuery, visibleTopology.nodes],
  );
  const searchMatches = useMemo(
    () => visibleTopology.nodes.filter((node) => searchMatchIds.has(node.id)),
    [searchMatchIds, visibleTopology.nodes],
  );
  const focusableNodeIds = resourceFocus?.kind === "search" ? searchMatchIds : visibleNodeIds;
  if (resourceFocus && !focusableNodeIds.has(resourceFocus.id)) {
    setResourceFocus(null);
  }
  const selectedNode =
    selection?.kind === "node"
      ? nodesById.get(selection.id)
      : undefined;
  const traceRootId = trace?.rootNodeId ?? tracePendingRoot ?? selectedNode?.id;
  const traceRootNode = traceRootId ? nodesById.get(traceRootId) : undefined;
  const traceRoot = topology.traceSupported && !traceRootNode?.data.isMissing
    ? traceRootNode
    : undefined;
  const selectedInputsExpanded = Boolean(selectedNode && expandedInputs.has(selectedNode.id));
  const canExpandSelectedInputs = Boolean(
    trace && selectedNode &&
      (selectedInputsExpanded || topology.edges.some(
        (edge) => edge.target === selectedNode.id && !traceEdgeIds.has(edge.id),
      )),
  );
  const inspectionLabel = selectedNode
    ? `${selectedNode.data.kind} ${selectedNode.data.name || "(default exchange)"}, vhost ${selectedNode.data.vhost}`
    : selection?.kind === "edge"
      ? `relationship ${selection.id}`
      : null;
  const currentSccStatusText = sccStatusText(
    startingScc,
    recoveringScc,
    activeSccRun,
    sccError,
    completedSccRun,
  );
  const currentCycleRunStatusText = cycleRunStatusText(
    cycleMode,
    startingCycle,
    recoveringCycle,
    activeCycleRun,
    cycleError,
    completedCycleRun,
  );
  const currentCyclePageStatusText = cyclePageStatusText(
    cyclePageLoading,
    cyclePageError,
    cyclePage,
  );
  const currentCycleDetailStatusText = cycleDetailStatusText(cycleDetailLoading, cycleDetailError);
  const cancellableCycleRunId = activeCycleRun?.runId ?? pendingCycleRecovery?.runId;
  const cycleCancelling = Boolean(cancellationPending && cancellationPending === cancellableCycleRunId);
  const canRetryCycle = cycleRequestPaused && !cancellationPending;

  function retryCycle() {
    setCycleError(null);
    setCycleRequestPaused(false);
    if (pendingCycleRecovery) setRecoveringCycle(true);
  }

  const applySccRun = useCallback(
    (run: SccRunResponse) => {
      if (
        run.source !== topology.source ||
        run.analysisId !== topology.analysisId ||
        run.snapshotRevision !== topology.snapshotRevision
      ) {
        return;
      }
      setPendingSccRecovery(null);
      setRecoveringScc(false);
      setSccRequestPaused(false);
      setSccError(null);
      if (isActiveRunStatus(run.status)) {
        setStartingScc(false);
        setActiveSccRun(
          cancellingRunId.current === run.runId ? { ...run, status: "cancelling" } : run,
        );
        const idempotencyKey = activeIdempotencyKey.current;
        if (idempotencyKey) {
          writeSccRecovery({
            operation: "cyclic_scc",
            source: topology.source,
            analysisId: topology.analysisId,
            snapshotRevision: topology.snapshotRevision,
            idempotencyKey,
            runId: run.runId,
          });
        }
        return;
      }
      setActiveSccRun(null);
      setStartingScc(false);
      cancellingRunId.current = null;
      setCancellationPending(null);
      clearSccRecovery(run);
      activeIdempotencyKey.current = null;
      if (run.status === "succeeded") {
        setSelectedComponentIndexes(new Set());
        setCompletedSccRun(run);
        setSccError(null);
      } else if (run.status === "cancelled") {
        setSccError("Cyclic-component analysis cancelled.");
      } else {
        setSccError(run.error?.message ?? "Cyclic-component analysis failed.");
      }
    },
    [topology],
  );

  const applyCycleRun = useCallback(
    (run: CycleRunResponse) => {
      if (
        run.runId === unavailableCycleRunId.current ||
        run.source !== topology.source ||
        run.analysisId !== topology.analysisId ||
        run.snapshotRevision !== topology.snapshotRevision
      ) {
        return;
      }
      setPendingCycleRecovery(null);
      setRecoveringCycle(false);
      setCycleRequestPaused(false);
      setCycleError(null);
      if (isActiveRunStatus(run.status)) {
        setStartingCycle(false);
        setActiveCycleRun(
          cancellingRunId.current === run.runId ? { ...run, status: "cancelling" } : run,
        );
        const idempotencyKey = activeIdempotencyKey.current;
        if (idempotencyKey) {
          writeCycleRecovery({
            operation: run.operation,
            source: topology.source,
            analysisId: topology.analysisId,
            snapshotRevision: topology.snapshotRevision,
            ...activeCycleOptions.current,
            idempotencyKey,
            runId: run.runId,
          });
        }
        return;
      }
      setActiveCycleRun(null);
      setStartingCycle(false);
      cancellingRunId.current = null;
      setCancellationPending(null);
      clearCycleRecovery(run);
      activeIdempotencyKey.current = null;
      if (run.status === "succeeded") {
        currentCycleResultId.current = run.runId;
        cycleDetailGeneration.current += 1;
        setCompletedCycleRun(run);
        setCycleOffset(0);
        if (run.result?.crossVhostCount !== undefined) {
          setCycleSort("sdk");
          setCycleMinLength("");
          setCycleMaxLength("");
        }
        setCyclePageResult(null);
        setSelectedCycleDetail(null);
        setCycleDetailLoading(false);
        setCycleDetailError(null);
        setCycleError(null);
      } else if (run.status === "cancelled") {
        setCycleError(run.operation === "message_loop_candidates"
          ? "Message-loop candidate search cancelled."
          : "Structural-cycle analysis cancelled.");
      } else {
        setCycleError(run.error?.message ?? "Cycle search failed.");
      }
    },
    [topology],
  );

  useEffect(() => {
    onActiveRunChange?.(computeRunActive);
    return () => onActiveRunChange?.(false);
  }, [computeRunActive, onActiveRunChange]);

  useEffect(() => {
    const recovery = pendingSccRecovery;
    if (!recovery || sccRequestPaused) {
      return;
    }
    let current = true;
    const controller = new AbortController();
    const lifetime = requestLifetime.current;
    activeIdempotencyKey.current = recovery.idempotencyKey;
    const recover = () =>
      recovery.runId
        ? fetchSccRun(recovery.runId, topology.snapshotRevision)
        : startSccRun(
            topology.source,
            topology.analysisId,
            topology.snapshotRevision,
            recovery.idempotencyKey,
          );
    void requestOperation(
      recover,
      lifetime,
      () => setSccError("Cyclic-component recovery is temporarily unavailable. Retrying…"),
      () => current,
      controller,
    )
      .then((run) => {
        if (current && isRequestCurrent(lifetime)) {
          setRecoveringScc(false);
          setPendingSccRecovery(null);
          applySccRun(run);
        }
      })
      .catch((error: unknown) => {
        if (current && isRequestCurrent(lifetime)) {
          setRecoveringScc(false);
          setStartingScc(false);
          if (operationRecoveryInvalid(error, recovery.runId === null)) {
            cancellingRunId.current = null;
            setCancellationPending(null);
            clearSccRecovery();
            setPendingSccRecovery(null);
            activeIdempotencyKey.current = null;
          } else {
            setSccRequestPaused(true);
          }
          setSccError(
            requestErrorMessage(
              error,
              "The active cyclic-component analysis could not be recovered.",
            ),
          );
        }
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [
    applySccRun,
    pendingSccRecovery,
    sccRequestPaused,
    requestOperation,
    isRequestCurrent,
    requestErrorMessage,
    topology,
  ]);

  useEffect(() => {
    if (!activeSccRun || sccRequestPaused || !isActiveRunStatus(activeSccRun.status)) {
      return;
    }
    let current = true;
    const controller = new AbortController();
    const lifetime = requestLifetime.current;
    const timeout = window.setTimeout(() => {
      void requestOperation(
        () => fetchSccRun(activeSccRun.runId, topology.snapshotRevision),
        lifetime,
        () => setSccError("Cyclic-component status is temporarily unavailable. Retrying…"),
        () => current,
        controller,
      )
        .then((run) => {
          if (current && isRequestCurrent(lifetime)) {
            applySccRun(run);
          }
        })
        .catch((error: unknown) => {
          if (current && isRequestCurrent(lifetime)) {
            if (operationRecoveryInvalid(error)) {
              clearSccRecovery(activeSccRun);
              activeIdempotencyKey.current = null;
              setActiveSccRun(null);
              cancellingRunId.current = null;
              setCancellationPending(null);
            } else {
              setSccRequestPaused(true);
            }
            setSccError(
              requestErrorMessage(error, "Cyclic-component polling stopped unexpectedly."),
            );
          }
        });
    }, RUN_POLL_INTERVAL_MS);
    return () => {
      current = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [
    activeSccRun,
    sccRequestPaused,
    applySccRun,
    requestOperation,
    isRequestCurrent,
    requestErrorMessage,
    topology.snapshotRevision,
  ]);

  useEffect(() => {
    const recovery = pendingCycleRecovery;
    if (!recovery || cycleRequestPaused) return;
    let current = true;
    const controller = new AbortController();
    const lifetime = requestLifetime.current;
    activeIdempotencyKey.current = recovery.idempotencyKey;
    activeCycleOptions.current = {
      maxCycles: recovery.maxCycles,
      includeAllCrossVhost: recovery.includeAllCrossVhost,
    };
    const recover = () =>
      recovery.runId
        ? fetchCycleRun(recovery.runId, topology.snapshotRevision)
            .then((run) => requireMatchingCycleRun(run, recovery.operation, recovery.runId))
        : startStoredCycleRun(recovery);
    void requestOperation(
      recover,
      lifetime,
      () => setCycleError("Cycle search recovery is temporarily unavailable. Retrying…"),
      () => current,
      controller,
    )
      .then((run) => {
        if (current && isRequestCurrent(lifetime)) {
          setRecoveringCycle(false);
          setPendingCycleRecovery(null);
          applyCycleRun(run);
        }
      })
      .catch((error: unknown) => {
        if (current && isRequestCurrent(lifetime)) {
          setRecoveringCycle(false);
          setStartingCycle(false);
          if (cycleRecoveryInvalid(error, recovery.runId === null)) {
            cancellingRunId.current = null;
            setCancellationPending(null);
            clearCycleRecovery();
            setPendingCycleRecovery(null);
            activeIdempotencyKey.current = null;
          } else {
            setCycleRequestPaused(true);
          }
          setCycleError(
            requestErrorMessage(
              error,
              "The active cycle search could not be recovered.",
            ),
          );
        }
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [
    applyCycleRun,
    pendingCycleRecovery,
    cycleRequestPaused,
    requestOperation,
    isRequestCurrent,
    requestErrorMessage,
    topology,
  ]);

  useEffect(() => {
    if (!activeCycleRun || cycleRequestPaused || !isActiveRunStatus(activeCycleRun.status)) return;
    let current = true;
    const controller = new AbortController();
    const lifetime = requestLifetime.current;
    const timeout = window.setTimeout(() => {
      void requestOperation(
        () => fetchCycleRun(activeCycleRun.runId, topology.snapshotRevision)
          .then((run) => requireMatchingCycleRun(run, activeCycleRun.operation, activeCycleRun.runId)),
        lifetime,
        () => setCycleError("Cycle search status is temporarily unavailable. Retrying…"),
        () => current,
        controller,
      )
        .then((run) => {
          if (current && isRequestCurrent(lifetime)) applyCycleRun(run);
        })
        .catch((error: unknown) => {
          if (current && isRequestCurrent(lifetime)) {
            if (cycleRecoveryInvalid(error)) {
              clearCycleRecovery(activeCycleRun);
              activeIdempotencyKey.current = null;
              setActiveCycleRun(null);
              cancellingRunId.current = null;
              setCancellationPending(null);
              unavailableCycleRunId.current = activeCycleRun.runId;
            } else {
              setCycleRequestPaused(true);
            }
            setCycleError(
              requestErrorMessage(error, "Cycle search polling stopped unexpectedly."),
            );
          }
        });
    }, RUN_POLL_INTERVAL_MS);
    return () => {
      current = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [
    activeCycleRun,
    cycleRequestPaused,
    applyCycleRun,
    requestOperation,
    isRequestCurrent,
    requestErrorMessage,
    topology.snapshotRevision,
  ]);

  const runScc = useCallback(() => {
    const lifetime = requestLifetime.current;
    if (computeRunActive || !isRequestCurrent(lifetime)) {
      return;
    }
    const idempotencyKey = browserUuid();
    activeIdempotencyKey.current = idempotencyKey;
    setStartingScc(true);
    setDrawerTab("Components");
    setSccError(null);
    const recovery = {
      operation: "cyclic_scc",
      source: topology.source,
      analysisId: topology.analysisId,
      snapshotRevision: topology.snapshotRevision,
      idempotencyKey,
      runId: null,
    } as const;
    writeSccRecovery(recovery);
    void requestOperation(
      () =>
        startSccRun(
          topology.source,
          topology.analysisId,
          topology.snapshotRevision,
          idempotencyKey,
        ).then((run) => {
          if (isRequestCurrent(lifetime)) applySccRun(run);
          return run;
        }),
      lifetime,
      () => setSccError("Analysis admission is uncertain. Retrying the same request…"),
    ).catch((error: unknown) => {
      if (!isRequestCurrent(lifetime)) return;
      setStartingScc(false);
      if (operationRecoveryInvalid(error, true)) {
        clearSccRecovery();
        activeIdempotencyKey.current = null;
      } else {
        setPendingSccRecovery(recovery);
        setSccRequestPaused(true);
      }
      setSccError(requestErrorMessage(error, "Cyclic-component analysis could not be started."));
    });
  }, [
    applySccRun,
    computeRunActive,
    requestOperation,
    isRequestCurrent,
    requestErrorMessage,
    topology,
  ]);

  const stopScc = useCallback(() => {
    const lifetime = requestLifetime.current;
    const runId = activeSccRun?.runId ?? pendingSccRecovery?.runId;
    if (!runId || !isRequestCurrent(lifetime)) {
      return;
    }
    cancellingRunId.current = runId;
    setCancellationPending(runId);
    if (activeSccRun) setActiveSccRun({ ...activeSccRun, status: "cancelling" });
    void requestOperation(
      () => cancelSccRun(runId, topology.snapshotRevision),
      lifetime,
      () => setSccError("Cancellation is temporarily unavailable. Retrying…"),
      () => cancellingRunId.current === runId,
    )
      .then((run) => {
        if (isRequestCurrent(lifetime) && cancellingRunId.current === runId) {
          applySccRun(run);
        }
      })
      .catch((error: unknown) => {
        if (!isRequestCurrent(lifetime) || cancellingRunId.current !== runId) return;
        cancellingRunId.current = null;
        setCancellationPending(null);
        if (operationRecoveryInvalid(error)) {
          setActiveSccRun(null);
          setPendingSccRecovery(null);
          setRecoveringScc(false);
          clearSccRecovery();
          activeIdempotencyKey.current = null;
        } else {
          setActiveSccRun(activeSccRun);
        }
        setSccError(
          requestErrorMessage(error, "Cyclic-component analysis could not be cancelled."),
        );
      });
  }, [
    activeSccRun,
    pendingSccRecovery,
    applySccRun,
    requestOperation,
    isRequestCurrent,
    requestErrorMessage,
    topology.snapshotRevision,
  ]);

  function changeCycleMode(mode: CycleSearchMode) {
    if (computeRunActive || mode === cycleMode) return;
    setCycleMode(mode);
    currentCycleResultId.current = null;
    setCompletedCycleRun(null);
    setCyclePageResult(null);
    setCycleOffset(0);
    setCycleSort("sdk");
    setCycleMinLength("");
    setCycleMaxLength("");
    setCycleError(null);
    clearCycleFocus();
  }

  function runCycle(mode: CycleSearchMode) {
    const lifetime = requestLifetime.current;
    const maxCycles = mode === "structural_cycles" ? parsedMaxCycles : parsedCandidateMaxCycles;
    if (computeRunActive || maxCycles === null || !isRequestCurrent(lifetime)) return;
    changeCycleMode(mode);
    const idempotencyKey = browserUuid();
    activeIdempotencyKey.current = idempotencyKey;
    activeCycleOptions.current = {
      maxCycles,
      includeAllCrossVhost: mode === "structural_cycles" ? true : undefined,
    };
    setStartingCycle(true);
    setDrawerTab("Cycles");
    setCycleError(null);
    const recovery: ActiveCycleRunRecovery = {
      operation: mode,
      source: topology.source,
      analysisId: topology.analysisId,
      snapshotRevision: topology.snapshotRevision,
      ...activeCycleOptions.current,
      idempotencyKey,
      runId: null,
    };
    writeCycleRecovery(recovery);
    void requestOperation(
      () =>
        startStoredCycleRun(recovery).then((run) => {
          if (isRequestCurrent(lifetime)) applyCycleRun(run);
          return run;
        }),
      lifetime,
      () => setCycleError("Analysis admission is uncertain. Retrying the same request…"),
    ).catch((error: unknown) => {
      if (!isRequestCurrent(lifetime)) return;
      setStartingCycle(false);
      if (cycleRecoveryInvalid(error, true)) {
        clearCycleRecovery();
        activeIdempotencyKey.current = null;
      } else {
        setPendingCycleRecovery(recovery);
        setCycleRequestPaused(true);
      }
      setCycleError(requestErrorMessage(error, "Cycle search could not be started."));
    });
  }

  const stopCycle = useCallback(() => {
    const lifetime = requestLifetime.current;
    const currentRun = activeCycleRun ?? pendingCycleRecovery;
    const runId = currentRun?.runId;
    if (!runId || !isRequestCurrent(lifetime)) return;
    cancellingRunId.current = runId;
    setCancellationPending(runId);
    if (activeCycleRun) setActiveCycleRun({ ...activeCycleRun, status: "cancelling" });
    void requestOperation(
      () => cancelCycleRun(runId, topology.snapshotRevision)
        .then((run) => requireMatchingCycleRun(run, currentRun.operation, runId)),
      lifetime,
      () => setCycleError("Cancellation is temporarily unavailable. Retrying…"),
      () => cancellingRunId.current === runId,
    )
      .then((run) => {
        if (isRequestCurrent(lifetime) && cancellingRunId.current === runId) {
          applyCycleRun(run);
        }
      })
      .catch((error: unknown) => {
        if (!isRequestCurrent(lifetime) || cancellingRunId.current !== runId) return;
        cancellingRunId.current = null;
        setCancellationPending(null);
        if (cycleRecoveryInvalid(error)) {
          unavailableCycleRunId.current = runId;
          setActiveCycleRun(null);
          setPendingCycleRecovery(null);
          setRecoveringCycle(false);
          clearCycleRecovery();
          activeIdempotencyKey.current = null;
        } else {
          setActiveCycleRun(activeCycleRun);
        }
        setCycleError(
          requestErrorMessage(error, "Cycle search could not be cancelled."),
        );
      });
  }, [
    activeCycleRun,
    pendingCycleRecovery,
    applyCycleRun,
    requestOperation,
    isRequestCurrent,
    requestErrorMessage,
    topology.snapshotRevision,
  ]);

  useEffect(() => {
    const run = completedCycleRun;
    if (!run?.result || cycleLengthError) return;
    let current = true;
    const lifetime = requestLifetime.current;
    void fetchCyclePage(run.runId, topology.snapshotRevision, {
      offset: cycleOffset,
      limit: 50,
      sort: cycleSort,
      minLength: parsedMinLength ?? undefined,
      maxLength: parsedMaxLength ?? undefined,
    })
      .then((page) => {
        if (
          current &&
          isRequestCurrent(lifetime) &&
          currentCycleResultId.current === run.runId &&
          unavailableCycleRunId.current !== run.runId &&
          page.runId === run.runId &&
          page.snapshotRevision === topology.snapshotRevision
        ) {
          setCyclePageResult({ requestKey: cyclePageRequestKey, page, error: null });
        }
      })
      .catch((error: unknown) => {
        if (
          current &&
          isRequestCurrent(lifetime) &&
          currentCycleResultId.current === run.runId &&
          unavailableCycleRunId.current !== run.runId
        ) {
          if (error instanceof ApiError && error.status === 404) {
            settleUnavailableCycleResult(run, error);
            return;
          }
          setCyclePageResult({
            requestKey: cyclePageRequestKey,
            page: null,
            error: requestErrorMessage(error, "Cycle summaries could not be loaded."),
          });
        }
      });
    return () => {
      current = false;
    };
  }, [
    completedCycleRun,
    cyclePageRequestKey,
    cycleLengthError,
    cycleMaxLength,
    cycleMinLength,
    cycleOffset,
    cycleSort,
    isRequestCurrent,
    parsedMaxLength,
    parsedMinLength,
    requestErrorMessage,
    settleUnavailableCycleResult,
    topology.snapshotRevision,
  ]);

  const selectCycle = useCallback(
    (cycleIndex: number) => {
      const run = completedCycleRun;
      const lifetime = requestLifetime.current;
      if (!run?.result || !isRequestCurrent(lifetime)) return;
      clearTrace();
      const generation = cycleDetailGeneration.current + 1;
      cycleDetailGeneration.current = generation;
      setCycleDetailLoading(true);
      setCycleDetailError(null);
      void fetchCycleDetail(run.runId, cycleIndex, topology.snapshotRevision)
        .then((detail) => {
          if (!isRequestCurrent(lifetime) || generation !== cycleDetailGeneration.current) return;
          if (
            detail.runId !== run.runId ||
            detail.snapshotRevision !== topology.snapshotRevision ||
            detail.cycleIndex !== cycleIndex
          ) {
            setCycleDetailLoading(false);
            setCycleDetailError("The cycle detail response did not match the selected result.");
            return;
          }
          setSelectedCycleDetail(detail);
          setCycleDetailLoading(false);
        })
        .catch((error: unknown) => {
          if (isRequestCurrent(lifetime) && generation === cycleDetailGeneration.current) {
            if (error instanceof ApiError && error.status === 404) {
              settleUnavailableCycleResult(run, error);
              return;
            }
            setCycleDetailLoading(false);
            setCycleDetailError(
              requestErrorMessage(error, "The exact cycle path could not be loaded."),
            );
          }
        });
    },
    [
      clearTrace,
      completedCycleRun,
      isRequestCurrent,
      requestErrorMessage,
      settleUnavailableCycleResult,
      topology.snapshotRevision,
    ],
  );

  function changeVhost(vhost: string, visible: boolean) {
    setSelectedVhosts((current) => {
      const next = new Set(current);
      if (visible) {
        next.add(vhost);
      } else {
        next.delete(vhost);
      }
      return next;
    });
  }

  function changeKind(kind: TopologyNodeKind, visible: boolean) {
    setVisibleKinds((current) => {
      const next = new Set(current);
      if (visible) {
        next.add(kind);
      } else {
        next.delete(kind);
      }
      return next;
    });
  }

  function clearCycleFocus() {
    cycleDetailGeneration.current += 1;
    setSelectedCycleDetail(null);
    setCycleDetailLoading(false);
    setCycleDetailError(null);
  }

  function clearCycleFocusAndShowGraph() {
    clearCycleFocus();
    focusGraph();
  }

  function clearComponentFocusAndShowGraph() {
    setSelectedComponentIndexes(new Set());
    focusGraph();
  }

  function resourceVisibility(id: string): ResourceVisibility {
    if (visibleNodeIds.has(id)) return { kind: "visible" };
    const node = nodesById.get(id);
    if (!node) return { kind: "unavailable" };
    const focus = trace ? "the active trace" : cycleFocusActive ? "cycle focus" : sccFocusActive ? "component focus" : null;
    const reasons = [];
    if (focus) reasons.push(focus);
    if (!selectedVhosts.has(node.data.vhost)) reasons.push("the vhost filter");
    if (!visibleKinds.has(node.type)) reasons.push("resource visibility");
    if (hideDefaultExchanges && node.data.kind === "exchange" && node.data.isDefault) reasons.push("Hide default exchanges");
    const reason = `Hidden by ${FILTER_LIST.format(reasons)}.`;
    return { kind: "hidden", reason: focus ? `${reason} Revealing it returns to Exploration view.` : reason };
  }

  function revealGraphNodes(nodes: ReadonlyArray<TopologyNode>) {
    if (trace) clearTrace();
    if (cycleFocusActive) clearCycleFocus();
    if (sccFocusActive) setSelectedComponentIndexes(new Set());
    for (const node of nodes) {
      if (!selectedVhosts.has(node.data.vhost)) changeVhost(node.data.vhost, true);
      if (!visibleKinds.has(node.type)) changeKind(node.type, true);
      if (node.data.kind === "exchange" && node.data.isDefault) setHideDefaultExchanges(false);
    }
  }

  function navigateToGraphResource(id: string) {
    const node = nodesById.get(id);
    if (!node) return;
    if (!visibleNodeIds.has(id)) revealGraphNodes([node]);
    setSearchCentering("paused");
    focusResultResource(id, "jump");
  }

  function edgeVisibility(id: string): ResourceVisibility {
    if (visibleEdgeIds.has(id)) return { kind: "visible" };
    if (!edgesById.has(id)) return { kind: "unavailable" };
    return {
      kind: "hidden",
      reason: "Hidden by graph filters or focus. Revealing it shows both endpoints in Exploration view.",
    };
  }

  function navigateToGraphEdge(id: string) {
    const edge = edgesById.get(id);
    const source = edge && nodesById.get(edge.source);
    const target = edge && nodesById.get(edge.target);
    if (!source || !target) return;
    if (!visibleEdgeIds.has(id)) revealGraphNodes([source, target]);
    setSearchCentering("paused");
    focusResultSelection({ kind: "edge", id }, { kind: "jump", id: source.id, relatedNodeId: target.id });
  }

  const policyQueue = policyQueueId ? nodesById.get(policyQueueId) : undefined;
  const drawerTabs = DRAWER_TABS.filter((tab) =>
    (tab !== "Trace" || trace !== null) &&
    (tab !== POLICY_CHECK_TAB || (access.capabilities.runGraphOperations && policyQueue)) &&
    ((tab !== POLICIES_TAB && tab !== COMPATIBILITY_TAB) || access.capabilities.viewTopology) &&
    ((tab !== "Routing expectation" && tab !== COVERAGE_TAB && tab !== DEAD_LETTER_TAB && tab !== FINDINGS_TAB && tab !== QUEUE_LIMITS_TAB && tab !== QUORUM_TAB) || access.capabilities.runGraphOperations),
  );
  const operationCancellation = [
    { tab: COVERAGE_TAB, run: routing.coverage, label: "Cancel exchange coverage" },
    { tab: DEAD_LETTER_TAB, run: routing.deadLetter, label: "Cancel dead-letter coverage" },
    { tab: "Routing expectation", run: routing, label: routing.isBatch ? "Cancel routing batch" : "Cancel routing check" },
    { tab: QUORUM_TAB, run: quorum, label: "Cancel quorum resilience" },
    { tab: POLICY_CHECK_TAB, run: policyCheck, label: "Cancel policy check" },
  ].find(({ tab, run }) => run.canCancel && (!drawerOpen || drawerTab !== tab));
  const emptyReason =
    !trace && !sccFocusActive && !cycleFocusActive && selectedVhosts.size === 0
      ? "No vhosts selected. Select at least one vhost to render resources."
      : visibleTopology.nodes.length === 0
        ? "No resources match the current visibility controls."
        : null;

  return (
    <>
      <nav aria-label="Workbench shortcuts" className="workbench-shortcuts">
        <button type="button" className="secondary-button" onClick={() => focusGraph(false)}>
          Skip to graph
        </button>
        <button type="button" className="secondary-button" onClick={() => openDrawer(drawerTab)}>
          Skip to results and inspection
        </button>
      </nav>
      <div className="workbench-main">
        <details
          ref={controlsDisclosureRef}
          className="controls-disclosure"
          open={controlsOpen}
          onToggle={(event) => setControlsOpen(event.currentTarget.open)}
        >
          <summary>Filters, search &amp; operations</summary>
          <ExplorerSidebar
            access={access}
            vhosts={vhosts}
            selectedVhosts={selectedVhosts}
            visibleKinds={visibleKinds}
            hideDefaultExchanges={hideDefaultExchanges}
            searchQuery={searchQuery}
            searchMatchCount={searchMatchIds.size}
            searchMatches={searchMatches}
            searchFocusId={resourceFocus?.kind === "search" ? resourceFocus.id : null}
            onSearchMatchSelect={(id) => {
              // Selecting the same match again requests another viewport move.
              setResourceFocus({ kind: "search", id });
              inspect({ kind: "node", id });
            }}
            sccStatusText={currentSccStatusText}
            cycleStatusText={currentCycleRunStatusText}
            onShowComponents={() => openDrawer("Components")}
            onShowCycles={() => openDrawer("Cycles")}
            onShowRouting={() => openDrawer("Routing expectation")}
            onShowCoverage={() => openDrawer(COVERAGE_TAB)}
            onShowDeadLetter={() => openDrawer(DEAD_LETTER_TAB)}
            onShowQuorum={() => openDrawer(QUORUM_TAB)}
            onShowQueueLimits={() => openDrawer(QUEUE_LIMITS_TAB)}
            onShowPolicies={() => openDrawer(POLICIES_TAB)}
            onShowDeclarationCompatibility={() => openDrawer(COMPATIBILITY_TAB)}
            onShowFindings={() => openDrawer(FINDINGS_TAB)}
            operationCancellation={operationCancellation && { label: operationCancellation.label, cancel: operationCancellation.run.cancel }}
            onReturnToGraph={returnToGraph}
            sccRunStatus={
              cancellationPending &&
              cancellationPending === (activeSccRun?.runId ?? pendingSccRecovery?.runId)
                ? "cancelling"
                : startingScc || recoveringScc || pendingSccRecovery
                  ? "queued"
                  : (activeSccRun?.status ?? completedSccRun?.status ?? null)
            }
            sccCanCancel={Boolean(activeSccRun?.runId ?? pendingSccRecovery?.runId)}
            sccCanRetry={sccRequestPaused && !cancellationPending}
            onRetryScc={() => {
              setSccError(null);
              setSccRequestPaused(false);
              if (pendingSccRecovery) setRecoveringScc(true);
            }}
            cycleMaxCycles={cycleMaxCycles}
            cycleMaxCyclesError={cycleMaxCyclesError}
            cycleMaxCyclesUnbounded={parsedMaxCycles === 0}
            cycleRunStatus={
              cycleCancelling
                ? "cancelling"
                : startingCycle || recoveringCycle || pendingCycleRecovery
                  ? "queued"
                  : (activeCycleRun?.status ?? completedCycleRun?.status ?? null)
            }
            candidateMode={candidateMode}
            cycleCanCancel={Boolean(cancellableCycleRunId)}
            cycleCanRetry={canRetryCycle}
            onRetryCycle={retryCycle}
            computeRunActive={computeRunActive}
            onVhostChange={changeVhost}
            onAllVhostsChange={(visible) => setSelectedVhosts(new Set(visible ? vhosts : []))}
            onKindChange={changeKind}
            onHideDefaultExchangesChange={setHideDefaultExchanges}
            onSearchQueryChange={(query) => {
              setResourceFocus(null);
              setSearchCentering("enabled");
              setSearchQuery(query);
            }}
            onStartScc={runScc}
            onCancelScc={stopScc}
            onCycleMaxCyclesChange={setCycleMaxCycles}
            onStartCycle={() => runCycle("structural_cycles")}
            onCancelCycle={stopCycle}
          />
        </details>
        <main className="canvas-region">
          <nav className="graph-toolbar" aria-label="Graph inspection and results">
            <button
              ref={graphEntryRef}
              className={inspectionLabel ? "graph-toolbar__selection" : undefined}
              type="button"
              onClick={() => openDrawer("Inspection")}
            >
              {inspectionLabel ? `View details for ${inspectionLabel}` : "Open inspection"}
            </button>
            <button type="button" onClick={() => openDrawer("Components")}>
              Components{completedSccRun?.result ? ` (${sccComponents.length})` : ""}
            </button>
            <button type="button" onClick={() => openDrawer("Cycles")}>
              Cycles{completedCycleRun?.result ? ` (${completedCycleRun.result.cycleCount})` : ""}
            </button>
            <span className="graph-keyboard-hint">Press Esc in the drawing to reach these controls.</span>
          </nav>
          <span className="visually-hidden" role="status">
            {inspectionLabel && `Selected ${inspectionLabel}. View details above the drawing.`}
          </span>
          <section className="graph-mode" aria-label="Graph presentation">
            <strong>{graphMode}</strong>
            {revealedNodes.length > 0 && (
              <p>
                {trace ? "Trace" : "Selected result"} overrides {overriddenFilters.join(", ")}: {revealedNodes.length}{" "}
                resource{revealedNodes.length === 1 ? "" : "s"} hidden by exploration settings
                {revealedNodes.length === 1 ? " is" : " are"} shown to keep the complete result.
              </p>
            )}
            {!trace && cycleFocusActive && (
              <button
                type="button"
                className="text-button"
                onClick={clearCycleFocusAndShowGraph}
              >
                Clear cycle filter
              </button>
            )}
            {!trace && !cycleFocusActive && sccFocusActive && (
              <button
                type="button"
                className="text-button"
                onClick={clearComponentFocusAndShowGraph}
              >
                Clear component filter
              </button>
            )}
          </section>
          {traceRoot && (
            <TraceControls
              root={traceRoot}
              trace={trace}
              pending={tracePending}
              disabled={computeRunActive}
              onApply={(direction, depth) => void applyTrace(traceRoot, direction, depth)}
              onClear={() => {
                clearTrace();
                focusGraph();
              }}
            />
          )}
          {topology.traceSupported && (
            <div aria-live="assertive" aria-atomic="true">
              {traceError && (
                <p className="result-warning trace-error">
                  Trace from {relationshipEndpointDescription(traceError.root)} failed. {traceError.message}
                </p>
              )}
            </div>
          )}
          <TraceSummary
            trace={trace}
            nodes={visibleTopology.nodes}
            onShowMembership={() => openDrawer("Trace")}
            onFocusResource={focusTraceResource}
          />
          <GraphLegend
            focus={trace ? "explore" : cycleFocusActive ? "cycle" : sccFocusActive ? "components" : "explore"}
          />
          <section ref={graphDrawingRef} aria-label="Topology drawing" tabIndex={-1}>
            {emptyReason ? (
              <div className="topology-canvas canvas-empty" role="status">
                <div>
                  <span aria-hidden="true">⌁</span>
                  <h2>Nothing to display</h2>
                  <p>{emptyReason}</p>
                </div>
              </div>
            ) : (
              <TopologyCanvas
                topology={visibleTopology}
                searchMatchIds={searchMatchIds}
                centerSearchMatches={searchCentering === "enabled" || (searchCentering === "outside-trace" && !trace)}
                focusedResource={resourceFocus}
                selection={selection}
                onSelectionChange={inspect}
                onExitCanvas={() => focusGraph(false)}
                resetGeneration={resetGeneration}
                componentIndexByNode={visibleComponentByNode}
                cycleStepByNode={visibleCycleSteps.nodes}
                cycleStepByEdge={visibleCycleSteps.edges}
                traceLabels={traceLabels}
              />
            )}
          </section>
          <section
            ref={drawerRef}
            className={`results-drawer${drawerOpen ? " results-drawer--open" : ""}`}
          >
            <button
              type="button"
              className="drawer-toggle"
              aria-expanded={drawerOpen}
              aria-controls="results-drawer-content"
              onClick={() => setDrawerOpen((open) => !open)}
            >
              <span>Results &amp; inspection</span>
              <span aria-hidden="true">{drawerOpen ? "⌄" : "⌃"}</span>
            </button>
            {drawerOpen && (
              <div id="results-drawer-content" className="drawer-content">
                <div
                  role="tablist"
                  aria-label="Results and inspection tabs"
                  onKeyDown={(event) => {
                    const index = drawerTabs.indexOf(drawerTab);
                    const tabCount = drawerTabs.length;
                    const next =
                      event.key === "ArrowRight"
                        ? (index + 1) % tabCount
                        : event.key === "ArrowLeft"
                          ? (index + tabCount - 1) % tabCount
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? tabCount - 1
                              : null;
                    if (next === null) return;
                    event.preventDefault();
                    openDrawer(drawerTabs[next]);
                  }}
                >
                  {drawerTabs.map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      id={`tab-${drawerTabId(tab)}`}
                      aria-selected={drawerTab === tab}
                      aria-controls={`panel-${drawerTabId(tab)}`}
                      tabIndex={drawerTab === tab ? 0 : -1}
                      onClick={() => setDrawerTab(tab)}
                    >
                      {tab}
                    </button>
                  ))}
                </div>
                <button type="button" className="text-button" onClick={returnToGraph}>
                  Return to graph
                </button>
                {trace && (
                  <div role="tabpanel" id="panel-Trace" aria-labelledby="tab-Trace" hidden={drawerTab !== "Trace"}>
                    {drawerTab === "Trace" && (
                      <TraceMembership
                        trace={trace}
                        topology={visibleTopology}
                        onFocusResource={focusTraceResource}
                      />
                    )}
                  </div>
                )}
                <div
                  role="tabpanel"
                  id="panel-Inspection"
                  aria-labelledby="tab-Inspection"
                  hidden={drawerTab !== "Inspection"}
                >
                  <DetailsPanel
                    selection={selection}
                    nodes={topology.nodes}
                    edges={topology.edges}
                    traceBoundary={selectedNode && traceLabels.get(selectedNode.id)}
                    showOtherInputs={canExpandSelectedInputs ? selectedInputsExpanded : undefined}
                    onShowOtherInputsChange={(show) => {
                      if (!selectedNode) return;
                      setExpandedInputs((current) => {
                        const next = new Set(current);
                        if (show) next.add(selectedNode.id);
                        else next.delete(selectedNode.id);
                        return next;
                      });
                    }}
                  >
                    {drawerTab === "Inspection" && access.capabilities.runGraphOperations &&
                      selectedNode?.type === "queue" && !selectedNode.data.isMissing && (
                        <button type="button" className="secondary-button"
                          disabled={policyCheck.active && policyQueueId !== selectedNode.id} onClick={() => {
                            setPolicyQueueId(selectedNode.id);
                            openDrawer(POLICY_CHECK_TAB);
                          }}>Check policy</button>
                      )}
                    {drawerTab === "Inspection" && selectedNode && selectedNode.type !== "shovel" && (
                      <DirectReferences
                        key={JSON.stringify([topology.source, topology.analysisId, topology.snapshotRevision, selectedNode.id])}
                        node={selectedNode}
                        snapshot={topology}
                        nodesById={nodesById}
                        resourceVisibility={resourceVisibility}
                        onNavigate={navigateToGraphResource}
                        requestErrorMessage={requestErrorMessage}
                        isWorkspaceCurrent={isWorkspaceCurrent}
                      />
                    )}
                  </DetailsPanel>
                </div>
                {access.capabilities.runGraphOperations && policyQueue && (
                  <div role="tabpanel" id="panel-PolicyCheck" aria-labelledby="tab-PolicyCheck" hidden={drawerTab !== POLICY_CHECK_TAB}>
                    <PolicyCheckPanel key={policyQueue.id} queue={policyQueue}
                      initialConditions={policyCheckRecovery?.queueNodeId === policyQueue.id ? policyCheckRecovery.conditions : []}
                      run={policyCheck} computeRunActive={computeRunActive} />
                  </div>
                )}
                <div
                  role="tabpanel"
                  id="panel-Components"
                  aria-labelledby="tab-Components"
                  hidden={drawerTab !== "Components"}
                >
                  <SccResults
                    canRun={access.capabilities.runGraphOperations}
                    completedRun={completedSccRun}
                    statusText={currentSccStatusText}
                    selectedComponentIndexes={selectedComponentIndexes}
                    nodes={topology.nodes}
                    onComponentChange={(componentIndex, selected) => {
                      clearTrace();
                      setSelectedComponentIndexes((current) => {
                        const next = new Set(current);
                        if (selected) {
                          next.add(componentIndex);
                        } else {
                          next.delete(componentIndex);
                        }
                        return next;
                      });
                    }}
                    onClearFocus={clearComponentFocusAndShowGraph}
                  />
                </div>
                <div
                  role="tabpanel"
                  id="panel-Cycles"
                  aria-labelledby="tab-Cycles"
                  hidden={drawerTab !== "Cycles"}
                >
                  <CycleResults
                    mode={cycleMode}
                    search={drawerTab === "Cycles" && access.capabilities.runGraphOperations ? {
                      busy: computeRunActive,
                      limit: candidateMode ? candidateMaxCycles : cycleMaxCycles,
                      limitError: candidateMode
                        ? (parsedCandidateMaxCycles === null ? "Enter a whole number of 0 or more for the candidate limit." : null)
                        : cycleMaxCyclesError,
                      unbounded: (candidateMode ? parsedCandidateMaxCycles : parsedMaxCycles) === 0,
                      cancelling: cycleCancelling,
                      onModeChange: changeCycleMode,
                      onLimitChange: candidateMode ? setCandidateMaxCycles : setCycleMaxCycles,
                      onStart: () => runCycle(cycleMode),
                      onCancel: cancellableCycleRunId ? stopCycle : undefined,
                      onRetry: canRetryCycle ? retryCycle : undefined,
                    } : null}
                    completedRun={completedCycleRun}
                    runStatusText={currentCycleRunStatusText}
                    page={cyclePage}
                    pageLoading={cyclePageLoading}
                    pageStatusText={currentCyclePageStatusText}
                    sort={cycleSort}
                    minLength={cycleMinLength}
                    maxLength={cycleMaxLength}
                    selectedDetail={selectedCycleDetail}
                    detailStatusText={currentCycleDetailStatusText}
                    nodes={topology.nodes}
                    edges={topology.edges}
                    onSortChange={(sort) => {
                      setCycleOffset(0);
                      setCycleSort(sort);
                    }}
                    onMinLengthChange={(value) => {
                      setCycleOffset(0);
                      setCycleMinLength(value);
                    }}
                    onMaxLengthChange={(value) => {
                      setCycleOffset(0);
                      setCycleMaxLength(value);
                    }}
                    onPageOffsetChange={setCycleOffset}
                    onSelectCycle={selectCycle}
                    onShowGraph={returnToGraph}
                    onClearFocus={clearCycleFocusAndShowGraph}
                  />
                </div>
                {access.capabilities.runGraphOperations && (
                  <div role="tabpanel" id="panel-Routing" aria-labelledby="tab-Routing" hidden={drawerTab !== "Routing expectation"}>
                    {drawerTab === "Routing expectation" && (
                      <RoutingPanel
                        nodes={topology.nodes}
                        selection={routingSelection}
                        onSelectionChange={setRoutingSelection}
                        batch={routingBatch}
                        onBatchChange={setRoutingBatch}
                        run={routing}
                        computeRunActive={computeRunActive}
                        destinationVisibility={resourceVisibility}
                        onNavigateDestination={navigateToGraphResource}
                      />
                    )}
                  </div>
                )}
                {access.capabilities.runGraphOperations && (
                  <div role="tabpanel" id="panel-TopologyFindings" aria-labelledby="tab-TopologyFindings" hidden={drawerTab !== FINDINGS_TAB}>
                    <TopologyFindings
                      active={drawerTab === FINDINGS_TAB}
                      key={JSON.stringify([topology.source, topology.analysisId, topology.snapshotRevision])}
                      snapshot={topology}
                      vhosts={vhosts}
                      nodesById={nodesById}
                      edgesById={edgesById}
                      computeRunActive={computeRunActive}
                      onPendingChange={setFindingsPending}
                      resourceVisibility={resourceVisibility}
                      edgeVisibility={edgeVisibility}
                      onNavigateResource={navigateToGraphResource}
                      onNavigateEdge={navigateToGraphEdge}
                      requestErrorMessage={requestErrorMessage}
                      isWorkspaceCurrent={isWorkspaceCurrent}
                    />
                  </div>
                )}
                {access.capabilities.runGraphOperations && (
                  <div role="tabpanel" id="panel-RoutingCoverage" aria-labelledby="tab-RoutingCoverage" hidden={drawerTab !== COVERAGE_TAB}>
                    {drawerTab === COVERAGE_TAB && (
                      <RoutingCoveragePanel
                        routingKey={coverageKey}
                        onKeyChange={setCoverageKey}
                        onStart={() => {
                          setCoverageFilters((filters) => ({ ...filters, offset: 0 }));
                          routing.start({ routingKey: coverageKey });
                        }}
                        run={routing.coverage}
                        computeRunActive={computeRunActive}
                        vhosts={vhosts}
                        filters={coverageFilters}
                        onFiltersChange={setCoverageFilters}
                        resourceVisibility={resourceVisibility}
                        onNavigateResource={navigateToGraphResource}
                        isWorkspaceCurrent={isWorkspaceCurrent}
                        requestErrorMessage={requestErrorMessage}
                      />
                    )}
                  </div>
                )}
                {access.capabilities.runGraphOperations && (
                  <div role="tabpanel" id="panel-DeadLetterCoverage" aria-labelledby="tab-DeadLetterCoverage" hidden={drawerTab !== DEAD_LETTER_TAB}>
                    <DeadLetterCoveragePanel
                      onStart={startDeadLetterCoverage}
                      run={routing.deadLetter}
                      computeRunActive={computeRunActive}
                      offset={deadLetterOffset}
                      onOffsetChange={setDeadLetterOffset}
                      resourceVisibility={resourceVisibility}
                      onNavigateResource={navigateToGraphResource}
                      isWorkspaceCurrent={isWorkspaceCurrent}
                      requestErrorMessage={requestErrorMessage}
                    />
                  </div>
                )}
                {access.capabilities.runGraphOperations && (
                  <div role="tabpanel" id="panel-QueueLimits" aria-labelledby="tab-QueueLimits" hidden={drawerTab !== QUEUE_LIMITS_TAB}>
                    <QueueLimitsPanel
                      active={drawerTab === QUEUE_LIMITS_TAB}
                      key={JSON.stringify([topology.source, topology.analysisId, topology.snapshotRevision])}
                      snapshot={topology}
                      computeRunActive={computeRunActive}
                      onPendingChange={setQueueLimitsPending}
                      resourceVisibility={resourceVisibility}
                      onNavigateResource={navigateToGraphResource}
                      requestErrorMessage={requestErrorMessage}
                      isWorkspaceCurrent={isWorkspaceCurrent}
                    />
                  </div>
                )}
                {access.capabilities.viewTopology && (
                  <div role="tabpanel" id="panel-PolicyInventory" aria-labelledby="tab-PolicyInventory" hidden={drawerTab !== POLICIES_TAB}>
                    <PolicyInventory
                      active={drawerTab === POLICIES_TAB}
                      key={JSON.stringify([topology.source, topology.analysisId, topology.snapshotRevision])}
                      snapshot={topology}
                      computeRunActive={computeRunActive}
                      onPendingChange={setPolicyInventoryPending}
                      resourceVisibility={resourceVisibility}
                      onNavigateResource={navigateToGraphResource}
                      requestErrorMessage={requestErrorMessage}
                      isWorkspaceCurrent={isWorkspaceCurrent}
                    />
                  </div>
                )}
                {access.capabilities.runGraphOperations && (
                  <div role="tabpanel" id="panel-QuorumResilience" aria-labelledby="tab-QuorumResilience" hidden={drawerTab !== QUORUM_TAB}>
                    <QuorumResiliencePanel
                      run={quorum}
                      computeRunActive={computeRunActive}
                      failedNodes={failedBrokerNodes}
                      onFailedNodesChange={setFailedBrokerNodes}
                      resourceVisibility={resourceVisibility}
                      onNavigateResource={navigateToGraphResource}
                      isWorkspaceCurrent={isWorkspaceCurrent}
                      requestErrorMessage={requestErrorMessage}
                    />
                  </div>
                )}
                {access.capabilities.viewTopology && (
                  <div role="tabpanel" id="panel-DeclarationCompatibility" aria-labelledby="tab-DeclarationCompatibility" hidden={drawerTab !== COMPATIBILITY_TAB}>
                    <DeclarationCompatibility
                      active={drawerTab === COMPATIBILITY_TAB}
                      key={JSON.stringify([topology.source, topology.analysisId, topology.snapshotRevision])}
                      snapshot={topology}
                      nodesById={nodesById}
                      edgesById={edgesById}
                      computeRunActive={computeRunActive}
                      onPendingChange={setDeclarationCompatibilityPending}
                      resourceVisibility={resourceVisibility}
                      edgeVisibility={edgeVisibility}
                      onNavigateResource={navigateToGraphResource}
                      onNavigateEdge={navigateToGraphEdge}
                      requestErrorMessage={requestErrorMessage}
                      isWorkspaceCurrent={isWorkspaceCurrent}
                    />
                  </div>
                )}
              </div>
            )}
          </section>
        </main>
      </div>

      {access.capabilities.runGraphOperations && (
        <>
          <p className="visually-hidden" role="status" aria-atomic="true" aria-label="Routing operation status">
            {routing.announcement}
          </p>
          <p className="visually-hidden" role="status" aria-atomic="true" aria-label="Exchange coverage operation status">
            {routing.coverage.statusText}
          </p>
          <p className="visually-hidden" role="status" aria-atomic="true" aria-label="Dead-letter coverage operation status">
            {routing.deadLetter.statusText}
          </p>
          <p className="visually-hidden" role="status" aria-atomic="true" aria-label="Quorum resilience operation status">
            {quorum.statusText}
          </p>
        </>
      )}

      <p
        className="visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label="Cyclic-component operation status"
      >
        {currentSccStatusText}
      </p>
      <p
        className="visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label={candidateMode ? "Message-loop candidate search status" : "Structural-cycle operation status"}
      >
        {currentCycleRunStatusText}
      </p>
      <p
        className="visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label="Cycle summary status"
      >
        {currentCyclePageStatusText}
      </p>
      <p
        className="visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label="Cycle detail status"
      >
        {currentCycleDetailStatusText}
      </p>
    </>
  );
}
