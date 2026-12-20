"""Project the SDK's quorum comparison into independently paged evidence."""

from typing import TYPE_CHECKING

from comparisons.quorum_schemas import (
    QuorumComparisonQueue,
    QuorumDeclarationChange,
    QuorumDomainRow,
    QuorumEvidenceField,
    QuorumFieldChanges,
    QuorumPlacementRow,
    QuorumPlacementSide,
    QuorumScenarioRow,
    QuorumScenarioSide,
)

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import (
        NodeId,
        QuorumEvidenceChanges,
        QuorumFailureDomainChange,
        QuorumPlacementEvidence,
        QuorumQueueFailureChange,
        QuorumQueueFailureImpact,
        QuorumQueueResilienceChange,
    )

    from core.capture_text import CaptureDisplay


def _fields(fields: QuorumEvidenceChanges) -> QuorumFieldChanges:
    def labels(names: tuple[str, ...]) -> tuple[QuorumEvidenceField, ...]:
        return tuple(QuorumEvidenceField(name) for name in names if name in QuorumEvidenceField)

    return QuorumFieldChanges(
        changed=labels(fields.changed),
        gained=labels(fields.gained),
        lost=labels(fields.lost),
        unavailable=labels(fields.unavailable),
    )


def _names(names: tuple[str, ...] | None, display: CaptureDisplay) -> tuple[str | None, ...] | None:
    return tuple(display(name) for name in names) if names is not None else None


def _queue(queue: NodeId, display: CaptureDisplay) -> QuorumComparisonQueue:
    return QuorumComparisonQueue(vhost=display(queue.vhost), name=display(queue.name))


def _placement(
    side: QuorumPlacementEvidence | None, display: CaptureDisplay
) -> QuorumPlacementSide | None:
    if side is None:
        return None
    placement = side.placement
    leader = display(placement.leader)
    return QuorumPlacementSide(
        members=_names(placement.members, display),
        online_members=_names(placement.online_members, display),
        leader=leader,
        leader_omitted=placement.leader is not None and leader is None,
        required_majority=side.required_majority,
        observed_failure_margin=side.observed_failure_margin,
    )


def quorum_placement_row(
    row: QuorumQueueResilienceChange, display: CaptureDisplay
) -> QuorumPlacementRow:
    """Preserve SDK side availability, declaration change and membership edits."""
    declaration = row.declaration
    return QuorumPlacementRow(
        queue=_queue(row.queue, display),
        before=_placement(row.before, display),
        after=_placement(row.after, display),
        members_joined=_names(row.members_joined, display),
        members_left=_names(row.members_left, display),
        fields=_fields(row.fields),
        declaration=QuorumDeclarationChange(
            kind=declaration.kind,
            before_type=display(declaration.before_type),
            after_type=display(declaration.after_type),
        )
        if declaration is not None
        else None,
    )


def quorum_domain_row(row: QuorumFailureDomainChange, display: CaptureDisplay) -> QuorumDomainRow:
    """Display each side's assignment independently of the other side."""
    before = display(row.before)
    after = display(row.after)
    return QuorumDomainRow(
        broker=display(row.broker),
        before=before,
        after=after,
        before_omitted=row.before is not None and before is None,
        after_omitted=row.after is not None and after is None,
    )


def _impact(
    side: QuorumQueueFailureImpact | None, display: CaptureDisplay
) -> QuorumScenarioSide | None:
    if side is None:
        return None
    return QuorumScenarioSide(
        affected=side.affected,
        leader_failed=side.leader_failed,
        failed_members=_names(side.failed_members, display),
        unmapped_members=_names(side.unmapped_members, display),
        member_majority_after_failure=side.member_majority_after_failure,
        observed_online_majority_after_failure=side.observed_online_majority_after_failure,
        observed_failure_margin_after_failure=side.observed_failure_margin_after_failure,
    )


def quorum_scenario_row(
    row: QuorumQueueFailureChange, display: CaptureDisplay
) -> QuorumScenarioRow:
    """Preserve the evaluator outcomes and confirmed majority losses from the SDK."""
    return QuorumScenarioRow(
        queue=_queue(row.queue, display),
        before=_impact(row.before, display),
        after=_impact(row.after, display),
        fields=_fields(row.fields),
        member_majority_lost=row.member_majority_lost,
        observed_online_majority_lost=row.observed_online_majority_lost,
    )
