import type {
  ConfiguredVhostCap, PolicyCheckCondition, PolicyConditionEvidence,
  QueueLimitSetting, QuorumDomainAssignment, QuorumQueueRow, RoutingExpectation, RoutingResult, RoutingUncertainty,
  StreamCreationSetting, TopologyNodeKind,
} from "./topology";
import type { PermissionOperationComparison } from "./permissionOperations";
import type { PublicationChangeRow, PublicationComparison, PublicationIssueRow } from "./publication";

export interface ComparisonExpectation {
  originVhost: string;
  originExchange: string;
  routingKey: string | null;
  expectation: RoutingExpectation;
  queues: ReadonlyArray<{ vhost: string; name: string }>;
}

export interface ComparisonPolicyCheck {
  vhost: string;
  queueName: string;
  conditions: ReadonlyArray<PolicyCheckCondition>;
}

export interface ComparisonQuorumRequest {
  beforeFailureDomains: ReadonlyArray<QuorumDomainAssignment>;
  afterFailureDomains: ReadonlyArray<QuorumDomainAssignment>;
  failedNodes: ReadonlyArray<string>;
  failedDomains: ReadonlyArray<string>;
}

export type ComparisonCategory = "vhosts" | "queues" | "exchanges" | "shovels"
  | "regular_policies" | "operator_policies" | "bindings" | "policy_selections" | "effective_queue_settings"
  | "vhost_capacity" | "quorum_placement" | "quorum_domains" | "quorum_scenario" | "principals"
  | "publication_queues" | "publication_before_issues" | "publication_after_issues" | StreamEvidenceCategory;

export const COMPARISON_PAGE_SIZE = 20;

export type StreamEvidenceCategory = "stream_evidence_changed" | "stream_evidence_conflicts" | "stream_evidence_unavailable";

export type StreamEvidenceSetting = "stream_initial_offset" | "stream_max_segment_size_bytes";

export type EffectiveQueueSetting = "message_ttl_ms" | "queue_expiry_ms" | "max_length"
  | "max_length_bytes" | "overflow" | "stream_max_age_ms" | "stream_max_length_bytes" | "dead_letter_exchange"
  | "delivery_limit" | "delivery_count_basis" | "delayed_retry_type" | "delayed_retry_min"
  | "delayed_retry_max" | "consumer_timeout" | "consumer_disconnected_timeout" | "effective_dead_letter_strategy";

export type ComparisonGap = "outside_shared_scope" | "definitions_not_captured" | "vhosts_not_captured"
  | "queues_not_captured" | "exchanges_not_captured" | "parameters_not_captured" | "policies_not_captured"
  | "bindings_not_captured" | "binding_arguments_unavailable" | "ambiguous_declaration"
  | "observations_not_captured" | "observation_scope_incomplete"
  | "users_not_captured" | "user_not_declared" | "permissions_not_captured" | "topic_permissions_not_captured";

export interface ComparisonSideGaps {
  beforeGaps: ReadonlyArray<ComparisonGap>;
  afterGaps: ReadonlyArray<ComparisonGap>;
}

export interface ComparisonCategorySummary extends ComparisonSideGaps {
  category: ComparisonCategory;
  count: number;
  indeterminate: boolean;
}

export interface ComparisonRoutingOutcome {
  verdict: RoutingResult["verdict"];
  gaps: ReadonlyArray<ComparisonGap>;
  originStatus: RoutingResult["originStatus"] | null;
  openBranch: boolean | null;
  uncertainties: ReadonlyArray<RoutingUncertainty>;
}

export interface ComparisonPolicyOutcome {
  verdict: RoutingResult["verdict"];
  gaps: ReadonlyArray<ComparisonGap>;
  conditions: ReadonlyArray<PolicyConditionEvidence>;
}

export interface CaptureComparison {
  comparisonId: string;
  expiresAt: string;
  clusterIdentity: "captured" | "confirmed";
  categories: ReadonlyArray<ComparisonCategorySummary>;
  routing: { before: ComparisonRoutingOutcome; after: ComparisonRoutingOutcome } | null;
  policyCheck: { before: ComparisonPolicyOutcome; after: ComparisonPolicyOutcome } | null;
  permissionOperation: PermissionOperationComparison | null;
  publicationReachability: PublicationComparison | null;
  permissionEvidence: { ordinary: ComparisonSideGaps; topic: ComparisonSideGaps; users: ComparisonSideGaps };
}

export interface ComparisonResource {
  vhost: string | null;
  name: string | null;
  kind: TopologyNodeKind;
}

export interface SelectionObservation {
  status: "selected" | "no_selection" | "not_captured";
  policyName: string | null;
}

export interface GrantExposureCounts {
  ordinaryGrants: number | null;
  topicGrants: number | null;
  ordinaryWildcards: number | null;
  topicWildcards: number | null;
}

export interface ManagementTagSummary extends ComparisonSideGaps {
  beforeCount: number | null;
  afterCount: number | null;
  addedCount: number | null;
  removedCount: number | null;
}

export interface PrincipalComparisonRow {
  type: "principal";
  principalIndex: number;
  name: string | null;
  before: GrantExposureCounts;
  after: GrantExposureCounts;
  ordinaryRowCount: number;
  topicRowCount: number;
  tagRowCount: number;
  managementTags: ManagementTagSummary | null;
}

export type PrincipalDetailKind = "ordinary" | "topic" | "management_tags";
type GrantField = "configure" | "write" | "read";
export type GrantSideStatus = "not_captured" | "absent" | "captured" | "conflicting";

export interface GrantFieldChange {
  field: GrantField;
  before: string | null;
  after: string | null;
  beforeOmitted: boolean;
  afterOmitted: boolean;
  enteredWildcard: boolean;
  leftWildcard: boolean;
}

interface CapturedGrantScope {
  vhost: string | null;
  exchange: string | null;
}

export type PrincipalDetailRow =
  | (CapturedGrantScope & {
      type: "grant_change";
      change: "added" | "removed" | "changed" | "ambiguous";
      beforeStatus: GrantSideStatus;
      afterStatus: GrantSideStatus;
      fields: ReadonlyArray<GrantFieldChange>;
    })
  | (CapturedGrantScope & {
      type: "grant_candidate";
      side: "before" | "after";
      candidateNumber: number;
      candidateCount: number;
      patterns: ReadonlyArray<{ field: GrantField; text: string | null; isWildcard: boolean }>;
    })
  | { type: "tag"; change: "added" | "removed" | "captured_before" | "captured_after"; name: string | null };

export interface PrincipalComparisonPage {
  comparisonId: string;
  principalIndex: number;
  kind: PrincipalDetailKind;
  expiresAt: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<PrincipalDetailRow>;
}

export type VhostCapacityField = "max_queues" | "max_connections" | "captured_queue_count";

export interface VhostCapacitySide {
  maxQueues: ConfiguredVhostCap;
  maxConnections: ConfiguredVhostCap;
  capturedQueueCount: string | null;
  queueLimitMinusCapturedCount: string | null;
}

export interface VhostCapacityRow {
  type: "vhost_capacity";
  vhost: string | null;
  before: VhostCapacitySide | null;
  after: VhostCapacitySide | null;
  changedFields: ReadonlyArray<VhostCapacityField>;
  indeterminateFields: ReadonlyArray<VhostCapacityField>;
  declarationChange: "added" | "removed" | null;
}

export type QuorumEvidenceField = "members" | "online_members" | "leader" | "required_majority"
  | "observed_failure_margin" | "affected" | "leader_failed" | "failed_members" | "unmapped_members"
  | "member_majority_after_failure" | "observed_online_majority_after_failure"
  | "observed_failure_margin_after_failure";

export interface QuorumFieldChanges {
  changed: ReadonlyArray<QuorumEvidenceField>;
  gained: ReadonlyArray<QuorumEvidenceField>;
  lost: ReadonlyArray<QuorumEvidenceField>;
  unavailable: ReadonlyArray<QuorumEvidenceField>;
}

type BrokerNames = ReadonlyArray<string | null> | null;

interface QuorumQueueIdentity {
  vhost: string | null;
  name: string | null;
}

export interface QuorumPlacementSide {
  members: BrokerNames;
  onlineMembers: BrokerNames;
  leader: string | null;
  leaderOmitted: boolean;
  requiredMajority: number | null;
  observedFailureMargin: number | null;
}

export interface QuorumPlacementRow {
  type: "quorum_placement";
  queue: QuorumQueueIdentity;
  before: QuorumPlacementSide | null;
  after: QuorumPlacementSide | null;
  membersJoined: BrokerNames;
  membersLeft: BrokerNames;
  fields: QuorumFieldChanges;
  declaration: { kind: "added" | "removed" | "type_changed"; beforeType: string | null; afterType: string | null } | null;
}

export interface QuorumDomainRow {
  type: "quorum_domain";
  broker: string | null;
  before: string | null;
  after: string | null;
  beforeOmitted: boolean;
  afterOmitted: boolean;
}

export interface QuorumScenarioSide extends NonNullable<QuorumQueueRow["impact"]> {
  affected: boolean | null;
}

export interface QuorumScenarioRow {
  type: "quorum_scenario";
  queue: QuorumQueueIdentity;
  before: QuorumScenarioSide | null;
  after: QuorumScenarioSide | null;
  fields: QuorumFieldChanges;
  memberMajorityLost: boolean;
  observedOnlineMajorityLost: boolean;
}

export type ComparisonRow =
  | {
    type: "declaration";
    change: "added" | "removed" | "attributes";
    vhost: string | null;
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
    queue: { vhost: string | null; name: string | null };
    setting: EffectiveQueueSetting;
    before: QueueLimitSetting;
    after: QueueLimitSetting;
  }
  | StreamEvidenceRow
  | VhostCapacityRow
  | QuorumPlacementRow
  | QuorumDomainRow
  | QuorumScenarioRow
  | PublicationChangeRow
  | PublicationIssueRow
  | PrincipalComparisonRow;

export interface StreamEvidenceRow {
  type: "stream_evidence";
  queue: { vhost: string | null; name: string | null };
  setting: StreamEvidenceSetting;
  before: StreamCreationSetting;
  after: StreamCreationSetting;
}

export interface ComparisonPage {
  comparisonId: string;
  category: ComparisonCategory;
  expiresAt: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<ComparisonRow>;
}
