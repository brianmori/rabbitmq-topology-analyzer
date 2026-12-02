"""Call the published SDK and project its quorum resilience evidence."""

from typing import TYPE_CHECKING

from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import QuorumFailureScenario

from jobs.indexed_rows import encode_indexed_rows
from quorum.schemas import QuorumImpact, QuorumParameters, QuorumQueueRow, QuorumResult
from topology.wire_ids import node_wire_id

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import ClusterTopology

    from jobs.models import ResultEnvelopeContext


def captured_broker_nodes(topology: ClusterTopology) -> set[str]:
    """List exact selectable names from SDK-normalized quorum placement fields."""
    nodes: set[str] = set()
    for queue in topology.queues:
        if (placement := queue.quorum_placement) is not None:
            nodes.update(placement.members or ())
            nodes.update(placement.online_members or ())
            if placement.leader is not None:
                nodes.add(placement.leader)
    return nodes


def execute_quorum_resilience(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    """Evaluate captured placement and at most one explicit broker loss in the child."""
    parameters = QuorumParameters.model_validate(context.parameters)
    scenarios = (
        (QuorumFailureScenario(failed_nodes=parameters.failed_nodes),)
        if parameters.failed_nodes
        else ()
    )
    report = ClusterAuditor.from_topology(topology).quorum_resilience(scenarios=scenarios)
    impacts = {impact.queue: impact for scenario in report.scenarios for impact in scenario.queues}
    rows = []
    for result in report.queues:
        queue = result.queue
        placement = queue.quorum_placement
        impact = impacts.get(queue.id)
        rows.append(
            QuorumQueueRow(
                node_id=node_wire_id(queue.id),
                name=queue.id.name,
                vhost=queue.id.vhost,
                members=placement.members if placement else None,
                leader=placement.leader if placement else None,
                online_members=placement.online_members if placement else None,
                required_majority=result.required_majority,
                observed_online_majority=result.observed_online_majority,
                observed_failure_margin=result.observed_failure_margin,
                impact=QuorumImpact.model_validate(impact, from_attributes=True)
                if impact
                else None,
            )
        )
    summary = QuorumResult(
        queue_count=len(rows),
        broker_nodes=tuple(sorted(captured_broker_nodes(topology))),
        failed_nodes=report.scenarios[0].scenario.failed_nodes if scenarios else (),
    )
    return encode_indexed_rows(context, summary, rows)
