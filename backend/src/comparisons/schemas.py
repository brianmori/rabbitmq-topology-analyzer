"""Allowlisted request and report shapes for offline capture comparison."""

from datetime import datetime  # noqa: TC003 - Pydantic resolves at runtime.
from enum import StrEnum
from typing import Literal

from pydantic import ConfigDict, Field
from rabbitmq_management_sdk.topology import (  # noqa: TC002 - Pydantic resolves at runtime.
    ComparisonGap,
    NodeKind,
    PolicyKind,
    PolicySelectionStatus,
    RoutingConditionKind,
    RoutingOriginStatus,
    RoutingUncertainty,
    RoutingVerdict,
)

from comparisons.publication_schemas import PublicationChangeRow, PublicationComparison
from comparisons.quorum_schemas import QuorumDomainRow, QuorumPlacementRow, QuorumScenarioRow
from core.query import StrictQuery
from core.schemas import CamelModel
from policy_checks.schemas import PolicyCheckConditions, PolicyConditionEvidence  # noqa: TC001 - Pydantic resolves at runtime.
from topology.permission_operation_schemas import PermissionExampleComparison  # noqa: TC001 - Pydantic resolves at runtime.
from topology.publication_schemas import PublicationIssueRow
from topology.schemas import ConfiguredVhostCap, QueueLimitSetting, StreamCreationSetting  # noqa: TC001 - Pydantic resolves at runtime.


class ComparisonCategory(StrEnum):
    """Stable order of the independently pageable SDK result categories."""

    VHOSTS = "vhosts"
    QUEUES = "queues"
    EXCHANGES = "exchanges"
    SHOVELS = "shovels"
    REGULAR_POLICIES = "regular_policies"
    OPERATOR_POLICIES = "operator_policies"
    BINDINGS = "bindings"
    POLICY_SELECTIONS = "policy_selections"
    EFFECTIVE_QUEUE_SETTINGS = "effective_queue_settings"
    STREAM_EVIDENCE_CHANGED = "stream_evidence_changed"
    STREAM_EVIDENCE_CONFLICTS = "stream_evidence_conflicts"
    STREAM_EVIDENCE_UNAVAILABLE = "stream_evidence_unavailable"
    VHOST_CAPACITY = "vhost_capacity"
    QUORUM_PLACEMENT = "quorum_placement"
    QUORUM_DOMAINS = "quorum_domains"
    QUORUM_SCENARIO = "quorum_scenario"
    PUBLICATION_QUEUES = "publication_queues"
    PUBLICATION_BEFORE_ISSUES = "publication_before_issues"
    PUBLICATION_AFTER_ISSUES = "publication_after_issues"
    PRINCIPALS = "principals"


class QueueSettingName(StrEnum):
    """Allowlisted SDK setting names for shared queues."""

    MESSAGE_TTL_MS = "message_ttl_ms"
    QUEUE_EXPIRY_MS = "queue_expiry_ms"
    MAX_LENGTH = "max_length"
    MAX_LENGTH_BYTES = "max_length_bytes"
    OVERFLOW = "overflow"
    STREAM_MAX_AGE_MS = "stream_max_age_ms"
    STREAM_MAX_LENGTH_BYTES = "stream_max_length_bytes"
    DEAD_LETTER_EXCHANGE = "dead_letter_exchange"
    DELIVERY_LIMIT = "delivery_limit"
    DELIVERY_COUNT_BASIS = "delivery_count_basis"
    DELAYED_RETRY_TYPE = "delayed_retry_type"
    DELAYED_RETRY_MIN = "delayed_retry_min"
    DELAYED_RETRY_MAX = "delayed_retry_max"
    CONSUMER_TIMEOUT = "consumer_timeout"
    CONSUMER_DISCONNECTED_TIMEOUT = "consumer_disconnected_timeout"
    EFFECTIVE_DEAD_LETTER_STRATEGY = "effective_dead_letter_strategy"


class QueueIdentity(CamelModel):
    """An exact queue name with its virtual host."""

    model_config = ConfigDict(extra="forbid")
    vhost: str
    name: str


class ExpectationInput(CamelModel):
    """One publication and queue-set condition evaluated on both captures."""

    model_config = ConfigDict(extra="forbid")
    origin_vhost: str
    origin_exchange: str
    routing_key: str | None
    expectation: RoutingConditionKind
    queues: tuple[QueueIdentity, ...]


class PolicyCheckInput(CamelModel):
    """One exact queue identity and its ordered policy conditions."""

    model_config = ConfigDict(extra="forbid")
    vhost: str
    queue_name: str = Field(min_length=1)
    conditions: PolicyCheckConditions


class ResourceIdentity(CamelModel):
    """Safe resource label independent of a workbench graph."""

    vhost: str | None
    name: str | None
    kind: NodeKind


class DeclarationRow(CamelModel):
    """Declaration identity and allowlisted field names without field values."""

    type: Literal["declaration"] = "declaration"
    change: Literal["added", "removed", "attributes"]
    vhost: str | None
    name: str | None
    changed_fields: tuple[str, ...] = ()
    indeterminate_fields: tuple[str, ...] = ()


class BindingRow(CamelModel):
    """One binding difference with safe endpoints and routing key."""

    type: Literal["binding"] = "binding"
    change: Literal["added", "removed"]
    source: ResourceIdentity
    target: ResourceIdentity
    routing_key: str | None


class SelectionObservation(CamelModel):
    """One observed selector, including absence and unavailable evidence."""

    status: PolicySelectionStatus
    policy_name: str | None


class PolicySelectionRow(CamelModel):
    """Before and after observations for the same resource and selector kind."""

    type: Literal["policy_selection"] = "policy_selection"
    change: Literal["changed", "unavailable"]
    resource: ResourceIdentity
    policy_kind: PolicyKind
    before: SelectionObservation
    after: SelectionObservation


class QueueSettingIdentity(CamelModel):
    """Queue identity with nullable fields for withheld capture text."""

    vhost: str | None
    name: str | None


class QueueSettingRow(CamelModel):
    """One effective setting difference or unresolved comparison for a shared queue."""

    type: Literal["effective_queue_setting"] = "effective_queue_setting"
    change: Literal["changed", "unavailable"]
    queue: QueueSettingIdentity
    setting: QueueSettingName
    before: QueueLimitSetting[str]
    after: QueueLimitSetting[str]


class StreamEvidenceRow(CamelModel):
    """One shared stream setting's evidence before and after the capture."""

    type: Literal["stream_evidence"] = "stream_evidence"
    queue: QueueSettingIdentity
    setting: Literal["stream_initial_offset", "stream_max_segment_size_bytes"]
    before: StreamCreationSetting
    after: StreamCreationSetting


type VhostCapacityField = Literal["max_queues", "max_connections", "captured_queue_count"]


class VhostCapacitySide(CamelModel):
    """Captured caps, count, and SDK difference as lossless decimal text."""

    max_queues: ConfiguredVhostCap
    max_connections: ConfiguredVhostCap
    captured_queue_count: str | None
    queue_limit_minus_captured_count: str | None


class VhostCapacityRow(CamelModel):
    """One virtual host's independent changes and evidence gaps."""

    type: Literal["vhost_capacity"] = "vhost_capacity"
    vhost: str | None
    before: VhostCapacitySide | None
    after: VhostCapacitySide | None
    changed_fields: tuple[VhostCapacityField, ...]
    indeterminate_fields: tuple[VhostCapacityField, ...]
    declaration_change: Literal["added", "removed"] | None


class SideGaps(CamelModel):
    """Independent SDK evidence gaps for the two captures."""

    before_gaps: tuple[ComparisonGap, ...]
    after_gaps: tuple[ComparisonGap, ...]


class PermissionComparisonEvidence(CamelModel):
    """Capture-wide evidence for each independent declaration section."""

    ordinary: SideGaps
    topic: SideGaps
    users: SideGaps


class GrantExposureCounts(CamelModel):
    """SDK counts for the principal in shared virtual hosts."""

    ordinary_grants: int | None
    topic_grants: int | None
    ordinary_wildcards: int | None
    topic_wildcards: int | None


class ManagementTagSummary(SideGaps):
    """Bounded cluster-level evidence for one principal's tags."""

    before_count: int | None
    after_count: int | None
    added_count: int | None
    removed_count: int | None


class PrincipalComparisonRow(CamelModel):
    """A principal's bounded summary and report-local detail selector."""

    type: Literal["principal"] = "principal"
    principal_index: int
    name: str | None
    before: GrantExposureCounts
    after: GrantExposureCounts
    ordinary_row_count: int
    topic_row_count: int
    tag_row_count: int
    management_tags: ManagementTagSummary | None


type ComparisonRow = (
    DeclarationRow
    | BindingRow
    | PolicySelectionRow
    | QueueSettingRow
    | StreamEvidenceRow
    | VhostCapacityRow
    | QuorumPlacementRow
    | QuorumDomainRow
    | QuorumScenarioRow
    | PublicationChangeRow
    | PublicationIssueRow
    | PrincipalComparisonRow
)


class ReportRow(CamelModel):
    """One tagged row in the indexed result file."""

    row: ComparisonRow = Field(discriminator="type")


class StoredPrincipalRow(CamelModel):
    """Add the principal's start in the detail segment of the same report."""

    row: PrincipalComparisonRow
    detail_offset: int


class PrincipalDetailKind(StrEnum):
    """Independently pageable evidence for one captured principal."""

    ORDINARY = "ordinary"
    TOPIC = "topic"
    MANAGEMENT_TAGS = "management_tags"


type GrantField = Literal["configure", "write", "read"]
type GrantSideStatus = Literal["not_captured", "absent", "captured", "conflicting"]
type GrantChangeKind = Literal["added", "removed", "changed", "ambiguous"]


class GrantFieldChange(CamelModel):
    """One SDK field edit with explicit omission and wildcard transition flags."""

    field: GrantField
    before: str | None
    after: str | None
    before_omitted: bool
    after_omitted: bool
    entered_wildcard: bool
    left_wildcard: bool


class GrantIdentity(CamelModel):
    """Scope of a captured grant, with independent safe display of each name."""

    vhost: str | None
    exchange: str | None


class GrantChangeRow(GrantIdentity):
    """The SDK's classification and known edits for one grant identity."""

    type: Literal["grant_change"] = "grant_change"
    change: GrantChangeKind
    before_status: GrantSideStatus
    after_status: GrantSideStatus
    fields: tuple[GrantFieldChange, ...]


class CandidatePattern(CamelModel):
    """One allowlisted field from an ambiguous grant candidate."""

    field: GrantField
    text: str | None
    is_wildcard: bool


class GrantCandidateRow(GrantIdentity):
    """A candidate on one side without implying a match across captures."""

    type: Literal["grant_candidate"] = "grant_candidate"
    side: Literal["before", "after"]
    candidate_number: int
    candidate_count: int
    patterns: tuple[CandidatePattern, ...]


class TagMembershipRow(CamelModel):
    """Cluster-level tag evidence kept separately from vhost-scoped grants."""

    type: Literal["tag"] = "tag"
    change: Literal["added", "removed", "captured_before", "captured_after"]
    name: str | None


type PrincipalDetailRow = GrantChangeRow | GrantCandidateRow | TagMembershipRow


class StoredPrincipalDetailRow(CamelModel):
    """One independently indexed detail row."""

    row: PrincipalDetailRow = Field(discriminator="type")


class CategorySummary(CamelModel):
    """Count and evidence coverage for a fixed comparison category."""

    category: ComparisonCategory
    count: int
    indeterminate: bool
    before_gaps: tuple[ComparisonGap, ...]
    after_gaps: tuple[ComparisonGap, ...]


class RoutingOutcome(CamelModel):
    """Bounded verdict evidence from one side, including missing evidence."""

    verdict: RoutingVerdict
    gaps: tuple[ComparisonGap, ...]
    origin_status: RoutingOriginStatus | None
    open_branch: bool | None
    uncertainties: tuple[RoutingUncertainty, ...]


class RoutingComparison(CamelModel):
    """Verdicts for the same expectation on both captures."""

    before: RoutingOutcome
    after: RoutingOutcome


class PolicyOutcome(CamelModel):
    """One side's verdict, ordered captured evidence, and SDK gaps."""

    verdict: RoutingVerdict
    gaps: tuple[ComparisonGap, ...]
    conditions: tuple[PolicyConditionEvidence, ...]


class PolicyComparison(CamelModel):
    """Outcomes of the same policy check on both staged captures."""

    before: PolicyOutcome
    after: PolicyOutcome


class ComparisonSummary(CamelModel):
    """Fixed-size summary persisted at the start of the indexed report."""

    cluster_identity: Literal["captured", "confirmed"]
    categories: tuple[CategorySummary, ...]
    routing: RoutingComparison | None
    policy_check: PolicyComparison | None = None
    permission_operation: PermissionExampleComparison | None = None
    publication_reachability: PublicationComparison | None = None
    permission_evidence: PermissionComparisonEvidence


class StoredComparisonSummary(ComparisonSummary):
    """Count internal detail rows without putting names or offsets in the API header."""

    principal_detail_count: int


class ComparisonResponse(ComparisonSummary):
    """New report ID and its initial expiry."""

    comparison_id: str
    expires_at: datetime


class ComparisonPageQuery(StrictQuery):
    """Select a category and bounded page within one comparison."""

    category: ComparisonCategory
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class ComparisonPage(CamelModel):
    """A stable page of one category in an owned comparison."""

    comparison_id: str
    category: ComparisonCategory
    expires_at: datetime
    offset: int
    limit: int
    total: int
    items: tuple[ComparisonRow, ...]


class PrincipalDetailQuery(StrictQuery):
    """Page one principal's comparison evidence using only non-sensitive selectors."""

    kind: PrincipalDetailKind
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class PrincipalComparisonPage(CamelModel):
    """One stable page of a principal's owned comparison evidence."""

    comparison_id: str
    principal_index: int
    kind: PrincipalDetailKind
    expires_at: datetime
    offset: int
    limit: int
    total: int
    items: tuple[PrincipalDetailRow, ...]
