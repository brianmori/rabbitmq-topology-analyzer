"""Project the SDK's independent permission and publication routing evidence."""

from typing import TYPE_CHECKING

from rabbitmq_management_sdk.topology import node_sort_key

from topology.permission_operations import project_permission_explanation
from topology.publication_schemas import (
    PublicationIssueRow,
    PublicationPage,
    PublicationQueueRow,
    PublicationResource,
    PublicationSummary,
)
from topology.wire_ids import node_wire_id

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import (
        ClusterTopology,
        NodeId,
        PublicationReachability,
        RoutingIssue,
    )

    from core.capture_text import CaptureDisplay
    from topology.publication_schemas import StructuralDestination
    from topology.schemas import PublicationReachabilityRequest


def publication_resource(node: NodeId, display: CaptureDisplay) -> PublicationResource:
    """Project only resource display identity."""
    return PublicationResource(vhost=display(node.vhost), name=display(node.name), kind=node.kind)


def publication_summary(
    result: PublicationReachability, display: CaptureDisplay
) -> PublicationSummary:
    """Preserve the SDK permission explanation and bounded route counts."""
    return PublicationSummary(
        origin=publication_resource(result.origin, display),
        permission=project_permission_explanation(result.permission, display),
        open_branch=result.open_branch,
        established_count=len(result.established_destinations),
        conditional_count=len(result.conditional_destinations),
        reachable_count=len(result.reachable_queues),
    )


def publication_issue(row: RoutingIssue, display: CaptureDisplay) -> PublicationIssueRow:
    """Project a routing issue independently of permission status."""
    return PublicationIssueRow(
        resource=publication_resource(row.resource, display), reason=row.reason
    )


def structural_destinations(result: PublicationReachability) -> dict[NodeId, StructuralDestination]:
    """Index the SDK's disjoint structural destination collections for display."""
    return {
        **dict.fromkeys(result.conditional_destinations, "conditional"),
        **dict.fromkeys(result.established_destinations, "established"),
    }


def publication_page(
    topology: ClusterTopology,
    result: PublicationReachability,
    request: PublicationReachabilityRequest,
    display: CaptureDisplay,
) -> PublicationPage:
    """Page SDK routing issues or evaluate the selected queue slice with status_for."""
    start, stop = request.offset, request.offset + request.limit
    if request.kind == "issues":
        return PublicationPage(
            kind=request.kind,
            offset=start,
            limit=request.limit,
            total=len(result.issues),
            items=tuple(publication_issue(row, display) for row in result.issues[start:stop]),
        )
    structural = structural_destinations(result)
    queues = sorted(
        structural.keys()
        | {queue.id for queue in topology.queues if queue.id.vhost == result.origin.vhost},
        key=node_sort_key,
    )
    items = []
    for queue in queues[start:stop]:
        identity = publication_resource(queue, display)
        drawable = (
            queue in topology.nodes_by_id
            and identity.name is not None
            and identity.vhost is not None
            and display(queue.cluster_id) == queue.cluster_id
        )
        items.append(
            PublicationQueueRow(
                queue=identity,
                status=result.status_for(queue),
                structural=structural.get(queue),
                node_id=node_wire_id(queue) if drawable else None,
            )
        )
    return PublicationPage(
        kind=request.kind, offset=start, limit=request.limit, total=len(queues), items=tuple(items)
    )
