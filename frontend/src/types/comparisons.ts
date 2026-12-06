import type { QueueLimitSetting, RoutingExpectation, RoutingResult, RoutingUncertainty, TopologyNodeKind } from "./topology";

export interface ComparisonExpectation {
  originVhost: string;
  originExchange: string;
  routingKey: string | null;
  expectation: RoutingExpectation;
  queues: ReadonlyArray<{ vhost: string; name: string }>;
}

export type ComparisonCategory = "vhosts" | "queues" | "exchanges" | "shovels"
  | "regular_policies" | "operator_policies" | "bindings" | "policy_selections" | "effective_queue_settings";

export type EffectiveQueueSetting = "message_ttl_ms" | "queue_expiry_ms" | "max_length"
  | "max_length_bytes" | "overflow" | "stream_max_age_ms" | "stream_max_length_bytes" | "dead_letter_exchange";

export type ComparisonGap = "outside_shared_scope" | "definitions_not_captured" | "vhosts_not_captured"
  | "queues_not_captured" | "exchanges_not_captured" | "parameters_not_captured" | "policies_not_captured"
  | "bindings_not_captured" | "binding_arguments_unavailable" | "ambiguous_declaration"
  | "observations_not_captured" | "observation_scope_incomplete";

export interface ComparisonCategorySummary {
  category: ComparisonCategory;
  count: number;
  indeterminate: boolean;
  beforeGaps: ReadonlyArray<ComparisonGap>;
  afterGaps: ReadonlyArray<ComparisonGap>;
}

export interface ComparisonRoutingOutcome {
  verdict: RoutingResult["verdict"];
  gaps: ReadonlyArray<ComparisonGap>;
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
  }
  | {
    type: "effective_queue_setting";
    change: "changed" | "unavailable";
    queue: { vhost: string; name: string };
    setting: EffectiveQueueSetting;
    before: QueueLimitSetting;
    after: QueueLimitSetting;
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
