/** Shared wire shapes mirroring the backend's approved Pydantic DTOs. */

export type AnalysisSource = "static" | "session";
export type CaptureCompleteness = "complete" | "definitions_only";

export interface ClusterSummary {
  clusterId: string | null;
  clusterName: string | null;
  clusterTags: Readonly<Record<string, string>>;
  vhostCount: number;
  nodeCount: number;
  edgeCount: number;
}

export interface AnalysisSummary {
  analysisId: string;
  label: string;
  source: AnalysisSource;
  snapshotRevision: string;
  loadedAt: string;
  captureCompleteness: CaptureCompleteness;
  cluster: ClusterSummary;
  description: string | null;
  ownerContact: string | null;
  expiresAt: string | null;
}

export interface AnalysisCatalogueResponse {
  static: ReadonlyArray<AnalysisSummary>;
  session: ReadonlyArray<AnalysisSummary>;
}

export interface UploadResponse {
  analysis: AnalysisSummary;
  replaced: boolean;
}

export type AuthMode = "none" | "oidc" | "basic";
export type AppRole = "viewer" | "analyst";

export interface AuthSessionResponse {
  authMode: AuthMode;
  authenticated: boolean;
  loginPath: "/api/auth/oidc/login" | null;
  logoutPath: "/api/auth/logout" | null;
  csrfToken: string | null;
}

export type AuthSessionMetadata = Omit<AuthSessionResponse, "csrfToken">;

export interface AccessResponse {
  authMode: AuthMode;
  roles: ReadonlyArray<AppRole>;
  capabilities: {
    viewTopology: boolean;
    runGraphOperations: boolean;
    manageUploads: boolean;
    viewPrincipalPermissions: boolean;
  };
}

export interface PermissionPage<T> {
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<T>;
}

export interface PrincipalPermissionsPage extends PermissionPage<string> {
  snapshotRevision: string;
  usersCaptured: boolean;
  permissionCount: number | null;
  topicPermissionCount: number | null;
}

export interface PermissionNamesSelection {
  search: string;
  offset: number;
  wildcardsOnly?: boolean;
  conflictsOnly?: boolean;
}

export interface PermissionPattern {
  text: string | null;
  isWildcard: boolean;
}

export interface OrdinaryPermission {
  configure: PermissionPattern;
  write: PermissionPattern;
  read: PermissionPattern;
}

export interface TopicPermissionPatterns {
  exchange: string;
  write: PermissionPattern;
  read: PermissionPattern;
}

export interface PermissionGrantSelection {
  name: string;
  permissionOffset: number;
  topicPermissionOffset: number;
}

export interface PrincipalPermissionDetail {
  snapshotRevision: string;
  name: string;
  usersCaptured: boolean;
  managementTags: ReadonlyArray<string> | null;
  exposure: PermissionExposureSummary;
  permissionTotal: number | null;
  topicPermissionTotal: number | null;
  permissionOffset: number | null;
  topicPermissionOffset: number | null;
  limit: number;
  permissions: ReadonlyArray<{
    vhost: string;
    grants: ReadonlyArray<OrdinaryPermission>;
  }> | null;
  topicPermissions: ReadonlyArray<TopicPermissionPatterns & { vhost: string }> | null;
}

export interface PermissionExposureSummary {
  ordinaryGrantCount: number | null;
  topicGrantCount: number | null;
  ordinaryWildcardCount: number | null;
  topicWildcardCount: number | null;
  conflictCount: number;
}

export type PermissionExposureKind =
  | "ordinary_grants" | "topic_grants" | "ordinary_wildcards" | "topic_wildcards" | "conflicts";

export interface PrincipalExposureSelection {
  name: string;
  kind: PermissionExposureKind;
  offset: number;
}

interface PermissionExposureScope {
  vhost: string;
  exchange: string | null;
}

export type PermissionExposureItem =
  | PermissionExposureScope
  | (PermissionExposureScope & {
    field: "configure" | "write" | "read";
    grant: OrdinaryPermission | TopicPermissionPatterns;
  })
  | (PermissionExposureScope & {
    candidateNumber: number;
    candidateCount: number;
    grant: OrdinaryPermission | TopicPermissionPatterns;
  });

export interface PrincipalExposureEvidence {
  snapshotRevision: string;
  name: string;
  kind: PermissionExposureKind;
  page: PermissionPage<PermissionExposureItem> | null;
}

export interface VhostPermissionsPage extends PermissionPage<string> {
  snapshotRevision: string;
  permissionsCaptured: boolean;
  topicPermissionsCaptured: boolean;
}

export interface ConfiguredVhostCap {
  status: "capped" | "blocked" | "unlimited" | "cleared" | "unset" | "unavailable";
  value: string | null;
}

export interface VhostPermissionDetail {
  snapshotRevision: string;
  name: string;
  maxQueues: ConfiguredVhostCap;
  maxConnections: ConfiguredVhostCap;
  permissions: PermissionPage<{ principal: string; grant: OrdinaryPermission }> | null;
  topicPermissions: PermissionPage<{ principal: string; grant: TopicPermissionPatterns }> | null;
}

export type TopologyNodeKind = "exchange" | "queue" | "shovel";
export type TopologyEdgeKind = "binding" | "dead_letter" | "alternate_exchange" | "shovel";

export type TopologyNodeFindingKind =
  | "exchange_without_outgoing_route"
  | "internal_exchange_without_incoming_route"
  | "queue_without_declared_ingress"
  | "shovel_unresolved_vhost"
  | "shovel_unconfirmed_endpoint"
  | "cross_vhost_shovel";

export type TopologyFindingKind =
  | "dangling_edge" | "redundant_topic_binding" | "shovel_safety" | TopologyNodeFindingKind;

export type ShovelTransportKind = "local" | "network_amqp" | "network_amqps" | "mixed" | "unknown";

export interface ShovelSafetyFinding {
  kind: "shovel_safety";
  nodeId: string;
  acknowledgement: {
    mode: "on-confirm" | "on-publish" | "no-ack" | "unknown";
    source: "explicit" | "broker_default" | "invalid_value" | "unknown";
    timing: "after_destination_confirm" | "after_destination_publish" | "automatic" | "unknown";
  };
  sourceTransport: { kind: ShovelTransportKind };
  destinationTransport: { kind: ShovelTransportKind };
}

export type TopologyFinding =
  | { kind: "dangling_edge"; edgeId: string }
  | { kind: "redundant_topic_binding"; literalEdgeId: string; wildcardEdgeId: string }
  | ShovelSafetyFinding
  | { kind: TopologyNodeFindingKind; nodeId: string };

export interface TopologyFindingFilters {
  kind: TopologyFindingKind | null;
  vhost: string | null;
  offset: number;
}

export interface TopologyFindingsPage {
  snapshotRevision: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<TopologyFinding>;
}

type ClassicCompatibilityRule = "rabbitmq_4_3_queue_declaration" | "binding_durability";
export type DeclarationCompatibilityRule = ClassicCompatibilityRule | "topic_binding_wildcard_limit";
export type TopicBindingFilter = "all" | "exceeds_limit" | "indeterminate";
export type TopicBindingCompatibilityStatus = "within_limit" | "exceeds_limit" |
  "source_type_unknown" | "routing_key_not_captured" | "target_unverified";
export type DeclarationCompatibilitySelection =
  | { rule: ClassicCompatibilityRule }
  | { rule: "topic_binding_wildcard_limit"; targetVersion: string; filter: TopicBindingFilter };
export type QueueDeclarationStatus = "rejected_by_default" | "not_affected" | "indeterminate";
export type BindingDurabilityKind =
  | "fully_durable" | "semi_durable" | "fully_transient" | "unclassified" | "unknown";

export interface QueueDeclarationRow {
  nodeId: string;
  exclusive: boolean | null;
  status: QueueDeclarationStatus;
}

export interface BindingDurabilityRow {
  edgeId: string;
  sourceDurable: boolean | null;
  targetDurable: boolean | null;
  classification: BindingDurabilityKind;
}

interface CompatibilityPageBase {
  snapshotRevision: string;
  offset: number;
  total: number;
}

interface ClassicCompatibilityPage extends CompatibilityPageBase {
  rule: ClassicCompatibilityRule;
  limit: number;
  items: ReadonlyArray<QueueDeclarationRow | BindingDurabilityRow>;
}

export interface TopicBindingCompatibilityRow {
  edgeId: string;
  hashWildcardCount: number | null;
  limit: number | null;
  status: TopicBindingCompatibilityStatus;
}

export interface TopicBindingCompatibilityPage extends CompatibilityPageBase {
  rule: "topic_binding_wildcard_limit";
  targetVersion: string;
  targetVerified: boolean;
  limit: number | null;
  bindingsCaptured: boolean;
  capturedBrokerVersions: ReadonlyArray<string | null>;
  filter: TopicBindingFilter;
  pageSize: number;
  items: ReadonlyArray<TopicBindingCompatibilityRow>;
}

export type DeclarationCompatibilityPage = ClassicCompatibilityPage | TopicBindingCompatibilityPage;

export interface QueueLimitsFilters {
  name: string;
  vhost: string;
  offset: number;
}

export type QueueLimitStatus = "known" | "unset" | "unknown" | "not_applicable";
export type QueueLimitSource =
  | "queue_argument" | "observed_queue_argument" | "regular_policy" | "operator_policy"
  | "effective_policy" | "broker_default" | "derived";
export type QueueLimitUncertainty =
  | "configuration_not_captured" | "broker_version_not_captured" | "unsupported_broker_version"
  | "policy_selection_not_captured" | "operator_policy_selection_not_captured"
  | "broker_default_not_captured" | "stream_creation_configuration_not_captured" | "captured_null"
  | "invalid_value" | "conflicting_evidence" | "arguments_not_captured" | "observations_not_captured"
  | "policy_definitions_not_captured" | "operator_policy_definitions_not_captured"
  | "unsupported_queue_type";
export type StreamRetentionStatus = "configured" | "missing" | "indeterminate";
type QueueOverflowMode = "drop-head" | "reject-publish" | "reject-publish-dlx";

export interface QueueLimitSetting<Value extends string = string> {
  status: QueueLimitStatus;
  value: Value | null;
  evidence: ReadonlyArray<{ source: QueueLimitSource; policyName: string | null; value: string | null; valueOmitted: boolean }>;
  uncertainties: ReadonlyArray<QueueLimitUncertainty>;
}

export interface StreamCreationSetting extends QueueLimitSetting<`${bigint}`> {
  declaredArgument: QueueLimitSetting<`${bigint}`>;
  observedArgument: QueueLimitSetting<`${bigint}`>;
  argumentsConflict: boolean;
}

export type QuorumDeliveryIssue =
  | "retry_disabled_without_minimum"
  | "at_least_once_fallback"
  | "finite_delivery_limit_without_dlx";

export type DelayedRetryType = "disabled" | "all" | "failed" | "returned";
export type EffectiveDeadLetterStrategy = "disabled" | "at-most-once" | "at-least-once";

export interface QuorumDeliverySettings {
  brokerVersion: string | null;
  deliveryLimit: QueueLimitSetting<`${bigint}`>;
  deliveryCountBasis: QueueLimitSetting<"acquired" | "failed">;
  configuredRetryType: QueueLimitSetting<DelayedRetryType>;
  delayedRetryType: QueueLimitSetting<DelayedRetryType>;
  delayedRetryMin: QueueLimitSetting<`${bigint}`>;
  delayedRetryMax: QueueLimitSetting<`${bigint}`>;
  consumerTimeout: QueueLimitSetting<`${bigint}`>;
  consumerDisconnectedTimeout: QueueLimitSetting<`${bigint}`>;
  deadLetterStrategy: QueueLimitSetting<"at-most-once" | "at-least-once">;
  effectiveDeadLetterStrategy: QueueLimitSetting<EffectiveDeadLetterStrategy>;
  overflow: QueueLimitSetting<"drop-head" | "reject-publish">;
  issues: ReadonlyArray<QuorumDeliveryIssue>;
}

export interface QueueLimitsRow {
  nodeId: string;
  name: string;
  vhost: string;
  queueType: string;
  messageTtlMs: QueueLimitSetting<`${bigint}`>;
  queueExpiryMs: QueueLimitSetting<`${bigint}`>;
  maxLength: QueueLimitSetting<`${bigint}`>;
  maxLengthBytes: QueueLimitSetting<`${bigint}`>;
  overflow: QueueLimitSetting<QueueOverflowMode>;
  streamMaxAgeMs: QueueLimitSetting<`${bigint}`>;
  streamMaxLengthBytes: QueueLimitSetting<`${bigint}`>;
  streamMaxSegmentSizeBytes: StreamCreationSetting | null;
  streamInitialOffset: StreamCreationSetting | null;
  streamRetentionStatus: StreamRetentionStatus | null;
  quorumDelivery: QuorumDeliverySettings | null;
}

export interface QueueLimitsPage {
  snapshotRevision: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<QueueLimitsRow>;
}

export type PolicyKind = "regular" | "operator";

export interface PolicyIdentity {
  clusterId: string | null;
  vhost: string;
  kind: PolicyKind;
  name: string;
}

export interface PolicyDeclaration extends PolicyIdentity {
  pattern: string;
  applyTo: string;
  priority: string;
  hasUniqueDeclaration: boolean;
}

export interface PolicySelection {
  nodeId: string;
  vhost: string;
  name: string;
  resourceKind: "queue" | "exchange";
  policyKind: PolicyKind;
  status: "selected" | "no_selection" | "not_captured";
  policyName: string | null;
}

export interface PolicyInventoryPage<Row> {
  snapshotRevision: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<Row>;
}

export interface PolicyExchangeReference {
  kind: "exchange_reference";
  policy: PolicyIdentity;
  setting: "dead-letter-exchange" | "alternate-exchange";
  status: "present" | "missing" | "undetermined";
  targetName: string | null;
  targetNodeId: string | null;
}

export interface PolicySettingValue {
  value: string | null;
  valueOmitted: boolean;
  targetNodeId: string | null;
}

export interface PolicyPriorityTie {
  kind: "priority_tie";
  first: PolicyDeclaration;
  second: PolicyDeclaration;
  differences: ReadonlyArray<{
    setting: string;
    first: PolicySettingValue;
    second: PolicySettingValue;
    resourceTypes: ReadonlyArray<string>;
  }>;
  unavailableKeys: ReadonlyArray<string>;
  firstSelectedResources: ReadonlyArray<PolicySelection>;
  secondSelectedResources: ReadonlyArray<PolicySelection>;
}

export interface PolicyShadowing {
  kind: "shadowing";
  declaration: PolicyDeclaration;
  higherPriorityPolicies: ReadonlyArray<PolicyDeclaration>;
  coveredResourceTypes: ReadonlyArray<string>;
  remainingResourceTypes: ReadonlyArray<string>;
  fullyShadowed: boolean;
}

export interface CatchAllPolicy {
  kind: "catch_all";
  declaration: PolicyDeclaration;
  selectedResources: ReadonlyArray<PolicySelection>;
  missingSelections: ReadonlyArray<PolicySelection>;
}

export type PolicyFinding = PolicyExchangeReference | PolicyPriorityTie | PolicyShadowing | CatchAllPolicy;
export type PolicyFindingKind = PolicyFinding["kind"];

export interface PolicyFindingsPage extends PolicyInventoryPage<PolicyFinding> {
  kind: PolicyFindingKind;
}

export interface GraphPosition {
  x: number;
  y: number;
}

export interface CommonNodeData {
  kind: TopologyNodeKind;
  name: string;
  vhost: string;
  clusterId: string | null;
  isMissing: boolean;
}

export interface ExchangeNodeData extends CommonNodeData {
  kind: "exchange";
  exchangeType: string | null;
  durable: boolean | null;
  internal: boolean | null;
  isDefault: boolean | null;
}

export interface QueueNodeData extends CommonNodeData {
  kind: "queue";
  queueType: string | null;
  durable: boolean | null;
}

export interface SafeShovelEndpoint {
  vhost: string | null;
  resourceName: string | null;
  resourceKind: "exchange" | "queue" | null;
  routingKey: string | null;
  isConfirmedLocal: boolean;
}

export interface ShovelNodeData extends CommonNodeData {
  kind: "shovel";
  source: SafeShovelEndpoint | null;
  destination: SafeShovelEndpoint | null;
  isCrossVhost: boolean | null;
  hasUnconfirmedEndpoint: boolean | null;
}

export type TopologyNodeData = ExchangeNodeData | QueueNodeData | ShovelNodeData;

export interface TopologyNode {
  id: string;
  type: TopologyNodeKind;
  position: GraphPosition;
  data: TopologyNodeData;
}

export interface TopologyEdge {
  id: string;
  source: string;
  target: string;
  type: TopologyEdgeKind;
  data: {
    kind: TopologyEdgeKind;
    routingKey: string | null;
  };
}

export interface TopologyResponse {
  source: AnalysisSource;
  analysisId: string;
  snapshotRevision: string;
  cluster: ClusterSummary;
  nodes: ReadonlyArray<TopologyNode>;
  edges: ReadonlyArray<TopologyEdge>;
  traceSupported?: boolean;
}

export type TraceDirection = "downstream" | "upstream" | "both";

export interface TopologyTraceResponse {
  snapshotRevision: string;
  rootNodeId: string;
  direction: TraceDirection;
  maxHops: number | null;
  nodeIds: ReadonlyArray<string>;
  edgeIds: ReadonlyArray<string>;
  upstreamEnds: ReadonlyArray<string>;
  downstreamEnds: ReadonlyArray<string>;
  upstreamCutoffs: ReadonlyArray<string>;
  downstreamCutoffs: ReadonlyArray<string>;
}

export type DirectReferenceRole =
  | "binding_source"
  | "binding_target"
  | "dead_letter_exchange"
  | "alternate_exchange"
  | "shovel_source"
  | "shovel_destination";

export interface TopologyDirectReference {
  role: DirectReferenceRole;
  relatedNodeId: string;
  routingKey: string | null;
}

export interface TopologyDirectReferencesResponse {
  snapshotRevision: string;
  resourceNodeId: string;
  isPresent: boolean;
  references: ReadonlyArray<TopologyDirectReference>;
}

export type RunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelling"
  | "cancelled";

export interface RunError {
  code: string;
  message: string;
}

export interface SccComponent {
  componentIndex: number;
  isCyclic: true;
  nodeCount: number;
  vhosts: ReadonlyArray<string>;
  nodeIds: ReadonlyArray<string>;
}

interface RunBase {
  runId: string;
  status: RunStatus;
  source: AnalysisSource;
  analysisId: string;
  snapshotRevision: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  heartbeatExpiresAt: string | null;
  resultExpiresAt: string | null;
  error: RunError | null;
}

export interface SccRunResponse extends RunBase {
  operation: "cyclic_scc";
  result: { components: ReadonlyArray<SccComponent> } | null;
}

export type PolicyCheckCondition =
  | { kind: "selects_policy"; policyKind: PolicyKind; policyName: string }
  | { kind: "byte_limit_at_most"; maxBytes: string }
  | { kind: "dead_letter_exchange_is"; exchangeName: string }
  | { kind: "delivery_limit_at_most"; maxDeliveries: string }
  | { kind: "delayed_retry_type_is"; retryType: DelayedRetryType }
  | { kind: "consumer_timeout_at_most"; timeoutMs: string }
  | { kind: "dead_letter_strategy_is"; strategy: EffectiveDeadLetterStrategy };

export interface PolicyCheckParameters {
  queueNodeId: string;
  conditions: ReadonlyArray<PolicyCheckCondition>;
}

export interface PolicyConditionEvidence {
  verdict: RoutingResult["verdict"];
  selection: { status: PolicySelection["status"]; policyName: string | null } | null;
  setting: QueueLimitSetting | null;
}

export interface PolicyConditionOutcome extends PolicyConditionEvidence {
  condition: PolicyCheckCondition;
  targetInGraph: boolean | null;
}

export interface PolicyCheckResult {
  queueNodeId: string;
  verdict: RoutingResult["verdict"];
  conditions: ReadonlyArray<PolicyConditionOutcome>;
}

export interface PolicyCheckRunResponse extends RunBase {
  operation: "policy_check";
  result: PolicyCheckResult | null;
}

export type CycleSearchMode = "structural_cycles" | "message_loop_candidates";

export interface CycleRunResponse extends RunBase {
  operation: CycleSearchMode;
  result: {
    cycleCount: number;
    truncated: boolean;
    maxCycles: number;
    crossVhostCount?: number;
  } | null;
}

export type RoutingExpectation = "reaches_all" | "reaches_any" | "avoids" | "only_within" | "exactly";

export interface RoutingSelection {
  originNodeId: string;
  routingKey: string | null;
  expectation: RoutingExpectation;
  queueNodeIds: ReadonlyArray<string>;
}

export interface NamedRoutingSelection extends RoutingSelection {
  name: string;
}

export interface RoutingResource {
  nodeId: string;
  name: string;
  vhost: string;
  kind: TopologyNodeKind;
}

export type RoutingUncertainty =
  | "routing_key_not_captured"
  | "message_headers_not_captured"
  | "unsupported_routing_semantics"
  | "missing_resource"
  | "bindings_not_captured"
  | "queues_not_captured"
  | "incomplete_binding"
  | "conflicting_routes"
  | "conflicting_exchange_types"
  | "policy_selection_not_captured"
  | "exchange_arguments_not_captured";

export interface RoutingResult {
  origin: RoutingResource;
  routingKey: string | null;
  expectation: RoutingExpectation;
  queues: ReadonlyArray<RoutingResource>;
  verdict: "satisfied" | "violated" | "undetermined";
  originStatus: "evaluated" | "missing" | "internal";
  establishedDestinations: ReadonlyArray<RoutingResource>;
  conditionalDestinations: ReadonlyArray<RoutingResource>;
  openBranch: boolean;
  issues: ReadonlyArray<{ resource: RoutingResource; reason: RoutingUncertainty }>;
}

export interface RoutingRunResponse extends RunBase {
  operation: "routing_expectation";
  result: RoutingResult | null;
}

export interface NamedRoutingResult extends RoutingResult {
  name: string;
}

export interface RoutingBatchRunResponse extends RunBase {
  operation: "routing_expectation_batch";
  result: { checks: ReadonlyArray<NamedRoutingResult> } | null;
}

export type RoutingCoverageStatus = "destination_possible" | "no_destination" | "undetermined";

export interface RoutingCoverageResult {
  routingKey: string | null;
  exchangeCount: number;
}

export interface RoutingCoverageRunResponse extends RunBase {
  operation: "exchange_routing_coverage";
  result: RoutingCoverageResult | null;
}

export interface RoutingCoverageFilters {
  search: string;
  vhost: string | null;
  status: RoutingCoverageStatus | null;
  offset: number;
}

export interface RoutingCoveragePage {
  runId: string;
  snapshotRevision: string;
  routingKey: string | null;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<{
    exchange: RoutingResource;
    status: RoutingCoverageStatus;
    destinations: ReadonlyArray<RoutingResource>;
    issues: RoutingResult["issues"];
  }>;
}

export type DeadLetterCoverageStatus = RoutingCoverageStatus | "no_dlx" | "missing_exchange" | "not_applicable";

export type DeadLetterUncertainty =
  | Exclude<RoutingUncertainty, "queues_not_captured" | "conflicting_exchange_types">
  | "unsupported_queue_type"
  | "dlx_route_not_captured";

export interface DeadLetterCoverageRunResponse extends RunBase {
  operation: "dead_letter_coverage";
  result: { queueCount: number } | null;
}

export interface DeadLetterCoverageRow {
  queue: RoutingResource;
  status: DeadLetterCoverageStatus;
  deadLetterExchange: RoutingResource | null;
  routingKey: string | null;
  destinations: ReadonlyArray<RoutingResource>;
  issues: ReadonlyArray<{ resource: RoutingResource; reason: DeadLetterUncertainty }>;
}

export interface DeadLetterCoveragePage {
  runId: string;
  snapshotRevision: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<DeadLetterCoverageRow>;
}

export interface QuorumDomainAssignment {
  broker: string;
  domain: string;
}

export interface QuorumNodeTag {
  broker: string;
  key: string;
  value: string | null;
}

export interface QuorumParameters {
  failedNodes: ReadonlyArray<string>;
  failedDomains: ReadonlyArray<string>;
  failureDomains: ReadonlyArray<QuorumDomainAssignment>;
  nodeTags: ReadonlyArray<QuorumNodeTag>;
}

export interface QuorumResult extends QuorumParameters {
  queueCount: number;
  brokerNodes: ReadonlyArray<string>;
}

export interface QuorumRunResponse extends RunBase {
  operation: "quorum_resilience";
  parameters: QuorumParameters;
  brokerNodes: ReadonlyArray<string> | null;
  result: QuorumResult | null;
}

export interface QuorumImpact {
  leaderFailed: boolean | null;
  failedMembers: ReadonlyArray<string | null> | null;
  unmappedMembers: ReadonlyArray<string | null> | null;
  memberMajorityAfterFailure: boolean | null;
  observedOnlineMajorityAfterFailure: boolean | null;
  observedFailureMarginAfterFailure: number | null;
}

export interface QuorumPlacementDomains {
  groups: ReadonlyArray<{
    domain: string | null;
    members: ReadonlyArray<string | null>;
    leader: string | null;
    onlineMembers: ReadonlyArray<string | null> | null;
    remainingMemberCount: number | null;
    remainingOnlineCount: number | null;
    loss: QuorumImpact;
  }>;
  unmappedMembers: ReadonlyArray<string | null> | null;
  conflictingMembers: ReadonlyArray<string | null>;
  evidence: ReadonlyArray<{ broker: string | null; key: string | null; value: string | null; valueOmitted: boolean }>;
}

export interface QuorumQueueRow {
  nodeId: string;
  name: string;
  vhost: string;
  members: ReadonlyArray<string | null> | null;
  leader: string | null;
  onlineMembers: ReadonlyArray<string | null> | null;
  requiredMajority: number | null;
  observedOnlineMajority: boolean | null;
  observedFailureMargin: number | null;
  memberPlacementTag: QueueLimitSetting;
  placementDomains: QuorumPlacementDomains | null;
  impact: QuorumImpact | null;
}

export interface QuorumPage {
  runId: string;
  snapshotRevision: string;
  offset: number;
  limit: number;
  total: number;
  items: ReadonlyArray<QuorumQueueRow>;
}

export type CycleSort = "sdk" | "length_asc" | "length_desc";

export interface CycleSummary {
  cycleIndex: number;
  length: number;
  vhosts: ReadonlyArray<string>;
  previewNodeIds: ReadonlyArray<string>;
}

export interface CyclePage {
  runId: string;
  snapshotRevision: string;
  offset: number;
  limit: number;
  total: number;
  sort: CycleSort;
  truncated: boolean;
  items: ReadonlyArray<CycleSummary>;
}

export interface CycleDetail {
  runId: string;
  snapshotRevision: string;
  cycleIndex: number;
  length: number;
  vhosts: ReadonlyArray<string>;
  nodeIds: ReadonlyArray<string>;
  edgeIds: ReadonlyArray<string>;
}

export interface CyclePageOptions {
  offset?: number;
  limit?: number;
  sort?: CycleSort;
  vhosts?: ReadonlyArray<string>;
  minLength?: number;
  maxLength?: number;
}
