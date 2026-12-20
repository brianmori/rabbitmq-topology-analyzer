"""Adapt the public SDK's offline permission example to safe report evidence."""

from typing import TYPE_CHECKING

from rabbitmq_management_sdk.topology import (
    NodeKind,
    PermissionOperationBatch,
    PermissionOperationQuestion,
)

from topology.permission_operation_schemas import (
    ConsumeExample,
    PermissionCheckEvidence,
    PermissionExplanation,
    PermissionResourceEvidence,
    PermissionResourceIdentity,
    PublishExample,
)

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import (
        NodeId,
        PermissionOperationCheck,
        PermissionOperationResult,
    )

    from core.capture_text import CaptureDisplay
    from topology.permission_operation_schemas import PermissionExample


def build_permission_batch(example: PermissionExample) -> PermissionOperationBatch:
    """Assert the displayed protocol and authorization assumptions for one example."""
    question = PermissionOperationQuestion(
        principal=example.principal,
        vhost=example.vhost,
        operation=example.operation,
        exchange=example.exchange if not isinstance(example, ConsumeExample) else None,
        queue=example.queue if not isinstance(example, PublishExample) else None,
        routing_key=example.routing_key if not isinstance(example, ConsumeExample) else None,
    )
    return PermissionOperationBatch(
        protocol="amqp091",
        authorization_backend="rabbit_auth_backend_internal",
        questions=(question,),
    )


def _identity(resource: NodeId, display: CaptureDisplay) -> PermissionResourceIdentity:
    kind = resource.kind
    if kind is not NodeKind.EXCHANGE and kind is not NodeKind.QUEUE:
        raise ValueError("Unexpected permission resource kind")
    return PermissionResourceIdentity(
        vhost=display(resource.vhost), name=display(resource.name), kind=kind
    )


def _check(check: PermissionOperationCheck, display: CaptureDisplay) -> PermissionCheckEvidence:
    original_pattern = check.pattern
    subject = display(check.subject)
    pattern = display(original_pattern)
    return PermissionCheckEvidence(
        resource=_identity(check.resource, display),
        grant_kind=check.source.kind,
        field=check.field,
        subject=subject,
        subject_omitted=check.subject is not None and subject is None,
        pattern=pattern,
        pattern_omitted=original_pattern is not None and pattern is None,
        status=check.status,
        gaps=check.gaps,
    )


def project_permission_explanation(
    result: PermissionOperationResult, display: CaptureDisplay
) -> PermissionExplanation:
    """Preserve SDK decisions and order while withholding sensitive text and candidates."""
    return PermissionExplanation(
        operation=result.question.operation,
        status=result.status,
        applicability=result.applicability,
        resources=tuple(
            PermissionResourceEvidence(
                resource=_identity(row.identity, display),
                captured=row.captured,
                exchange_type=display(row.exchange_type),
                internal=row.internal,
                gaps=row.gaps,
            )
            for row in result.resources
        ),
        checks=tuple(_check(check, display) for check in result.checks),
        gaps=result.gaps,
    )
