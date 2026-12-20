"""Private, graph-independent publication comparison projections."""

from typing import Literal

from rabbitmq_management_sdk.topology import PublicationQueueStatus  # noqa: TC002 - Pydantic resolves at runtime.

from core.schemas import CamelModel
from topology.publication_schemas import (  # noqa: TC001 - Pydantic resolves at runtime.
    PublicationResource,
    PublicationSummary,
    StructuralDestination,
)

type PublicationChange = Literal["gained", "lost", "undetermined"]


class PublicationChangeRow(CamelModel):
    """One SDK queue comparison with independent structural and permission evidence."""

    type: Literal["publication_change"] = "publication_change"
    queue: PublicationResource
    before: PublicationQueueStatus
    after: PublicationQueueStatus
    before_structural: StructuralDestination | None
    after_structural: StructuralDestination | None
    change: PublicationChange | None


class PublicationComparison(CamelModel):
    """Bounded results for the same publication on both captures."""

    before: PublicationSummary
    after: PublicationSummary
    gained_count: int
    lost_count: int
    undetermined_count: int
