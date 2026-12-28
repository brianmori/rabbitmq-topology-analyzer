"""Allowlisted quorum placement, majority, and scenario evidence."""

from typing import Annotated, Literal

from pydantic import ConfigDict, Field, StringConstraints

from core.query import SnapshotRevisionQuery
from core.schemas import CamelModel
from core.state import AnalysisSource  # noqa: TC001 - Pydantic resolves this at runtime.
from jobs.models import OperationKind  # noqa: TC001 - Pydantic resolves this at runtime.
from jobs.schemas import RunResponse
from topology.schemas import QueueLimitSetting  # noqa: TC001 - Pydantic resolves this at runtime.

type BrokerNode = Annotated[str, StringConstraints(min_length=1)]
type DomainName = Annotated[str, StringConstraints(min_length=1, max_length=120)]
type NodeTagBroker = Annotated[str, StringConstraints(min_length=1, max_length=512)]


class QuorumDomainAssignment(CamelModel):
    """One exact captured broker and its user-supplied failure domain."""

    model_config = ConfigDict(extra="forbid")

    broker: BrokerNode
    domain: DomainName


class QuorumNodeTagObservation(CamelModel):
    """An offline tag key and its captured or explicitly unknown value."""

    model_config = ConfigDict(extra="forbid")

    broker: NodeTagBroker
    key: DomainName
    value: DomainName | None


class QuorumParameters(CamelModel):
    """Independent manual failure inputs and offline tag observations."""

    model_config = ConfigDict(extra="forbid")

    failed_nodes: tuple[BrokerNode, ...] = ()
    failed_domains: tuple[DomainName, ...] = ()
    failure_domains: tuple[QuorumDomainAssignment, ...] = ()
    node_tags: tuple[QuorumNodeTagObservation, ...] = Field(default=(), max_length=200)


class QuorumStartRequest(QuorumParameters):
    """Run quorum resilience on one exact snapshot."""

    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")


class QuorumResult(CamelModel):
    """Summary with broker choices and validated, evaluated inputs."""

    queue_count: int = Field(ge=0)
    broker_nodes: tuple[str, ...]
    failed_nodes: tuple[BrokerNode, ...]
    failed_domains: tuple[DomainName, ...]
    failure_domains: tuple[QuorumDomainAssignment, ...]
    node_tags: tuple[QuorumNodeTagObservation, ...]


class QuorumRunResponse(RunResponse):
    """Caller-owned quorum resilience run."""

    operation: Literal[OperationKind.QUORUM_RESILIENCE]
    parameters: QuorumParameters
    broker_nodes: tuple[str, ...] | None = None
    result: QuorumResult | None = None


class StoredQuorumMetadata(CamelModel):
    """Versioned metadata preceding the retained queue evidence."""

    schema_version: Literal[1]
    operation: Literal[OperationKind.QUORUM_RESILIENCE]
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    parameters: QuorumParameters
    result: QuorumResult


class QuorumImpact(CamelModel):
    """The SDK's hypothetical result, using the original group majority."""

    leader_failed: bool | None
    failed_members: tuple[str | None, ...] | None
    unmapped_members: tuple[str | None, ...] | None
    member_majority_after_failure: bool | None
    observed_online_majority_after_failure: bool | None
    observed_failure_margin_after_failure: int | None


class QuorumTagEvidence(CamelModel):
    """Allowlisted SDK evidence for the queue's exact current key."""

    broker: str | None
    key: str | None
    value: str | None
    value_omitted: bool


class QuorumPlacementGroup(CamelModel):
    """Replicas with one captured tag value and the SDK's separate loss model."""

    domain: str | None
    members: tuple[str | None, ...]
    leader: str | None
    online_members: tuple[str | None, ...] | None
    remaining_member_count: int | None
    remaining_online_count: int | None
    loss: QuorumImpact


class QuorumPlacementDomains(CamelModel):
    """Groups and incomplete evidence for one queue's placement tag."""

    groups: tuple[QuorumPlacementGroup, ...]
    unmapped_members: tuple[str | None, ...] | None
    conflicting_members: tuple[str | None, ...]
    evidence: tuple[QuorumTagEvidence, ...]


class QuorumQueueRow(CamelModel):
    """Captured placement and majority evidence linked to the graph queue."""

    node_id: str
    name: str
    vhost: str
    members: tuple[str | None, ...] | None
    leader: str | None
    online_members: tuple[str | None, ...] | None
    required_majority: int | None
    observed_online_majority: bool | None
    observed_failure_margin: int | None
    member_placement_tag: QueueLimitSetting[str]
    placement_domains: QuorumPlacementDomains | None
    impact: QuorumImpact | None


class QuorumPageQuery(SnapshotRevisionQuery):
    """Bound the number of queues in one result page."""

    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)


class QuorumPage(CamelModel):
    """A page of captured and hypothetical evidence in SDK queue order."""

    run_id: str
    snapshot_revision: str
    offset: int
    limit: int
    total: int
    items: tuple[QuorumQueueRow, ...]
