"""Closed request and display shapes for one offline AMQP permission example."""

from typing import Annotated, Literal

from pydantic import ConfigDict, Field, StringConstraints
from rabbitmq_management_sdk.topology import (  # noqa: TC002 - Pydantic resolves SDK enums.
    NodeKind,
    PermissionCheckStatus,
    PermissionOperationApplicability,
    PermissionOperationGap,
    PermissionOperationStatus,
)

from core.schemas import CamelModel

type PermissionCommand = Literal["basic.publish", "basic.consume", "queue.bind"]
type ExampleText = Annotated[str, StringConstraints(max_length=4096)]


class _ExampleScope(CamelModel):
    model_config = ConfigDict(extra="forbid")

    principal: ExampleText
    vhost: ExampleText


class PublishExample(_ExampleScope):
    """One publication with a concrete or unspecified effective key."""

    operation: Literal["basic.publish"]
    exchange: ExampleText
    routing_key: ExampleText | None = None


class ConsumeExample(_ExampleScope):
    """One consumer on an exact queue."""

    operation: Literal["basic.consume"]
    queue: ExampleText


class BindExample(_ExampleScope):
    """One queue binding with a concrete or unspecified binding key."""

    operation: Literal["queue.bind"]
    exchange: ExampleText
    queue: ExampleText
    routing_key: ExampleText | None = None


type PermissionExample = Annotated[
    PublishExample | ConsumeExample | BindExample, Field(discriminator="operation")
]


class PermissionResourceIdentity(CamelModel):
    """Vhost-qualified display evidence with no graph or cluster identifier."""

    vhost: str | None
    name: str | None
    kind: Literal[NodeKind.EXCHANGE, NodeKind.QUEUE]


class PermissionResourceEvidence(CamelModel):
    """Captured declaration evidence used by the SDK to assess applicability."""

    resource: PermissionResourceIdentity
    captured: bool
    exchange_type: str | None
    internal: bool | None
    gaps: tuple[PermissionOperationGap, ...]


class PermissionCheckEvidence(CamelModel):
    """One ordered check without the raw grant candidates."""

    resource: PermissionResourceIdentity
    grant_kind: Literal["ordinary", "topic"]
    field: Literal["read", "write"]
    subject: str | None
    subject_omitted: bool
    pattern: str | None
    pattern_omitted: bool
    status: PermissionCheckStatus
    gaps: tuple[PermissionOperationGap, ...]


class PermissionExplanation(CamelModel):
    """Separate SDK permission and applicability evidence for one command."""

    operation: PermissionCommand
    status: PermissionOperationStatus
    applicability: PermissionOperationApplicability
    resources: tuple[PermissionResourceEvidence, ...]
    checks: tuple[PermissionCheckEvidence, ...]
    gaps: tuple[PermissionOperationGap, ...]


class PermissionExplanationResponse(CamelModel):
    """An explanation on the exact authorized capture revision."""

    snapshot_revision: str
    explanation: PermissionExplanation


class PermissionExampleComparison(CamelModel):
    """The SDK's three-state change and both bounded explanations."""

    changed: bool | None
    before: PermissionExplanation
    after: PermissionExplanation
