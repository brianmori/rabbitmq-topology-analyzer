import { browserUuid } from "../browserUuid";
import type {
  NamedRoutingSelection, RoutingExpectation, RoutingResource, RoutingSelection, RoutingUncertainty, TopologyResponse,
} from "../types/topology";

const ROUTING_RECOVERY_KEY = "rabbitmq-topology-active-routing-run";
const UNNAMED_DEFAULT_EXCHANGE_LABEL = "(unnamed default exchange)";

export const MAX_ROUTING_CHECKS = 20;
export const MAX_ROUTING_CHECK_NAME = 120;
export const EMPTY_ROUTING_SELECTION: RoutingSelection = {
  originNodeId: "", routingKey: null, expectation: "reaches_all", queueNodeIds: [],
};

export interface RoutingBatchDraft {
  enabled: boolean;
  checks: ReadonlyArray<{ id: string; selection: NamedRoutingSelection }>;
  activeId: string;
}

export function routingCheckDraft(selection = { ...EMPTY_ROUTING_SELECTION, name: "" }) {
  return { id: browserUuid(), selection };
}

export function routingExchangeLabel(name: string): string {
  if (name === "") return UNNAMED_DEFAULT_EXCHANGE_LABEL;
  // Use quotes for a literal label collision, and escape names that start with a quote.
  const normalized = name.trim().replace(/\s+/g, " ").toLowerCase();
  return normalized === UNNAMED_DEFAULT_EXCHANGE_LABEL || normalized.startsWith('"')
    ? JSON.stringify(name)
    : name;
}

export function routingResourceLabel({ kind, name, vhost }: Pick<RoutingResource, "name" | "vhost" | "kind">): string {
  return `${kind === "exchange" ? routingExchangeLabel(name) : name} · vhost ${vhost}`;
}

export function routingKeyLabel(key: string | null): string {
  if (key === null) return "Unspecified";
  return key === "" ? "Empty key" : JSON.stringify(key);
}

export const ROUTING_EXPECTATIONS: Record<RoutingExpectation, string> = {
  reaches_all: "Reaches every selected queue",
  reaches_any: "Reaches at least one selected queue",
  avoids: "Avoids every selected queue",
  only_within: "Reaches only queues in this set",
  exactly: "Reaches exactly this set",
};

export const ROUTING_OPEN_BRANCH_MESSAGE = "More destinations may be possible because a routing branch is unresolved.";

export const ROUTING_UNCERTAINTY_LABELS: Record<RoutingUncertainty, string> = {
  routing_key_not_captured: "The routing key was unspecified or a binding key was unavailable.",
  message_headers_not_captured: "Message headers are unavailable for this routing decision.",
  unsupported_routing_semantics: "The SDK could not evaluate this exchange’s routing semantics.",
  missing_resource: "The capture references a resource that is missing.",
  bindings_not_captured: "The bindings section was not captured.",
  queues_not_captured: "The queues section was not captured.",
  incomplete_binding: "The capture lacks binding details needed for this decision.",
  conflicting_routes: "The capture contains conflicting alternate routes.",
  conflicting_exchange_types: "The capture contains conflicting exchange types.",
  policy_selection_not_captured: "The capture lacks policy evidence for an alternate route.",
  exchange_arguments_not_captured: "The capture lacks exchange arguments for an alternate route.",
};

export type RoutingInput =
  | { selection: RoutingSelection }
  | { checks: ReadonlyArray<NamedRoutingSelection> }
  | { routingKey: string | null }
  | { deadLetterCoverage: true };

export type RoutingRecovery = Pick<TopologyResponse, "source" | "analysisId" | "snapshotRevision"> & RoutingInput & {
  idempotencyKey: string;
  runId: string | null;
};

export function validRoutingCheckName(name: string): boolean {
  const length = [...name.trim()].length;
  return length > 0 && length <= MAX_ROUTING_CHECK_NAME;
}

function isRoutingSelection(value: unknown): value is RoutingSelection {
  if (!value || typeof value !== "object") return false;
  const selection = value as Partial<RoutingSelection>;
  return typeof selection.originNodeId === "string" &&
    (selection.routingKey === null || typeof selection.routingKey === "string") &&
    typeof selection.expectation === "string" &&
    Object.hasOwn(ROUTING_EXPECTATIONS, selection.expectation) &&
    Array.isArray(selection.queueNodeIds) &&
    selection.queueNodeIds.every((id) => typeof id === "string");
}

function isNamedRoutingSelection(value: unknown): value is NamedRoutingSelection {
  return isRoutingSelection(value) && "name" in value &&
    typeof value.name === "string" && validRoutingCheckName(value.name);
}

export function clearRoutingRecovery(): void {
  sessionStorage.removeItem(ROUTING_RECOVERY_KEY);
}

export function readStoredRoutingRecovery(): RoutingRecovery | null {
  const encoded = sessionStorage.getItem(ROUTING_RECOVERY_KEY);
  if (!encoded) return null;
  try {
    const value = JSON.parse(encoded) as Partial<RoutingRecovery>;
    if (
      (value.source === "static" || value.source === "session") &&
      typeof value.analysisId === "string" &&
      typeof value.snapshotRevision === "string" &&
      typeof value.idempotencyKey === "string" &&
      (value.runId === null || typeof value.runId === "string") &&
      ("checks" in value
        ? Array.isArray(value.checks) && value.checks.length > 0 &&
          value.checks.length <= MAX_ROUTING_CHECKS && value.checks.every(isNamedRoutingSelection)
        : "deadLetterCoverage" in value ? value.deadLetterCoverage === true
          : "routingKey" in value ? value.routingKey === null || typeof value.routingKey === "string"
          : "selection" in value && isRoutingSelection(value.selection))
    ) return value as RoutingRecovery;
  } catch {
    // Malformed recovery records have no associated browser operation.
  }
  clearRoutingRecovery();
  return null;
}

export function matchesRoutingSnapshot(recovery: RoutingRecovery, topology: TopologyResponse): boolean {
  return recovery.source === topology.source &&
    recovery.analysisId === topology.analysisId &&
    recovery.snapshotRevision === topology.snapshotRevision;
}

export function readRoutingRecovery(topology: TopologyResponse): RoutingRecovery | null {
  const recovery = readStoredRoutingRecovery();
  if (!recovery || matchesRoutingSnapshot(recovery, topology)) return recovery;
  clearRoutingRecovery();
  return null;
}

export function writeRoutingRecovery(recovery: RoutingRecovery): void {
  sessionStorage.setItem(ROUTING_RECOVERY_KEY, JSON.stringify(recovery));
}
