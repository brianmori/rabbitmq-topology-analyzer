"""Allowlisted presentation of an offline publication and its route evidence."""

from typing import Literal

from rabbitmq_management_sdk.topology import (  # noqa: TC002 - Pydantic resolves these enums.
    NodeKind,
    PublicationQueueStatus,
    RoutingUncertainty,
)

from core.schemas import CamelModel
from topology.permission_operation_schemas import PermissionExplanation  # noqa: TC001 - Pydantic resolves at runtime.

type PublicationPageKind = Literal["queues", "issues"]
type StructuralDestination = Literal["established", "conditional"]


class PublicationResource(CamelModel):
    """Display identity for a routing resource, including evidence-only targets."""

    vhost: str | None
    name: str | None
    kind: NodeKind


class PublicationSummary(CamelModel):
    """Bounded permission and routing evidence for one publication."""

    origin: PublicationResource
    permission: PermissionExplanation
    open_branch: bool
    established_count: int
    conditional_count: int
    reachable_count: int


class PublicationQueueRow(CamelModel):
    """One SDK queue status and optional navigation on the authorized snapshot."""

    type: Literal["publication_queue"] = "publication_queue"
    queue: PublicationResource
    status: PublicationQueueStatus
    structural: StructuralDestination | None
    node_id: str | None


class PublicationIssueRow(CamelModel):
    """One SDK routing issue with a displayable identity."""

    type: Literal["publication_issue"] = "publication_issue"
    resource: PublicationResource
    reason: RoutingUncertainty


class PublicationPage(CamelModel):
    """One bounded page of the selected evidence collection."""

    kind: PublicationPageKind
    offset: int
    limit: int
    total: int
    items: tuple[PublicationQueueRow | PublicationIssueRow, ...]


class PublicationResponse(CamelModel):
    """Evidence on the requested revision, with one page of rows."""

    snapshot_revision: str
    publication: PublicationSummary
    page: PublicationPage
