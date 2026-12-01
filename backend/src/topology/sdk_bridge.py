"""Adapt public SDK topology values to explicit safe graph DTOs."""

from typing import TYPE_CHECKING

from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import ExchangeNode as SdkExchangeNode
from rabbitmq_management_sdk.topology import (
    NodeId,
    NodeKind,
    ResourceEndpoint,
    edge_sort_key,
    node_sort_key,
)
from rabbitmq_management_sdk.topology import QueueNode as SdkQueueNode
from rabbitmq_management_sdk.topology import ShovelNode as SdkShovelNode
from rabbitmq_management_sdk.topology import TopologyNode as SdkTopologyNode

from analyses.schemas import cluster_summary
from topology.schemas import (
    ExchangeNodeData,
    GraphNode,
    GraphPosition,
    QueueNodeData,
    SafeShovelEndpoint,
    ShovelEndpointResourceKind,
    ShovelNodeData,
    TopologyDirectReference,
    TopologyDirectReferencesResponse,
    TopologyEdge,
    TopologyEdgeData,
    TopologyEdgeFinding,
    TopologyEdgeKind,
    TopologyExport,
    TopologyFindingKind,
    TopologyFindingsPage,
    TopologyNode,
    TopologyNodeData,
    TopologyNodeFinding,
    TopologyNodeKind,
    TopologyResponse,
    TopologyTraceResponse,
)
from topology.wire_ids import TopologyWireIds, decode_node_wire_id, node_wire_id

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Sequence

    from rabbitmq_management_sdk.topology import ClusterTopology

    from core.state import AnalysisSnapshot
    from topology.schemas import (
        TopologyDirectReferencesQuery,
        TopologyFinding,
        TopologyFindingsQuery,
        TopologyNodeFindingKind,
        TopologyTraceQuery,
    )


class TraceResourceInvalidError(ValueError):
    """The trace root does not identify a captured resource."""


class DirectReferenceResourceInvalidError(ValueError):
    """The wire ID is malformed, the wrong kind, or uses the wrong presence prefix."""


class DirectReferenceResourceNotFoundError(LookupError):
    """The SDK has neither a captured resource nor references to this identity."""


def _safe_endpoint(endpoint: ResourceEndpoint) -> SafeShovelEndpoint:
    resource_kind = (
        ShovelEndpointResourceKind(endpoint.resource_kind.value)
        if endpoint.resource_kind is not None
        else None
    )
    return SafeShovelEndpoint(
        vhost=endpoint.vhost,
        resource_name=endpoint.resource_name,
        resource_kind=resource_kind,
        routing_key=endpoint.routing_key,
        is_confirmed_local=endpoint.is_confirmed_local,
    )


def _captured_node_data(node: SdkTopologyNode) -> TopologyNodeData:
    common = {
        "name": node.id.name,
        "vhost": node.id.vhost,
        "cluster_id": node.id.cluster_id,
        "is_missing": False,
    }
    if isinstance(node, SdkExchangeNode):
        return ExchangeNodeData(
            **common,
            exchange_type=node.exchange_type,
            durable=node.durable,
            internal=node.internal,
            is_default=node.is_default,
        )
    if isinstance(node, SdkQueueNode):
        return QueueNodeData(
            **common,
            queue_type=node.queue_type,
            durable=node.durable,
        )
    if isinstance(node, SdkShovelNode):
        return ShovelNodeData(
            **common,
            source=_safe_endpoint(node.source),
            destination=_safe_endpoint(node.destination),
            is_cross_vhost=node.is_cross_vhost,
            has_unconfirmed_endpoint=node.has_unconfirmed_endpoint,
        )
    raise AssertionError(f"Unsupported SDK topology node: {node!r}")


def _missing_node_data(node_id: NodeId) -> TopologyNodeData:
    common = {
        "name": node_id.name,
        "vhost": node_id.vhost,
        "cluster_id": node_id.cluster_id,
        "is_missing": True,
    }
    if node_id.kind is NodeKind.EXCHANGE:
        return ExchangeNodeData(
            **common,
            exchange_type=None,
            durable=None,
            internal=None,
            is_default=None,
        )
    if node_id.kind is NodeKind.QUEUE:
        return QueueNodeData(**common, queue_type=None, durable=None)
    return ShovelNodeData(
        **common,
        source=None,
        destination=None,
        is_cross_vhost=None,
        has_unconfirmed_endpoint=None,
    )


def serialize_topology(snapshot: AnalysisSnapshot) -> TopologyResponse:
    """Serialize one complete SDK topology without raw or sensitive fields."""
    sdk_topology = snapshot.topology
    known_node_ids = sdk_topology.all_node_ids
    referenced_node_ids = {
        node_id for edge in sdk_topology.edges for node_id in (edge.source, edge.target)
    }
    all_node_ids = sorted(known_node_ids | referenced_node_ids, key=node_sort_key)
    wire_ids = TopologyWireIds.from_topology(sdk_topology)

    nodes: list[TopologyNode] = []
    for node_id in all_node_ids:
        is_missing = node_id not in known_node_ids
        data = (
            _missing_node_data(node_id)
            if is_missing
            else _captured_node_data(sdk_topology.nodes_by_id[node_id])
        )
        nodes.append(
            TopologyNode(
                id=node_wire_id(node_id, is_missing=is_missing),
                type=TopologyNodeKind(node_id.kind.value),
                position=GraphPosition(x=0, y=0),
                data=data,
            ),
        )

    edges = tuple(
        TopologyEdge(
            id=wire_ids.edge_id(edge),
            source=node_wire_id(edge.source, is_missing=edge.source not in known_node_ids),
            target=node_wire_id(edge.target, is_missing=edge.target not in known_node_ids),
            type=TopologyEdgeKind(edge.kind.value),
            data=TopologyEdgeData(
                kind=TopologyEdgeKind(edge.kind.value),
                routing_key=edge.routing_key,
            ),
        )
        for edge in sorted(sdk_topology.edges, key=edge_sort_key)
    )
    return TopologyResponse(
        source=snapshot.source,
        analysis_id=snapshot.analysis_id,
        snapshot_revision=snapshot.snapshot_revision,
        cluster=cluster_summary(snapshot),
        nodes=tuple(nodes),
        edges=edges,
    )


def serialize_topology_trace(
    topology: ClusterTopology, query: TopologyTraceQuery
) -> TopologyTraceResponse:
    """Project the SDK trace onto the exact wire identities of its snapshot."""
    try:
        decoded = decode_node_wire_id(query.node_id)
    except (ValueError, RecursionError) as exc:
        raise TraceResourceInvalidError from exc
    known_nodes = topology.all_node_ids
    if decoded.is_missing or decoded.node_id not in known_nodes:
        raise TraceResourceInvalidError

    auditor = ClusterAuditor.from_topology(topology)
    trace = auditor.trace_topology(
        decoded.node_id, direction=query.direction, max_hops=query.max_hops
    )
    wire_ids = TopologyWireIds.from_topology(topology)

    def trace_node_wire_id(node: NodeId) -> str:
        return node_wire_id(node, is_missing=node not in known_nodes)

    return TopologyTraceResponse(
        snapshot_revision=query.snapshot_revision,
        root_node_id=query.node_id,
        direction=query.direction,
        max_hops=query.max_hops,
        node_ids=tuple(map(trace_node_wire_id, trace.node_ids)),
        edge_ids=tuple(wire_ids.edge_id(edge) for edge in trace.edges),
        upstream_ends=tuple(map(trace_node_wire_id, trace.upstream_ends)),
        downstream_ends=tuple(map(trace_node_wire_id, trace.downstream_ends)),
        upstream_cutoffs=tuple(map(trace_node_wire_id, trace.upstream_cutoffs)),
        downstream_cutoffs=tuple(map(trace_node_wire_id, trace.downstream_cutoffs)),
    )


def serialize_topology_direct_references(
    topology: ClusterTopology, query: TopologyDirectReferencesQuery
) -> TopologyDirectReferencesResponse:
    """Project the SDK references in their original order and multiplicity."""
    try:
        decoded = decode_node_wire_id(query.node_id)
    except (ValueError, RecursionError) as exc:
        raise DirectReferenceResourceInvalidError from exc
    if decoded.node_id.kind not in (NodeKind.QUEUE, NodeKind.EXCHANGE):
        raise DirectReferenceResourceInvalidError

    dependencies = ClusterAuditor.from_topology(topology).direct_dependencies(decoded.node_id)
    if dependencies is None:
        raise DirectReferenceResourceNotFoundError
    if decoded.is_missing == dependencies.is_present:
        raise DirectReferenceResourceInvalidError

    known_nodes = topology.all_node_ids
    return TopologyDirectReferencesResponse(
        snapshot_revision=query.snapshot_revision,
        resource_node_id=query.node_id,
        is_present=dependencies.is_present,
        references=tuple(
            TopologyDirectReference(
                role=reference.role,
                related_node_id=node_wire_id(
                    reference.related, is_missing=reference.related not in known_nodes
                ),
                routing_key=reference.routing_key,
            )
            for reference in dependencies.references
        ),
    )


def _topology_findings(
    topology: ClusterTopology, query: TopologyFindingsQuery
) -> Iterator[TopologyFinding]:
    auditor = ClusterAuditor.from_topology(topology)
    vhost = query.vhost
    if query.kind in (None, TopologyFindingKind.DANGLING_EDGE):
        dangling = auditor.dangling_edges()
        if dangling:
            wire_ids = TopologyWireIds.from_topology(topology)
            for edge in dangling:
                if vhost is None or vhost in (edge.source.vhost, edge.target.vhost):
                    yield TopologyEdgeFinding(edge_id=wire_ids.edge_id(edge))

    checks: tuple[tuple[TopologyNodeFindingKind, Callable[[], Sequence[SdkTopologyNode]]], ...] = (
        (TopologyFindingKind.EXCHANGE_WITHOUT_OUTGOING_ROUTE, auditor.black_hole_exchanges),
        (
            TopologyFindingKind.INTERNAL_EXCHANGE_WITHOUT_INCOMING_ROUTE,
            auditor.unreachable_internal_exchanges,
        ),
        (
            TopologyFindingKind.QUEUE_WITHOUT_DECLARED_INGRESS,
            auditor.queues_without_declared_ingress,
        ),
        (TopologyFindingKind.SHOVEL_UNRESOLVED_VHOST, auditor.shovels_with_unresolved_vhost),
        (
            TopologyFindingKind.SHOVEL_UNCONFIRMED_ENDPOINT,
            auditor.shovels_with_unconfirmed_endpoints,
        ),
        (TopologyFindingKind.CROSS_VHOST_SHOVEL, auditor.cross_vhost_shovels),
    )
    for kind, check in checks:
        if query.kind is not None and query.kind is not kind:
            continue
        for node in check():
            if (
                vhost is None
                or vhost == node.id.vhost
                or (
                    isinstance(node, SdkShovelNode)
                    and vhost in (node.source.vhost, node.destination.vhost)
                )
            ):
                yield TopologyNodeFinding(kind=kind, node_id=node_wire_id(node.id))


def serialize_topology_findings(
    topology: ClusterTopology, query: TopologyFindingsQuery
) -> TopologyFindingsPage:
    """Page the SDK findings in stable category and SDK order."""
    items: list[TopologyFinding] = []
    total = 0
    for total, finding in enumerate(_topology_findings(topology, query), start=1):
        if query.offset < total <= query.offset + query.limit:
            items.append(finding)
    return TopologyFindingsPage(
        snapshot_revision=query.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=total,
        items=tuple(items),
    )


def serialize_topology_export(snapshot: AnalysisSnapshot) -> TopologyExport:
    """Use the same safe graph projection for the file and the workbench."""
    graph = serialize_topology(snapshot)
    return TopologyExport(
        source=graph.source,
        analysis_id=graph.analysis_id,
        label=snapshot.label,
        snapshot_revision=graph.snapshot_revision,
        loaded_at=snapshot.loaded_at,
        capture_completeness=snapshot.capture_completeness,
        cluster=graph.cluster,
        vhosts=tuple(sorted(vhost.name for vhost in snapshot.topology.vhosts)),
        nodes=tuple(GraphNode(id=node.id, type=node.type, data=node.data) for node in graph.nodes),
        edges=graph.edges,
    )
