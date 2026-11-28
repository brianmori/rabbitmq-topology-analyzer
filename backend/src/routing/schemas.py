"""Safe request, result, and retention DTOs for a routing expectation."""

from datetime import datetime  # noqa: TC003 - Pydantic resolves this at runtime.
from typing import Literal

from pydantic import ConfigDict, Field
from rabbitmq_management_sdk.topology import (  # noqa: TC002 - Pydantic resolves these enums at runtime.
    NodeKind,
    RoutingConditionKind,
    RoutingOriginStatus,
    RoutingUncertainty,
    RoutingVerdict,
)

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


class RoutingRunResponse(CamelModel):
    """Caller-owned routing expectation run resource."""

    run_id: str
    operation: Literal[OperationKind.ROUTING_EXPECTATION]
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
    result: RoutingResult | None


class StoredRoutingEnvelope(CamelModel):
    """Versioned file holding the completed run's safe result."""

    schema_version: Literal[1]
    operation: Literal[OperationKind.ROUTING_EXPECTATION]
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    parameters: RoutingSelection
    result: RoutingResult
