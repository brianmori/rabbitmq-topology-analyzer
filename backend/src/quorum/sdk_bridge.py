"""Call the published SDK and project its quorum resilience evidence."""

from typing import TYPE_CHECKING

from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import QuorumFailureScenario

from core.capture_text import capture_display_policy
from jobs.indexed_rows import encode_indexed_rows
from quorum.schemas import QuorumImpact, QuorumParameters, QuorumQueueRow, QuorumResult
from topology.queue_settings import serialize_queue_setting
from topology.wire_ids import node_wire_id

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import ClusterTopology, QuorumQueueFailureImpact

    from jobs.models import ResultEnvelopeContext


_display = capture_display_policy(frozenset())


def captured_broker_nodes(topology: ClusterTopology) -> set[str]:
    """List exact selectable names from SDK-normalized quorum placement fields."""
    nodes: set[str] = set()
    for queue in topology.queues:
        if (placement := queue.quorum_placement) is not None:
            nodes.update(placement.members or ())
            nodes.update(placement.online_members or ())
            if placement.leader is not None:
                nodes.add(placement.leader)
    return {name for name in nodes if name and _display(name) is not None}


def _display_brokers(names: tuple[str, ...] | None) -> tuple[str | None, ...] | None:
    return tuple(_display(name) for name in names) if names is not None else None


def _impact(impact: QuorumQueueFailureImpact) -> QuorumImpact:
    return QuorumImpact(
        leader_failed=impact.leader_failed,
        failed_members=_display_brokers(impact.failed_members),
        unmapped_members=_display_brokers(impact.unmapped_members),
        member_majority_after_failure=impact.member_majority_after_failure,
        observed_online_majority_after_failure=impact.observed_online_majority_after_failure,
        observed_failure_margin_after_failure=impact.observed_failure_margin_after_failure,
    )


def execute_quorum_resilience(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    """Evaluate captured placement and at most one simultaneous loss in the child."""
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
    )
    impacts = {impact.queue: impact for scenario in report.scenarios for impact in scenario.queues}
    display_tag_text = capture_display_policy(fingerprints=context.capture_hash_fingerprints)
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
                members=_display_brokers(placement.members) if placement else None,
                leader=_display(placement.leader) if placement else None,
                online_members=_display_brokers(placement.online_members) if placement else None,
                required_majority=result.required_majority,
                observed_online_majority=result.observed_online_majority,
                observed_failure_margin=result.observed_failure_margin,
                member_placement_tag=serialize_queue_setting(
                    tag,
                    display_tag_text(tag.value),
                    placement_tag=True,
                    display_text=display_tag_text,
                ),
                impact=_impact(impact) if impact else None,
            )
        )
    summary = QuorumResult(
        queue_count=len(rows),
        broker_nodes=tuple(sorted(captured_broker_nodes(topology))),
        failed_nodes=report.scenarios[0].scenario.failed_nodes if scenarios else (),
        failed_domains=report.scenarios[0].scenario.failed_domains if scenarios else (),
        failure_domains=parameters.failure_domains,
    )
    return encode_indexed_rows(context, summary, rows)
