"""Call the published SDK and project its quorum resilience evidence."""

from typing import TYPE_CHECKING

from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import QuorumFailureScenario, QuorumNodeTag

from core.capture_text import capture_display_policy
from jobs.indexed_rows import encode_indexed_rows
from quorum.schemas import (
    QuorumImpact,
    QuorumParameters,
    QuorumPlacementDomains,
    QuorumPlacementGroup,
    QuorumQueueRow,
    QuorumResult,
    QuorumTagEvidence,
)
from topology.queue_settings import serialize_queue_setting
from topology.wire_ids import node_wire_id

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import ClusterTopology, QuorumQueueFailureImpact
    from rabbitmq_management_sdk.topology import QuorumPlacementDomains as SDKPlacementDomains

    from core.capture_text import CaptureDisplay
    from jobs.models import ResultEnvelopeContext


def captured_broker_nodes(topology: ClusterTopology, display: CaptureDisplay) -> set[str]:
    """List exact selectable names from SDK-normalized quorum placement fields."""
    nodes: set[str] = set()
    for queue in topology.queues:
        if (placement := queue.quorum_placement) is not None:
            nodes.update(placement.members or ())
            nodes.update(placement.online_members or ())
            if placement.leader is not None:
                nodes.add(placement.leader)
    return {name for name in nodes if name.strip() and display(name) is not None}


def _display_brokers(
    names: tuple[str, ...] | None, display: CaptureDisplay
) -> tuple[str | None, ...] | None:
    return tuple(display(name) for name in names) if names is not None else None


def _impact(impact: QuorumQueueFailureImpact, display: CaptureDisplay) -> QuorumImpact:
    return QuorumImpact(
        leader_failed=impact.leader_failed,
        failed_members=_display_brokers(impact.failed_members, display),
        unmapped_members=_display_brokers(impact.unmapped_members, display),
        member_majority_after_failure=impact.member_majority_after_failure,
        observed_online_majority_after_failure=impact.observed_online_majority_after_failure,
        observed_failure_margin_after_failure=impact.observed_failure_margin_after_failure,
    )


def _placement_domains(
    placement: SDKPlacementDomains, display: CaptureDisplay
) -> QuorumPlacementDomains:
    return QuorumPlacementDomains(
        groups=tuple(
            QuorumPlacementGroup(
                domain=display(group.domain),
                members=tuple(display(broker) for broker in group.members),
                leader=display(group.leader),
                online_members=_display_brokers(group.online_members, display),
                remaining_member_count=group.remaining_member_count,
                remaining_online_count=group.remaining_online_count,
                loss=_impact(group.loss, display),
            )
            for group in placement.groups
        ),
        unmapped_members=_display_brokers(placement.unmapped_members, display),
        conflicting_members=tuple(display(broker) for broker in placement.conflicting_members),
        evidence=tuple(
            QuorumTagEvidence(
                broker=display(tag.broker),
                key=display(tag.key),
                value=(value := display(tag.value)),
                value_omitted=tag.value is not None and value is None,
            )
            for tag in placement.evidence
        ),
    )


def execute_quorum_resilience(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    """Evaluate captured placement, tag groups, and the optional manual loss."""
    parameters = QuorumParameters.model_validate(context.parameters)
    scenarios = (
        (
            QuorumFailureScenario(
                failed_nodes=parameters.failed_nodes, failed_domains=parameters.failed_domains
            ),
        )
        if parameters.failed_nodes or parameters.failed_domains
        else ()
    )
    report = ClusterAuditor.from_topology(topology).quorum_resilience(
        failure_domains={entry.broker: entry.domain for entry in parameters.failure_domains},
        scenarios=scenarios,
        node_tags=tuple(
            QuorumNodeTag(tag.broker, tag.key, tag.value) for tag in parameters.node_tags
        ),
    )
    impacts = {impact.queue: impact for scenario in report.scenarios for impact in scenario.queues}
    display = capture_display_policy(fingerprints=context.capture_hash_fingerprints)
    rows = []
    for result in report.queues:
        queue = result.queue
        placement = queue.quorum_placement
        impact = impacts.get(queue.id)
        tag = result.member_placement_tag
        rows.append(
            QuorumQueueRow(
                node_id=node_wire_id(queue.id),
                name=queue.id.name,
                vhost=queue.id.vhost,
                members=_display_brokers(placement.members, display) if placement else None,
                leader=display(placement.leader) if placement else None,
                online_members=_display_brokers(placement.online_members, display)
                if placement
                else None,
                required_majority=result.required_majority,
                observed_online_majority=result.observed_online_majority,
                observed_failure_margin=result.observed_failure_margin,
                member_placement_tag=serialize_queue_setting(
                    tag,
                    display(tag.value),
                    placement_tag=True,
                    display_text=display,
                ),
                placement_domains=(
                    _placement_domains(result.placement_domains, display)
                    if result.placement_domains is not None
                    else None
                ),
                impact=_impact(impact, display) if impact else None,
            )
        )
    summary = QuorumResult(
        queue_count=len(rows),
        broker_nodes=tuple(sorted(captured_broker_nodes(topology, display))),
        failed_nodes=report.scenarios[0].scenario.failed_nodes if scenarios else (),
        failed_domains=report.scenarios[0].scenario.failed_domains if scenarios else (),
        failure_domains=parameters.failure_domains,
        node_tags=parameters.node_tags,
    )
    return encode_indexed_rows(context, summary, rows)
