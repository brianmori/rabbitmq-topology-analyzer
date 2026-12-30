"""Safe topology response and JSON export schemas."""

from datetime import datetime  # noqa: TC003 - Pydantic resolves this field at runtime.
from enum import StrEnum
from typing import Literal

from pydantic import Field, model_validator
from rabbitmq_management_sdk.topology import (  # noqa: TC002 - Pydantic enums.
    BindingDurabilityKind,
    ConfigurationSource,
    ConfigurationStatus,
    ConfigurationUncertainty,
    DirectReferenceRole,
    PolicyExchangeReferenceKind,
    PolicyExchangeReferenceStatus,
    PolicyKind,
    PolicySelectionStatus,
    QueueDeclarationStatus,
    QuorumConfigurationIssue,
    ShovelAckMode,
    ShovelAckSource,
    ShovelAckTiming,
    ShovelTransport,
    StreamRetentionStatus,
    TopicBindingCompatibilityStatus,
    VhostLimitStatus,
)

from analyses.schemas import ClusterSummary  # noqa: TC001 - Pydantic resolves at runtime.
from core.query import SnapshotRevisionQuery, StrictQuery
from core.schemas import CamelModel
from core.state import (  # noqa: TC001 - Pydantic resolves these fields at runtime.
    AnalysisSource,
    CaptureCompleteness,
)
from topology.permission_operation_schemas import PermissionExample, PublishExample  # noqa: TC001 - Pydantic resolves at runtime.
from topology.publication_schemas import PublicationPageKind  # noqa: TC001 - Pydantic resolves at runtime.


class TopologyQuery(StrictQuery):
    """Select exactly one accessible topology using the documented query names."""

    source: AnalysisSource
    analysis_id: str


class TopologySnapshotQuery(TopologyQuery, SnapshotRevisionQuery):
    """Select the exact revision of an accessible snapshot."""


class PermissionNamesRequest(TopologySnapshotQuery, CamelModel):
    """Search and page exact names on one capture revision."""

    search: str = ""
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class PrincipalNameRequest(TopologySnapshotQuery, CamelModel):
    """Select one exact principal name without changing its spelling."""

    name: str


class PrincipalPermissionDetailRequest(PrincipalNameRequest):
    """Select the declarations and optional independent grant pages."""

    permission_offset: int | None = Field(default=None, ge=0)
    topic_permission_offset: int | None = Field(default=None, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class PrincipalPermissionsRequest(PermissionNamesRequest):
    """Search and page captured principal names."""

    wildcards_only: bool = False
    conflicts_only: bool = False


class PermissionPage[T](CamelModel):
    """A bounded page of SDK evidence."""

    offset: int
    limit: int
    total: int
    items: tuple[T, ...]


class PrincipalPermissionsPage(PermissionPage[str]):
    """A page of names with capture-wide section evidence."""

    snapshot_revision: str
    users_captured: bool
    permission_count: int | None
    topic_permission_count: int | None


class PermissionPattern(CamelModel):
    """Displayable pattern text and the SDK's literal wildcard classification."""

    text: str | None
    is_wildcard: bool


class OrdinaryPermission(CamelModel):
    """Captured patterns for one ordinary grant."""

    configure: PermissionPattern
    write: PermissionPattern
    read: PermissionPattern


class VhostPermissionGroup(CamelModel):
    """Ordinary grants for a principal in a single virtual host."""

    vhost: str
    grants: tuple[OrdinaryPermission, ...]


class TopicPermissionPatterns(CamelModel):
    """Patterns for one topic grant on its captured exchange."""

    exchange: str
    write: PermissionPattern
    read: PermissionPattern


class TopicPermission(TopicPermissionPatterns):
    """A principal's topic grant with its virtual host."""

    vhost: str


class PermissionExposureSummary(CamelModel):
    """Distinct SDK grant identities, confirmed fields, and conflicts."""

    ordinary_grant_count: int | None
    topic_grant_count: int | None
    ordinary_wildcard_count: int | None
    topic_wildcard_count: int | None
    conflict_count: int


class PrincipalPermissionDetail(CamelModel):
    """The allowlisted captured declarations for one exact principal."""

    snapshot_revision: str
    name: str
    users_captured: bool
    management_tags: tuple[str, ...] | None
    exposure: PermissionExposureSummary
    permission_total: int | None
    topic_permission_total: int | None
    permission_offset: int | None
    topic_permission_offset: int | None
    limit: int
    permissions: tuple[VhostPermissionGroup, ...] | None
    topic_permissions: tuple[TopicPermission, ...] | None


class PermissionExposureKind(StrEnum):
    """Evidence collections available for one principal."""

    ORDINARY_GRANTS = "ordinary_grants"
    TOPIC_GRANTS = "topic_grants"
    ORDINARY_WILDCARDS = "ordinary_wildcards"
    TOPIC_WILDCARDS = "topic_wildcards"
    CONFLICTS = "conflicts"


class PrincipalExposureRequest(PrincipalNameRequest):
    """Page one evidence collection for an exact principal name."""

    kind: PermissionExposureKind
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class PermissionExplanationRequest(TopologySnapshotQuery, CamelModel):
    """Explain one concrete example on the authorized capture revision."""

    example: PermissionExample


class PublicationReachabilityRequest(TopologySnapshotQuery, CamelModel):
    """Select one publish-only example and one page of evidence."""

    example: PublishExample
    kind: PublicationPageKind = "queues"
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class PermissionExposureScope(CamelModel):
    """One captured ordinary vhost or topic vhost and exchange pair."""

    vhost: str
    exchange: str | None


class PermissionExposureWildcard(PermissionExposureScope):
    """One confirmed SDK wildcard field and its source grant."""

    field: Literal["configure", "write", "read"]
    grant: OrdinaryPermission | TopicPermissionPatterns


class PermissionExposureCandidate(PermissionExposureScope):
    """One of the SDK's distinct conflicting declarations for a grant."""

    candidate_number: int
    candidate_count: int
    grant: OrdinaryPermission | TopicPermissionPatterns


type PermissionExposureItem = (
    PermissionExposureScope | PermissionExposureWildcard | PermissionExposureCandidate
)


class PrincipalExposureEvidence(CamelModel):
    """Only the requested page of projected exposure evidence."""

    snapshot_revision: str
    name: str
    kind: PermissionExposureKind
    page: PermissionPage[PermissionExposureItem] | None


class VhostPermissionsRequest(PermissionNamesRequest):
    """Search and page virtual hosts from the captured inventory."""


class VhostPermissionsPage(PermissionPage[str]):
    """A page of vhosts with capture-wide section presence."""

    snapshot_revision: str
    permissions_captured: bool
    topic_permissions_captured: bool


class VhostPermissionDetailRequest(TopologySnapshotQuery, CamelModel):
    """Select an exact vhost and a page from each independent grant section."""

    name: str
    permission_offset: int = Field(default=0, ge=0)
    topic_permission_offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class VhostOrdinaryGrant(CamelModel):
    """The exact principal and patterns for one ordinary grant."""

    principal: str
    grant: OrdinaryPermission


class VhostTopicGrant(CamelModel):
    """The exact principal and exchange evidence for one topic grant."""

    principal: str
    grant: TopicPermissionPatterns


class ConfiguredVhostCap(CamelModel):
    """SDK cap status and original integer in lossless decimal text."""

    status: VhostLimitStatus
    value: str | None


class VhostPermissionDetail(CamelModel):
    """Allowlisted grants and configured caps for one exact virtual host."""

    snapshot_revision: str
    name: str
    max_queues: ConfiguredVhostCap
    max_connections: ConfiguredVhostCap
    permissions: PermissionPage[VhostOrdinaryGrant] | None
    topic_permissions: PermissionPage[VhostTopicGrant] | None


class TopologyDirectReferencesQuery(TopologySnapshotQuery):
    """Select a queue or exchange identity on a specific snapshot."""

    node_id: str


class TopologyDirectReference(CamelModel):
    """One SDK reference with only its safe routing metadata and related ID."""

    role: DirectReferenceRole
    related_node_id: str
    routing_key: str | None


class TopologyDirectReferencesResponse(CamelModel):
    """References to a captured resource or a known missing endpoint."""

    snapshot_revision: str
    resource_node_id: str
    is_present: bool
    references: tuple[TopologyDirectReference, ...]


class TopologyFindingKind(StrEnum):
    """Facts returned by the selected public SDK methods."""

    DANGLING_EDGE = "dangling_edge"
    EXCHANGE_WITHOUT_OUTGOING_ROUTE = "exchange_without_outgoing_route"
    INTERNAL_EXCHANGE_WITHOUT_INCOMING_ROUTE = "internal_exchange_without_incoming_route"
    QUEUE_WITHOUT_DECLARED_INGRESS = "queue_without_declared_ingress"
    SHOVEL_UNRESOLVED_VHOST = "shovel_unresolved_vhost"
    SHOVEL_UNCONFIRMED_ENDPOINT = "shovel_unconfirmed_endpoint"
    CROSS_VHOST_SHOVEL = "cross_vhost_shovel"
    REDUNDANT_TOPIC_BINDING = "redundant_topic_binding"
    SHOVEL_SAFETY = "shovel_safety"


type TopologyNodeFindingKind = Literal[
    TopologyFindingKind.EXCHANGE_WITHOUT_OUTGOING_ROUTE,
    TopologyFindingKind.INTERNAL_EXCHANGE_WITHOUT_INCOMING_ROUTE,
    TopologyFindingKind.QUEUE_WITHOUT_DECLARED_INGRESS,
    TopologyFindingKind.SHOVEL_UNRESOLVED_VHOST,
    TopologyFindingKind.SHOVEL_UNCONFIRMED_ENDPOINT,
    TopologyFindingKind.CROSS_VHOST_SHOVEL,
]


class TopologyFindingsQuery(TopologySnapshotQuery):
    """Select and bound a findings page for one revision."""

    kind: TopologyFindingKind | None = None
    vhost: str | None = None
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class TopologyEdgeFinding(CamelModel):
    """One dangling relationship in the exact snapshot graph."""

    kind: Literal[TopologyFindingKind.DANGLING_EDGE] = TopologyFindingKind.DANGLING_EDGE
    edge_id: str


class TopologyNodeFinding(CamelModel):
    """One finding and the affected resource in the exact graph."""

    kind: TopologyNodeFindingKind
    node_id: str


class RedundantTopicBindingFinding(CamelModel):
    """The literal binding and its covering wildcard binding on the exact graph."""

    kind: Literal[TopologyFindingKind.REDUNDANT_TOPIC_BINDING] = (
        TopologyFindingKind.REDUNDANT_TOPIC_BINDING
    )
    literal_edge_id: str
    wildcard_edge_id: str


class ShovelAcknowledgementEvidence(CamelModel):
    """The SDK's closed acknowledgement configuration vocabulary."""

    mode: ShovelAckMode
    source: ShovelAckSource
    timing: ShovelAckTiming


class ShovelTransportEvidence(CamelModel):
    """One leg's classification across captured transport candidates."""

    kind: ShovelTransport


class ShovelSafetyFinding(CamelModel):
    """Allowlisted configuration evidence for one captured dynamic shovel."""

    kind: Literal[TopologyFindingKind.SHOVEL_SAFETY] = TopologyFindingKind.SHOVEL_SAFETY
    node_id: str
    acknowledgement: ShovelAcknowledgementEvidence
    source_transport: ShovelTransportEvidence
    destination_transport: ShovelTransportEvidence


type TopologyFinding = (
    TopologyEdgeFinding | TopologyNodeFinding | RedundantTopicBindingFinding | ShovelSafetyFinding
)


class TopologyFindingsPage(CamelModel):
    """Bounded SDK findings with graph IDs and allowlisted setting evidence."""

    snapshot_revision: str
    offset: int
    limit: int
    total: int
    items: tuple[TopologyFinding, ...]


class DeclarationCompatibilityRule(StrEnum):
    """The SDK checks available in the declaration compatibility report."""

    QUEUE_DECLARATION = "rabbitmq_4_3_queue_declaration"
    BINDING_DURABILITY = "binding_durability"
    TOPIC_BINDING_WILDCARD_LIMIT = "topic_binding_wildcard_limit"


class TopicBindingFilter(StrEnum):
    """Result collections supplied by the SDK topic binding report."""

    ALL = "all"
    EXCEEDS_LIMIT = "exceeds_limit"
    INDETERMINATE = "indeterminate"


DEFAULT_TOPIC_BINDING_TARGET = "4.4.2"
RABBITMQ_RELEASE_PATTERN = (
    r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
    r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)


class DeclarationCompatibilityQuery(TopologySnapshotQuery):
    """Select one compatibility check and page on the exact capture."""

    rule: DeclarationCompatibilityRule = DeclarationCompatibilityRule.QUEUE_DECLARATION
    target_version: str | None = Field(
        default=None, max_length=64, pattern=RABBITMQ_RELEASE_PATTERN
    )
    filter: TopicBindingFilter | None = None
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)

    @model_validator(mode="after")
    def validate_topic_fields(self) -> DeclarationCompatibilityQuery:
        """Only the topic binding rule accepts a target or result filter."""
        if self.rule is not DeclarationCompatibilityRule.TOPIC_BINDING_WILDCARD_LIMIT and (
            self.target_version is not None or self.filter is not None
        ):
            raise ValueError("The target version and result filter require the topic binding rule.")
        return self


class QueueDeclarationRow(CamelModel):
    """SDK assessment of one non-durable classic queue under the 4.3 default."""

    node_id: str
    exclusive: bool | None
    status: QueueDeclarationStatus


class BindingDurabilityRow(CamelModel):
    """SDK durability classification of one exact captured binding."""

    edge_id: str
    source_durable: bool | None
    target_durable: bool | None
    classification: BindingDurabilityKind


class DeclarationCompatibilityPage(CamelModel):
    """A bounded page of results for one compatibility check."""

    snapshot_revision: str
    rule: Literal[
        DeclarationCompatibilityRule.QUEUE_DECLARATION,
        DeclarationCompatibilityRule.BINDING_DURABILITY,
    ]
    offset: int
    limit: int
    total: int
    items: tuple[QueueDeclarationRow | BindingDurabilityRow, ...]


class TopicBindingCompatibilityRow(CamelModel):
    """SDK evidence for the standalone wildcard rule on one exact binding."""

    edge_id: str
    hash_wildcard_count: int | None
    limit: int | None
    status: TopicBindingCompatibilityStatus


class TopicBindingCompatibilityPage(CamelModel):
    """A bounded page with the SDK's capture and target release evidence."""

    snapshot_revision: str
    rule: Literal[DeclarationCompatibilityRule.TOPIC_BINDING_WILDCARD_LIMIT] = (
        DeclarationCompatibilityRule.TOPIC_BINDING_WILDCARD_LIMIT
    )
    target_version: str
    target_verified: bool
    limit: int | None
    bindings_captured: bool
    captured_broker_versions: tuple[str | None, ...]
    filter: TopicBindingFilter
    offset: int
    page_size: int
    total: int
    items: tuple[TopicBindingCompatibilityRow, ...]


class QueueLimitsQuery(TopologySnapshotQuery):
    """Find queues by case-insensitive name and vhost substrings."""

    name: str = ""
    vhost: str = ""
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class QueueOverflowMode(StrEnum):
    """Overflow modes that can be displayed safely."""

    DROP_HEAD = "drop-head"
    REJECT_PUBLISH = "reject-publish"
    REJECT_PUBLISH_DLX = "reject-publish-dlx"


class QueueLimitEvidence(CamelModel):
    """Safe scalar input to a queue setting. Null may be explicitly captured."""

    source: ConfigurationSource
    policy_name: str | None
    value: str | None
    value_omitted: bool


class QueueLimitSetting[T: str](CamelModel):
    """One SDK setting, its resolution state, and its evidence."""

    status: ConfigurationStatus
    value: T | None
    evidence: tuple[QueueLimitEvidence, ...]
    uncertainties: tuple[ConfigurationUncertainty, ...]


class StreamCreationSetting(QueueLimitSetting[str]):
    """Applied state and independent captured arguments for a stream setting."""

    declared_argument: QueueLimitSetting[str]
    observed_argument: QueueLimitSetting[str]
    arguments_conflict: bool


class QuorumDeliverySettings(CamelModel):
    """Captured quorum delivery settings and SDK configuration issues."""

    broker_version: str | None
    delivery_limit: QueueLimitSetting[str]
    delivery_count_basis: QueueLimitSetting[str]
    configured_retry_type: QueueLimitSetting[str]
    delayed_retry_type: QueueLimitSetting[str]
    delayed_retry_min: QueueLimitSetting[str]
    delayed_retry_max: QueueLimitSetting[str]
    consumer_timeout: QueueLimitSetting[str]
    consumer_disconnected_timeout: QueueLimitSetting[str]
    dead_letter_strategy: QueueLimitSetting[str]
    effective_dead_letter_strategy: QueueLimitSetting[str]
    overflow: QueueLimitSetting[str]
    issues: tuple[QuorumConfigurationIssue, ...]


class QueueLimitsRow(CamelModel):
    """Allowlisted queue settings, stream retention, and stream creation evidence."""

    node_id: str
    name: str
    vhost: str
    queue_type: str
    message_ttl_ms: QueueLimitSetting[str]
    queue_expiry_ms: QueueLimitSetting[str]
    max_length: QueueLimitSetting[str]
    max_length_bytes: QueueLimitSetting[str]
    overflow: QueueLimitSetting[QueueOverflowMode]
    stream_max_age_ms: QueueLimitSetting[str]
    stream_max_length_bytes: QueueLimitSetting[str]
    stream_max_segment_size_bytes: StreamCreationSetting | None
    stream_initial_offset: StreamCreationSetting | None
    stream_retention_status: StreamRetentionStatus | None
    quorum_delivery: QuorumDeliverySettings | None


class QueueLimitsPage(CamelModel):
    """A bounded inventory page on the exact capture revision."""

    snapshot_revision: str
    offset: int
    limit: int
    total: int
    items: tuple[QueueLimitsRow, ...]


class PolicyInventoryQuery(TopologySnapshotQuery):
    """Read a bounded policy inventory page on one snapshot."""

    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class PolicySelectionsQuery(PolicyInventoryQuery):
    """Read resource observations or the selections of one exact policy."""

    policy_vhost: str | None = None
    policy_kind: PolicyKind | None = None
    policy_name: str | None = None

    @model_validator(mode="after")
    def validate_policy_identity(self) -> PolicySelectionsQuery:
        """Require all three coordinates when selecting a policy."""
        fields = (self.policy_vhost, self.policy_kind, self.policy_name)
        if any(value is not None for value in fields) and any(value is None for value in fields):
            raise ValueError("Supply policy_vhost, policy_kind, and policy_name together.")
        return self


class PolicyIdentityRow(CamelModel):
    """A policy's complete SDK identity."""

    cluster_id: str | None
    vhost: str
    kind: PolicyKind
    name: str


class PolicyDeclarationRow(PolicyIdentityRow):
    """The SDK policy identity and allowlisted declaration header."""

    pattern: str
    apply_to: str
    priority: str
    has_unique_declaration: bool


class PolicySelectionRow(CamelModel):
    """One observed policy selection state for a queue or exchange."""

    node_id: str
    vhost: str
    name: str
    resource_kind: Literal["queue", "exchange"]
    policy_kind: PolicyKind
    status: PolicySelectionStatus
    policy_name: str | None


class PolicyInventoryPage[T: CamelModel](CamelModel):
    """One revision-bound policy inventory page."""

    snapshot_revision: str
    offset: int
    limit: int
    total: int
    items: tuple[T, ...]


class PolicyFindingKind(StrEnum):
    """The SDK reports available in Policy inventory Findings."""

    EXCHANGE_REFERENCE = "exchange_reference"
    PRIORITY_TIE = "priority_tie"
    SHADOWING = "shadowing"
    CATCH_ALL = "catch_all"


class PolicyFindingsQuery(PolicyInventoryQuery):
    """Page a policy finding category in the authorized snapshot."""

    kind: PolicyFindingKind = PolicyFindingKind.EXCHANGE_REFERENCE


class PolicyExchangeReferenceRow(CamelModel):
    """A declared exchange reference and the SDK's target status."""

    kind: Literal[PolicyFindingKind.EXCHANGE_REFERENCE] = PolicyFindingKind.EXCHANGE_REFERENCE
    policy: PolicyIdentityRow
    setting: PolicyExchangeReferenceKind
    status: PolicyExchangeReferenceStatus
    target_name: str | None
    target_node_id: str | None


class PolicySettingValue(CamelModel):
    """One safe declared setting value, with an optional captured exchange link."""

    value: str | None
    value_omitted: bool
    target_node_id: str | None


class PolicySettingDifferenceRow(CamelModel):
    """A supported SDK difference and the eligible resource types for its setting."""

    setting: str
    first: PolicySettingValue
    second: PolicySettingValue
    resource_types: tuple[str, ...]


class PolicyPriorityTieRow(CamelModel):
    """Potentially tied declarations with differing settings and observed selections."""

    kind: Literal[PolicyFindingKind.PRIORITY_TIE] = PolicyFindingKind.PRIORITY_TIE
    first: PolicyDeclarationRow
    second: PolicyDeclarationRow
    differences: tuple[PolicySettingDifferenceRow, ...]
    unavailable_keys: tuple[str, ...]
    first_selected_resources: tuple[PolicySelectionRow, ...]
    second_selected_resources: tuple[PolicySelectionRow, ...]


class PolicyShadowingRow(CamelModel):
    """SDK declaration evidence of full or partial priority coverage."""

    kind: Literal[PolicyFindingKind.SHADOWING] = PolicyFindingKind.SHADOWING
    declaration: PolicyDeclarationRow
    higher_priority_policies: tuple[PolicyDeclarationRow, ...]
    covered_resource_types: tuple[str, ...]
    remaining_resource_types: tuple[str, ...]
    fully_shadowed: bool


class CatchAllPolicyRow(CamelModel):
    """A literal catch-all with observed selections and capture gaps."""

    kind: Literal[PolicyFindingKind.CATCH_ALL] = PolicyFindingKind.CATCH_ALL
    declaration: PolicyDeclarationRow
    selected_resources: tuple[PolicySelectionRow, ...]
    missing_selections: tuple[PolicySelectionRow, ...]


type PolicyFinding = (
    PolicyExchangeReferenceRow | PolicyPriorityTieRow | PolicyShadowingRow | CatchAllPolicyRow
)


class PolicyFindingsPage(PolicyInventoryPage[PolicyFinding]):
    """A page of the selected report, identified even when it has no rows."""

    kind: PolicyFindingKind


type TraceDirection = Literal["downstream", "upstream", "both"]


class TopologyTraceQuery(TopologySnapshotQuery):
    """Select a captured resource and direction on a specific snapshot."""

    node_id: str
    direction: TraceDirection
    max_hops: int | None = Field(default=None, ge=1)


class TopologyTraceResponse(CamelModel):
    """Trace membership and boundaries using IDs from the complete graph."""

    snapshot_revision: str
    root_node_id: str
    direction: TraceDirection
    max_hops: int | None
    node_ids: tuple[str, ...]
    edge_ids: tuple[str, ...]
    upstream_ends: tuple[str, ...]
    downstream_ends: tuple[str, ...]
    upstream_cutoffs: tuple[str, ...]
    downstream_cutoffs: tuple[str, ...]


class TopologyNodeKind(StrEnum):
    """Closed node vocabulary exposed to React Flow."""

    EXCHANGE = "exchange"
    QUEUE = "queue"
    SHOVEL = "shovel"


class TopologyEdgeKind(StrEnum):
    """Closed edge vocabulary exposed to React Flow."""

    BINDING = "binding"
    DEAD_LETTER = "dead_letter"
    ALTERNATE_EXCHANGE = "alternate_exchange"
    SHOVEL = "shovel"


class ShovelEndpointResourceKind(StrEnum):
    """Resource kinds permitted on a safe shovel endpoint."""

    EXCHANGE = "exchange"
    QUEUE = "queue"


class GraphPosition(CamelModel):
    """Backend placeholder position replaced by browser-side ELK."""

    x: float
    y: float


class CommonNodeData(CamelModel):
    """Safe identity and presentation state shared by every node kind."""

    kind: TopologyNodeKind
    name: str
    vhost: str
    cluster_id: str | None
    is_missing: bool


class ExchangeNodeData(CommonNodeData):
    """Whitelisted exchange attributes."""

    kind: Literal[TopologyNodeKind.EXCHANGE] = TopologyNodeKind.EXCHANGE
    exchange_type: str | None
    durable: bool | None
    internal: bool | None
    is_default: bool | None


class QueueNodeData(CommonNodeData):
    """Whitelisted queue attributes."""

    kind: Literal[TopologyNodeKind.QUEUE] = TopologyNodeKind.QUEUE
    queue_type: str | None
    durable: bool | None


class SafeShovelEndpoint(CamelModel):
    """Credential-free resource metadata for one shovel endpoint."""

    vhost: str | None
    resource_name: str | None
    resource_kind: ShovelEndpointResourceKind | None
    routing_key: str | None
    is_confirmed_local: bool


class ShovelNodeData(CommonNodeData):
    """Whitelisted shovel attributes without connection authorities."""

    kind: Literal[TopologyNodeKind.SHOVEL] = TopologyNodeKind.SHOVEL
    source: SafeShovelEndpoint | None
    destination: SafeShovelEndpoint | None
    is_cross_vhost: bool | None
    has_unconfirmed_endpoint: bool | None


type TopologyNodeData = ExchangeNodeData | QueueNodeData | ShovelNodeData


class GraphNode(CamelModel):
    """One captured resource or marked placeholder for a missing endpoint."""

    id: str
    type: TopologyNodeKind
    data: TopologyNodeData


class TopologyNode(GraphNode):
    """A graph node with the position placeholder required by React Flow."""

    position: GraphPosition


class TopologyEdgeData(CamelModel):
    """Safe routing metadata for one graph edge."""

    kind: TopologyEdgeKind
    routing_key: str | None


class TopologyEdge(CamelModel):
    """One directed React Flow edge."""

    id: str
    source: str
    target: str
    type: TopologyEdgeKind
    data: TopologyEdgeData


class TopologyResponse(CamelModel):
    """Complete safe graph for one immutable analysis snapshot."""

    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    cluster: ClusterSummary
    nodes: tuple[TopologyNode, ...]
    edges: tuple[TopologyEdge, ...]
    trace_supported: Literal[True] = True


class TopologyExport(CamelModel):
    """Versioned safe graph with enough provenance to identify its capture."""

    schema_version: Literal[1] = 1
    source: AnalysisSource
    analysis_id: str
    label: str
    snapshot_revision: str
    loaded_at: datetime
    capture_completeness: CaptureCompleteness
    cluster: ClusterSummary
    vhosts: tuple[str, ...]
    nodes: tuple[GraphNode, ...]
    edges: tuple[TopologyEdge, ...]
