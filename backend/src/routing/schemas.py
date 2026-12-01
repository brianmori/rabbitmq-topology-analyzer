"""Safe request, result, and retention DTOs for a routing expectation."""

from datetime import datetime  # noqa: TC003 - Pydantic resolves this at runtime.
from typing import Annotated, Literal

from pydantic import ConfigDict, Field, StringConstraints
from rabbitmq_management_sdk.topology import (  # noqa: TC002 - Pydantic resolves these enums at runtime.
    DeadLetterCoverageStatus,
    DeadLetterUncertainty,
    NodeKind,
    RoutingConditionKind,
    RoutingOriginStatus,
    RoutingStatus,
    RoutingUncertainty,
    RoutingVerdict,
)

from core.query import SnapshotRevisionQuery
from core.schemas import CamelModel
from core.state import AnalysisSource  # noqa: TC001 - Pydantic resolves this at runtime.
from jobs.models import OperationKind, RunStatus  # noqa: TC001 - Pydantic resolves these enums at runtime.


class RoutingSelection(CamelModel):
    """Wire IDs and key context for one publication expectation."""

    model_config = ConfigDict(extra="forbid")

    origin_node_id: str
    routing_key: str | None
    expectation: RoutingConditionKind
    queue_node_ids: tuple[str, ...]


class RoutingStartRequest(RoutingSelection):
    """Evaluate the selection against one exact, authorized snapshot."""

    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")


MAX_ROUTING_CHECKS = 20
type RoutingCheckName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)
]


class NamedRoutingSelection(RoutingSelection):
    """One named check in the submitted order."""

    name: RoutingCheckName


class RoutingBatchParameters(CamelModel):
    """An ordered, bounded list of publication expectations."""

    model_config = ConfigDict(extra="forbid")

    checks: tuple[NamedRoutingSelection, ...] = Field(min_length=1, max_length=MAX_ROUTING_CHECKS)


class RoutingBatchStartRequest(RoutingBatchParameters):
    """Evaluate all checks against one exact, authorized snapshot."""

    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")


class RoutingResource(CamelModel):
    """Vhost-qualified resource identity from public SDK evidence."""

    node_id: str
    vhost: str
    name: str
    kind: NodeKind


class RoutingReason(CamelModel):
    """Closed uncertainty code attached to one SDK resource."""

    resource: RoutingResource
    reason: RoutingUncertainty


class RoutingResult(CamelModel):
    """One submitted expectation and its SDK destination evidence."""

    origin: RoutingResource
    routing_key: str | None
    expectation: RoutingConditionKind
    queues: tuple[RoutingResource, ...]
    verdict: RoutingVerdict
    origin_status: RoutingOriginStatus
    established_destinations: tuple[RoutingResource, ...]
    conditional_destinations: tuple[RoutingResource, ...]
    open_branch: bool
    issues: tuple[RoutingReason, ...]


class RoutingRunError(CamelModel):
    """Safe terminal worker failure."""

    code: str
    message: str


class RoutingRunBase(CamelModel):
    """Shared lifecycle fields for caller-owned routing runs."""

    run_id: str
    status: RunStatus
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None
    heartbeat_expires_at: datetime | None
    result_expires_at: datetime | None
    error: RoutingRunError | None


class RoutingRunResponse(RoutingRunBase):
    """Caller-owned single expectation run resource."""

    operation: Literal[OperationKind.ROUTING_EXPECTATION]
    result: RoutingResult | None


class NamedRoutingResult(RoutingResult):
    """Safe destination evidence for one named check."""

    name: RoutingCheckName


class RoutingBatchResult(CamelModel):
    """Safe destination evidence in the order the checks were submitted."""

    checks: tuple[NamedRoutingResult, ...] = Field(min_length=1, max_length=MAX_ROUTING_CHECKS)


class RoutingBatchRunResponse(RoutingRunBase):
    """Caller-owned batch expectation run resource."""

    operation: Literal[OperationKind.ROUTING_EXPECTATION_BATCH]
    result: RoutingBatchResult | None


class StoredRoutingEnvelope(CamelModel):
    """Versioned file holding the completed run's safe result."""

    schema_version: Literal[1]
    operation: Literal[OperationKind.ROUTING_EXPECTATION]
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    parameters: RoutingSelection
    result: RoutingResult


class StoredRoutingBatchEnvelope(CamelModel):
    """Versioned file holding the complete batch's safe evidence."""

    schema_version: Literal[1]
    operation: Literal[OperationKind.ROUTING_EXPECTATION_BATCH]
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    parameters: RoutingBatchParameters
    result: RoutingBatchResult


class RoutingCoverageParameters(CamelModel):
    """The shared routing-key context for every exchange."""

    model_config = ConfigDict(extra="forbid")

    routing_key: str | None


class RoutingCoverageStartRequest(RoutingCoverageParameters):
    """Run exchange routing coverage for one exact snapshot."""

    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")


class RoutingCoverageResult(CamelModel):
    """Small summary for the completed run resource."""

    routing_key: str | None
    exchange_count: int = Field(ge=0)


class RoutingCoverageRunResponse(RoutingRunBase):
    """Caller-owned run with the submitted key and pageable result count."""

    operation: Literal[OperationKind.EXCHANGE_ROUTING_COVERAGE]
    result: RoutingCoverageResult | None


class StoredRoutingCoverageMetadata(CamelModel):
    """Versioned metadata preceding the retained coverage rows."""

    schema_version: Literal[1]
    operation: Literal[OperationKind.EXCHANGE_ROUTING_COVERAGE]
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    parameters: RoutingCoverageParameters
    result: RoutingCoverageResult


class RoutingCoverageExchange(CamelModel):
    """Exchange identity and the unmodified SDK coverage status."""

    exchange: RoutingResource
    status: RoutingStatus


class RoutingCoverageEvidence(CamelModel):
    """The SDK's known initial destinations and uncertainty reasons."""

    destinations: tuple[RoutingResource, ...]
    issues: tuple[RoutingReason, ...]


class RoutingCoverageRow(RoutingCoverageExchange, RoutingCoverageEvidence):
    """One exchange and its safe evidence for the selected key."""


class StoredRoutingCoverageRowIndex(RoutingCoverageExchange):
    """Fields needed to match a row and skip its evidence cheaply."""

    evidence_size: int = Field(gt=0)


class RoutingCoveragePageQuery(SnapshotRevisionQuery):
    """Filter retained results before applying the page window."""

    search: str = ""
    vhost: str | None = None
    status: RoutingStatus | None = None
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=50, ge=1, le=100)


class RoutingCoveragePage(CamelModel):
    """A stable page in SDK exchange order."""

    run_id: str
    snapshot_revision: str
    routing_key: str | None
    offset: int
    limit: int
    total: int
    items: tuple[RoutingCoverageRow, ...]


class DeadLetterCoverageStartRequest(CamelModel):
    """Run dead-letter coverage on the full selected snapshot."""

    model_config = ConfigDict(extra="forbid")

    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")


class DeadLetterCoverageResult(CamelModel):
    """Small summary for the completed run resource."""

    queue_count: int = Field(ge=0)


class DeadLetterCoverageRunResponse(RoutingRunBase):
    """Caller-owned dead-letter coverage run."""

    operation: Literal[OperationKind.DEAD_LETTER_COVERAGE]
    result: DeadLetterCoverageResult | None


class StoredDeadLetterCoverageMetadata(CamelModel):
    """Versioned metadata preceding the retained queue rows."""

    schema_version: Literal[1]
    operation: Literal[OperationKind.DEAD_LETTER_COVERAGE]
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    parameters: dict[str, object] = Field(max_length=0)
    result: DeadLetterCoverageResult


class DeadLetterCoverageIssue(CamelModel):
    """SDK uncertainty and the resource it concerns."""

    resource: RoutingResource
    reason: DeadLetterUncertainty


class DeadLetterCoverageRow(CamelModel):
    """Allowlisted effective configuration and routing evidence for one queue."""

    queue: RoutingResource
    status: DeadLetterCoverageStatus
    dead_letter_exchange: RoutingResource | None
    routing_key: str | None
    destinations: tuple[RoutingResource, ...]
    issues: tuple[DeadLetterCoverageIssue, ...]


class DeadLetterCoveragePageQuery(SnapshotRevisionQuery):
    """Bound the number of queues in a result page."""

    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=50, ge=1, le=100)


class DeadLetterCoveragePage(CamelModel):
    """A stable page in SDK queue order."""

    run_id: str
    snapshot_revision: str
    offset: int
    limit: int
    total: int
    items: tuple[DeadLetterCoverageRow, ...]
