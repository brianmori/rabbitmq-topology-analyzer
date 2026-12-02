import type { RoutingExpectation, RoutingResult, RoutingUncertainty, TopologyNodeKind } from "./topology";

export interface ComparisonExpectation {
  originVhost: string;
  originExchange: string;
  routingKey: string | null;
  expectation: RoutingExpectation;
  queues: ReadonlyArray<{ vhost: string; name: string }>;
}

export type ComparisonCategory = "vhosts" | "queues" | "exchanges" | "shovels"
  | "regular_policies" | "operator_policies" | "bindings" | "policy_selections";

export interface ComparisonCategorySummary {
  category: ComparisonCategory;
  count: number;
  indeterminate: boolean;
  beforeGaps: ReadonlyArray<string>;
  afterGaps: ReadonlyArray<string>;
}

export interface ComparisonRoutingOutcome {
  verdict: RoutingResult["verdict"];
  gaps: ReadonlyArray<string>;
  originStatus: RoutingResult["originStatus"] | null;
  openBranch: boolean | null;
  uncertainties: ReadonlyArray<RoutingUncertainty>;
}

export interface CaptureComparison {
  comparisonId: string;
  expiresAt: string;
  clusterIdentity: "captured" | "confirmed";
  categories: ReadonlyArray<ComparisonCategorySummary>;
  routing: { before: ComparisonRoutingOutcome; after: ComparisonRoutingOutcome } | null;
}

interface ComparisonResource {
  vhost: string;
  name: string;
  kind: TopologyNodeKind;
}

export interface SelectionObservation {
  status: "selected" | "no_selection" | "not_captured";
  policyName: string | null;
}

export type ComparisonRow =
  | {
    type: "declaration";
    change: "added" | "removed" | "attributes";
    vhost: string;
    name: string | null;
    changedFields: ReadonlyArray<string>;
    indeterminateFields: ReadonlyArray<string>;
  }
  | {
    type: "binding";
    change: "added" | "removed";
    source: ComparisonResource;
    target: ComparisonResource;
    routingKey: string | null;
  }
  | {
    type: "policy_selection";
    change: "changed" | "unavailable";
    resource: ComparisonResource;
    policyKind: "regular" | "operator";
    before: SelectionObservation;
    after: SelectionObservation;
  };

export interface ComparisonPage {
  comparisonId: string;
  category: ComparisonCategory;
  expiresAt: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<ComparisonRow>;
}
