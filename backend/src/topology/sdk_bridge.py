"""Adapt public SDK topology values to explicit safe graph DTOs."""

import re
from itertools import groupby, islice
from operator import itemgetter
from typing import TYPE_CHECKING

from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import (
    EdgeKind,
    NodeId,
    NodeKind,
    PolicyExchangeReferenceKind,
    PolicyExchangeReferenceStatus,
    PolicyId,
    PolicySelectionStatus,
    ResourceEndpoint,
    VhostPermission,
    edge_sort_key,
    node_sort_key,
)
from rabbitmq_management_sdk.topology import ExchangeNode as SdkExchangeNode
from rabbitmq_management_sdk.topology import QueueNode as SdkQueueNode
from rabbitmq_management_sdk.topology import ShovelNode as SdkShovelNode
from rabbitmq_management_sdk.topology import TopologyNode as SdkTopologyNode

from analyses.schemas import cluster_summary
from core.capture_text import (
    capture_display_policy,
    is_sensitive_capture_text,
    is_sensitive_permission_text,
)
from topology.permission_operation_schemas import PermissionExplanationResponse
from topology.permission_operations import build_permission_batch, project_permission_explanation
from topology.publication_rows import publication_page, publication_summary
from topology.publication_schemas import PublicationResponse
from topology.queue_settings import serialize_queue_setting, serialize_stream_creation_setting
from topology.schemas import (
    DEFAULT_TOPIC_BINDING_TARGET,
    RABBITMQ_RELEASE_PATTERN,
    BindingDurabilityRow,
    CatchAllPolicyRow,
    ConfiguredVhostCap,
    DeclarationCompatibilityPage,
    DeclarationCompatibilityRule,
    ExchangeNodeData,
    GraphNode,
    GraphPosition,
    OrdinaryPermission,
    PermissionExposureCandidate,
    PermissionExposureKind,
    PermissionExposureScope,
    PermissionExposureSummary,
    PermissionExposureWildcard,
    PermissionPage,
    PermissionPattern,
    PolicyDeclarationRow,
    PolicyExchangeReferenceRow,
    PolicyFindingKind,
    PolicyFindingsPage,
    PolicyIdentityRow,
    PolicyInventoryPage,
    PolicyPriorityTieRow,
    PolicySelectionRow,
    PolicySettingDifferenceRow,
    PolicySettingValue,
    PolicyShadowingRow,
    PrincipalExposureEvidence,
    PrincipalPermissionDetail,
    PrincipalPermissionsPage,
    QueueDeclarationRow,
    QueueLimitsPage,
    QueueLimitsRow,
    QueueNodeData,
    QueueOverflowMode,
    QuorumDeliverySettings,
    RedundantTopicBindingFinding,
    SafeShovelEndpoint,
    ShovelAcknowledgementEvidence,
    ShovelEndpointResourceKind,
    ShovelNodeData,
    ShovelSafetyFinding,
    ShovelTransportEvidence,
    TopicBindingCompatibilityPage,
    TopicBindingCompatibilityRow,
    TopicBindingFilter,
    TopicPermission,
    TopicPermissionPatterns,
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
    VhostOrdinaryGrant,
    VhostPermissionDetail,
    VhostPermissionGroup,
    VhostPermissionsPage,
    VhostTopicGrant,
)
from topology.wire_ids import TopologyWireIds, decode_node_wire_id, node_wire_id

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Sequence

    from rabbitmq_management_sdk.topology import (
        CatchAllPolicyScope,
        ClusterTopology,
        ConfigurationValue,
        PermissionGrantConflict,
        PermissionWildcardField,
        PolicyDeclaration,
        PolicyExchangeReference,
        PolicyInventory,
        PolicyKind,
        PolicyPriorityTieConsequence,
        PolicyShadowing,
        PrincipalPermissionExposure,
        QueueLimits,
        QuorumQueueConfiguration,
        StreamRetention,
        VhostLimit,
        VhostTopicPermission,
    )

    from core.capture_text import CaptureDisplay, CaptureHashFingerprints
    from core.state import AnalysisSnapshot
    from topology.schemas import (
        DeclarationCompatibilityQuery,
        PermissionExplanationRequest,
        PermissionExposureItem,
        PolicyFinding,
        PolicyFindingsQuery,
        PolicyInventoryQuery,
        PolicySelectionsQuery,
        PrincipalExposureRequest,
        PrincipalPermissionDetailRequest,
        PrincipalPermissionsRequest,
        PublicationReachabilityRequest,
        QueueLimitSetting,
        QueueLimitsQuery,
        TopologyDirectReferencesQuery,
        TopologyFinding,
        TopologyFindingsQuery,
        TopologyNodeFindingKind,
        TopologyTraceQuery,
        VhostPermissionDetailRequest,
        VhostPermissionsRequest,
    )


class TraceResourceInvalidError(ValueError):
    """The trace root does not identify a captured resource."""


class DirectReferenceResourceInvalidError(ValueError):
    """The wire ID is malformed, the wrong kind, or uses the wrong presence prefix."""


class DirectReferenceResourceNotFoundError(LookupError):
    """The SDK has neither a captured resource nor references to this identity."""


class PolicyDeclarationNotFoundError(LookupError):
    """The SDK has no unique declaration for the requested policy identity."""


class CapturedPrincipalNotFoundError(LookupError):
    """The requested name is absent from all captured principal evidence."""


class CapturedVhostNotFoundError(LookupError):
    """The requested name is absent from the SDK vhost inventory."""


def serialize_principal_permissions(
    topology: ClusterTopology, query: PrincipalPermissionsRequest
) -> PrincipalPermissionsPage:
    """Page the SDK's ordered names and preserve independent section presence."""
    auditor = ClusterAuditor.from_topology(topology)
    inventory = auditor.principal_permissions_inventory()
    search = query.search.casefold()
    if query.wildcards_only or query.conflicts_only:
        exposure = auditor.permission_exposure()
        names = (
            row.principal
            for row in exposure.principals
            if (
                not query.wildcards_only
                or row.ordinary_wildcard_fields
                or row.topic_wildcard_fields
            )
            and (not query.conflicts_only or row.conflicts)
        )
    else:
        names = (row.principal for row in inventory.principals)
    matching = [name for name in names if search in name.casefold()]
    return PrincipalPermissionsPage(
        snapshot_revision=query.snapshot_revision,
        users_captured=inventory.users_captured,
        permission_count=(
            sum(len(row.permissions or ()) for row in inventory.principals)
            if inventory.permissions_captured
            else None
        ),
        topic_permission_count=(
            sum(len(row.topic_permissions or ()) for row in inventory.principals)
            if inventory.topic_permissions_captured
            else None
        ),
        offset=query.offset,
        limit=query.limit,
        total=len(matching),
        items=tuple(matching[query.offset : query.offset + query.limit]),
    )


def serialize_principal_permission_detail(
    topology: ClusterTopology, query: PrincipalPermissionDetailRequest
) -> PrincipalPermissionDetail:
    """Project exact-name SDK declarations and a bounded exposure summary."""
    auditor = ClusterAuditor.from_topology(topology)
    principal = auditor.principal_lookup(query.name)
    if principal is None:
        raise CapturedPrincipalNotFoundError
    exposure = auditor.permission_exposure()
    summary = exposure.by_principal[principal.principal]
    permissions = None
    if principal.permissions is not None:
        ordinary = _optional_grant_slice(
            principal.permissions, query.permission_offset, query.limit
        )
        permissions = tuple(
            VhostPermissionGroup(
                vhost=vhost,
                grants=tuple(_ordinary_grant(grant) for _, grant in pairs),
            )
            for vhost, pairs in groupby(ordinary, key=itemgetter(0))
        )
    topic_permissions = None
    if principal.topic_permissions is not None:
        topic = _optional_grant_slice(
            principal.topic_permissions, query.topic_permission_offset, query.limit
        )
        topic_permissions = tuple(
            TopicPermission(
                vhost=vhost,
                exchange=grant.exchange,
                write=_write_pattern(grant),
                read=_read_pattern(grant),
            )
            for vhost, grant in topic
        )
    return PrincipalPermissionDetail(
        snapshot_revision=query.snapshot_revision,
        name=principal.principal,
        users_captured=exposure.users_captured,
        management_tags=summary.tags,
        exposure=PermissionExposureSummary(
            ordinary_grant_count=summary.captured_ordinary_grant_count,
            topic_grant_count=summary.captured_topic_grant_count,
            ordinary_wildcard_count=summary.captured_ordinary_wildcard_count,
            topic_wildcard_count=summary.captured_topic_wildcard_count,
            conflict_count=len(summary.conflicts),
        ),
        permission_total=len(principal.permissions) if principal.permissions is not None else None,
        topic_permission_total=(
            len(principal.topic_permissions) if principal.topic_permissions is not None else None
        ),
        permission_offset=query.permission_offset,
        topic_permission_offset=query.topic_permission_offset,
        limit=query.limit,
        permissions=permissions,
        topic_permissions=topic_permissions,
    )


def _optional_grant_slice[Grant](
    grants: tuple[Grant, ...], offset: int | None, limit: int
) -> tuple[Grant, ...]:
    """Keep legacy unpaged reads while bounding explicit pages."""
    return grants if offset is None else grants[offset : offset + limit]


def _permission_pattern(text: str, is_wildcard: bool) -> PermissionPattern:
    if is_sensitive_permission_text(text):
        return PermissionPattern(text=None, is_wildcard=is_wildcard)
    return PermissionPattern(text=text, is_wildcard=is_wildcard)


def _write_pattern(grant: VhostPermission | VhostTopicPermission) -> PermissionPattern:
    return _permission_pattern(grant.write_pattern, grant.write_is_wildcard)


def _read_pattern(grant: VhostPermission | VhostTopicPermission) -> PermissionPattern:
    return _permission_pattern(grant.read_pattern, grant.read_is_wildcard)


def _ordinary_grant(grant: VhostPermission) -> OrdinaryPermission:
    return OrdinaryPermission(
        configure=_permission_pattern(grant.configure_pattern, grant.configure_is_wildcard),
        write=_write_pattern(grant),
        read=_read_pattern(grant),
    )


def _exposure_grant(
    grant: VhostPermission | VhostTopicPermission,
) -> OrdinaryPermission | TopicPermissionPatterns:
    if isinstance(grant, VhostPermission):
        return _ordinary_grant(grant)
    return TopicPermissionPatterns(
        exchange=grant.exchange, write=_write_pattern(grant), read=_read_pattern(grant)
    )


def _wildcard_evidence(field: PermissionWildcardField) -> PermissionExposureWildcard:
    return PermissionExposureWildcard(
        vhost=field.identity.vhost,
        exchange=field.identity.exchange,
        field=field.field,
        grant=_exposure_grant(field.declaration),
    )


def _conflict_evidence(
    conflicts: tuple[PermissionGrantConflict, ...], offset: int, limit: int
) -> PermissionPage[PermissionExposureItem]:
    total = sum(len(conflict.candidates) for conflict in conflicts)
    candidates = (
        (conflict, number, candidate)
        for conflict in conflicts
        for number, candidate in enumerate(conflict.candidates, start=1)
    )
    return PermissionPage(
        offset=offset,
        limit=limit,
        total=total,
        items=tuple(
            PermissionExposureCandidate(
                vhost=conflict.identity.vhost,
                exchange=conflict.identity.exchange,
                candidate_number=number,
                candidate_count=len(conflict.candidates),
                grant=_exposure_grant(candidate),
            )
            for conflict, number, candidate in islice(
                candidates, min(offset, total), min(offset + limit, total)
            )
        ),
    )


def _exposure_page(
    exposure: PrincipalPermissionExposure, query: PrincipalExposureRequest
) -> PermissionPage[PermissionExposureItem] | None:
    offset, limit = query.offset, query.limit
    match query.kind:
        case PermissionExposureKind.ORDINARY_GRANTS:
            return _grant_page(
                exposure.ordinary_vhosts,
                offset,
                limit,
                lambda vhost: PermissionExposureScope(vhost=vhost, exchange=None),
            )
        case PermissionExposureKind.TOPIC_GRANTS:
            return _grant_page(
                exposure.topic_exchanges,
                offset,
                limit,
                lambda scope: PermissionExposureScope(vhost=scope[0], exchange=scope[1]),
            )
        case PermissionExposureKind.ORDINARY_WILDCARDS:
            return _grant_page(exposure.ordinary_wildcard_fields, offset, limit, _wildcard_evidence)
        case PermissionExposureKind.TOPIC_WILDCARDS:
            return _grant_page(exposure.topic_wildcard_fields, offset, limit, _wildcard_evidence)
        case PermissionExposureKind.CONFLICTS:
            return _conflict_evidence(exposure.conflicts, offset, limit)


def serialize_principal_exposure(
    topology: ClusterTopology, query: PrincipalExposureRequest
) -> PrincipalExposureEvidence:
    """Page SDK evidence by kind for the exact captured principal."""
    report = ClusterAuditor.from_topology(topology).permission_exposure()
    exposure = report.by_principal.get(query.name)
    if exposure is None:
        raise CapturedPrincipalNotFoundError
    return PrincipalExposureEvidence(
        snapshot_revision=query.snapshot_revision,
        name=exposure.principal,
        kind=query.kind,
        page=_exposure_page(exposure, query),
    )


def serialize_permission_explanation(
    topology: ClusterTopology,
    request: PermissionExplanationRequest,
    fingerprints: CaptureHashFingerprints,
) -> PermissionExplanationResponse:
    """Explain a captured principal's example using only the authorized topology."""
    auditor = ClusterAuditor.from_topology(topology)
    if auditor.principal_lookup(request.example.principal) is None:
        raise CapturedPrincipalNotFoundError
    (result,) = auditor.explain_permission_operations(build_permission_batch(request.example))
    return PermissionExplanationResponse(
        snapshot_revision=request.snapshot_revision,
        explanation=project_permission_explanation(
            result, capture_display_policy(fingerprints=fingerprints)
        ),
    )


def serialize_publication_reachability(
    topology: ClusterTopology,
    request: PublicationReachabilityRequest,
    fingerprints: CaptureHashFingerprints,
) -> PublicationResponse:
    """Evaluate one publication and project a bounded page from the SDK result."""
    auditor = ClusterAuditor.from_topology(topology)
    if auditor.principal_lookup(request.example.principal) is None:
        raise CapturedPrincipalNotFoundError
    (result,) = auditor.publication_reachability(build_permission_batch(request.example))
    display = capture_display_policy(fingerprints=fingerprints)
    return PublicationResponse(
        snapshot_revision=request.snapshot_revision,
        publication=publication_summary(result, display),
        page=publication_page(topology, result, request, display),
    )


def serialize_vhost_permissions(
    topology: ClusterTopology, query: VhostPermissionsRequest
) -> VhostPermissionsPage:
    """Page SDK vhost names, including declarations with no routing resources."""
    inventory = ClusterAuditor.from_topology(topology).vhost_permissions_inventory()
    search = query.search.casefold()
    matching = [row.vhost for row in inventory.vhosts if search in row.vhost.casefold()]
    return VhostPermissionsPage(
        snapshot_revision=query.snapshot_revision,
        permissions_captured=inventory.permissions_captured,
        topic_permissions_captured=inventory.topic_permissions_captured,
        offset=query.offset,
        limit=query.limit,
        total=len(matching),
        items=tuple(matching[query.offset : query.offset + query.limit]),
    )


def _grant_page[Grant, DTO](
    grants: tuple[Grant, ...] | None,
    offset: int,
    limit: int,
    project: Callable[[Grant], DTO],
) -> PermissionPage[DTO] | None:
    if grants is None:
        return None
    return PermissionPage(
        offset=offset,
        limit=limit,
        total=len(grants),
        items=tuple(project(grant) for grant in grants[offset : offset + limit]),
    )


def serialize_vhost_cap(limit: VhostLimit) -> ConfiguredVhostCap:
    """Preserve the SDK cap status and the exact captured integer."""
    return ConfiguredVhostCap(
        status=limit.status, value=str(limit.value) if limit.value is not None else None
    )


def serialize_vhost_permission_detail(
    topology: ClusterTopology, query: VhostPermissionDetailRequest
) -> VhostPermissionDetail:
    """Project the selected vhost's cap evidence and requested grant pages."""
    inventory = ClusterAuditor.from_topology(topology).vhost_permissions_inventory()
    vhost = next((row for row in inventory.vhosts if row.vhost == query.name), None)
    if vhost is None:
        raise CapturedVhostNotFoundError
    return VhostPermissionDetail(
        snapshot_revision=query.snapshot_revision,
        name=vhost.vhost,
        max_queues=serialize_vhost_cap(vhost.max_queues),
        max_connections=serialize_vhost_cap(vhost.max_connections),
        permissions=_grant_page(
            vhost.permissions,
            query.permission_offset,
            query.limit,
            lambda grant: VhostOrdinaryGrant(
                principal=grant.principal, grant=_ordinary_grant(grant)
            ),
        ),
        topic_permissions=_grant_page(
            vhost.topic_permissions,
            query.topic_permission_offset,
            query.limit,
            lambda grant: VhostTopicGrant(
                principal=grant.principal,
                grant=TopicPermissionPatterns(
                    exchange=grant.exchange, write=_write_pattern(grant), read=_read_pattern(grant)
                ),
            ),
        ),
    )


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
    display = capture_display_policy(fingerprints=snapshot.capture_hash_fingerprints)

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
                routing_key=(
                    display(edge.routing_key) if edge.kind is EdgeKind.BINDING else edge.routing_key
                ),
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


def _finding_matches_vhost(node: SdkTopologyNode, vhost: str | None) -> bool:
    return (
        vhost is None
        or vhost == node.id.vhost
        or (
            isinstance(node, SdkShovelNode) and vhost in (node.source.vhost, node.destination.vhost)
        )
    )


def _shovel_safety_findings(
    topology: ClusterTopology, vhost: str | None
) -> Iterator[ShovelSafetyFinding]:
    for row in ClusterAuditor.from_topology(topology).shovel_safety():
        if not _finding_matches_vhost(topology.nodes_by_id[row.shovel], vhost):
            continue
        yield ShovelSafetyFinding(
            node_id=node_wire_id(row.shovel),
            acknowledgement=ShovelAcknowledgementEvidence(
                mode=row.acknowledgement.mode,
                source=row.acknowledgement.source,
                timing=row.acknowledgement.timing,
            ),
            source_transport=ShovelTransportEvidence(kind=row.source_transport.kind),
            destination_transport=ShovelTransportEvidence(kind=row.destination_transport.kind),
        )


def _topology_findings(
    topology: ClusterTopology, query: TopologyFindingsQuery
) -> Iterator[TopologyFinding]:
    auditor = ClusterAuditor.from_topology(topology)
    vhost = query.vhost
    wire_ids = None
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
            if _finding_matches_vhost(node, vhost):
                yield TopologyNodeFinding(kind=kind, node_id=node_wire_id(node.id))

    if query.kind in (None, TopologyFindingKind.REDUNDANT_TOPIC_BINDING):
        for finding in auditor.redundant_topic_bindings():
            literal = finding.literal_binding
            if vhost is not None and vhost not in (literal.source.vhost, literal.target.vhost):
                continue
            if wire_ids is None:
                wire_ids = TopologyWireIds.from_topology(topology)
            yield RedundantTopicBindingFinding(
                literal_edge_id=wire_ids.edge_id(literal),
                wildcard_edge_id=wire_ids.edge_id(finding.wildcard_binding),
            )


def serialize_topology_findings(
    topology: ClusterTopology, query: TopologyFindingsQuery
) -> TopologyFindingsPage:
    """Page the SDK findings in stable category and SDK order."""
    findings = (
        _shovel_safety_findings(topology, query.vhost)
        if query.kind is TopologyFindingKind.SHOVEL_SAFETY
        else _topology_findings(topology, query)
    )
    items: list[TopologyFinding] = []
    total = 0
    for total, finding in enumerate(findings, start=1):
        if query.offset < total <= query.offset + query.limit:
            items.append(finding)
    return TopologyFindingsPage(
        snapshot_revision=query.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=total,
        items=tuple(items),
    )


def serialize_declaration_compatibility(
    topology: ClusterTopology,
    query: DeclarationCompatibilityQuery,
    capture_hash_fingerprints: CaptureHashFingerprints,
) -> DeclarationCompatibilityPage | TopicBindingCompatibilityPage:
    """Page the chosen SDK declaration compatibility report in SDK order."""
    auditor = ClusterAuditor.from_topology(topology)
    window = slice(query.offset, query.offset + query.limit)
    if query.rule is DeclarationCompatibilityRule.TOPIC_BINDING_WILDCARD_LIMIT:
        return _topic_binding_compatibility(
            auditor, topology, query, window, capture_hash_fingerprints
        )
    items: tuple[QueueDeclarationRow | BindingDurabilityRow, ...]
    if query.rule is DeclarationCompatibilityRule.QUEUE_DECLARATION:
        queues = auditor.queue_declaration_compatibility()
        total = len(queues)
        items = tuple(
            QueueDeclarationRow(
                node_id=node_wire_id(row.queue), exclusive=row.exclusive, status=row.status
            )
            for row in queues[window]
        )
    else:
        bindings = auditor.binding_durability()
        total = len(bindings)
        wire_ids = TopologyWireIds.from_topology(topology)
        items = tuple(
            BindingDurabilityRow(
                edge_id=wire_ids.edge_id(row.binding),
                source_durable=row.source_durable,
                target_durable=row.target_durable,
                classification=row.classification,
            )
            for row in bindings[window]
        )
    return DeclarationCompatibilityPage(
        snapshot_revision=query.snapshot_revision,
        rule=query.rule,
        offset=query.offset,
        limit=query.limit,
        total=total,
        items=items,
    )


def _topic_binding_compatibility(
    auditor: ClusterAuditor,
    topology: ClusterTopology,
    query: DeclarationCompatibilityQuery,
    window: slice,
    capture_hash_fingerprints: CaptureHashFingerprints,
) -> TopicBindingCompatibilityPage:
    report = auditor.topic_binding_compatibility(
        target_version=query.target_version or DEFAULT_TOPIC_BINDING_TARGET
    )
    selected_filter = query.filter or TopicBindingFilter.ALL
    match selected_filter:
        case TopicBindingFilter.ALL:
            bindings = report.bindings
        case TopicBindingFilter.EXCEEDS_LIMIT:
            bindings = report.incompatible_bindings
        case TopicBindingFilter.INDETERMINATE:
            bindings = report.indeterminate_bindings
    wire_ids = TopologyWireIds.from_topology(topology)
    display = capture_display_policy(fingerprints=capture_hash_fingerprints)
    return TopicBindingCompatibilityPage(
        snapshot_revision=query.snapshot_revision,
        target_version=report.target_version,
        target_verified=report.target_verified,
        limit=report.limit,
        bindings_captured=report.bindings_captured,
        captured_broker_versions=tuple(
            display(version) for version in report.captured_broker_versions
        ),
        filter=selected_filter,
        offset=query.offset,
        page_size=query.limit,
        total=len(bindings),
        items=tuple(
            TopicBindingCompatibilityRow(
                edge_id=wire_ids.edge_id(row.binding),
                hash_wildcard_count=row.hash_wildcard_count,
                limit=row.limit,
                status=row.status,
            )
            for row in bindings[window]
        ),
    )


def _numeric_queue_setting(
    setting: ConfigurationValue[int], display: CaptureDisplay
) -> QueueLimitSetting[str]:
    value = None if setting.value is None else str(setting.value)
    return serialize_queue_setting(setting, value, display_text=display)


def _quorum_delivery(
    item: QuorumQueueConfiguration, display: CaptureDisplay
) -> QuorumDeliverySettings:
    settings = item.configuration
    broker_version = display(settings.broker_version)
    if broker_version is not None and not re.fullmatch(RABBITMQ_RELEASE_PATTERN, broker_version):
        broker_version = None

    def text_setting(setting: ConfigurationValue[str]) -> QueueLimitSetting[str]:
        return serialize_queue_setting(
            setting, display(setting.value), quorum_delivery=True, display_text=display
        )

    return QuorumDeliverySettings(
        broker_version=broker_version,
        delivery_limit=_numeric_queue_setting(settings.delivery_limit, display),
        delivery_count_basis=text_setting(settings.delivery_count_basis),
        configured_retry_type=text_setting(settings.configured_retry_type),
        delayed_retry_type=text_setting(settings.delayed_retry_type),
        delayed_retry_min=_numeric_queue_setting(settings.delayed_retry_min, display),
        delayed_retry_max=_numeric_queue_setting(settings.delayed_retry_max, display),
        consumer_timeout=_numeric_queue_setting(settings.consumer_timeout, display),
        consumer_disconnected_timeout=_numeric_queue_setting(
            settings.consumer_disconnected_timeout, display
        ),
        dead_letter_strategy=text_setting(settings.dead_letter_strategy),
        effective_dead_letter_strategy=text_setting(settings.effective_dead_letter_strategy),
        overflow=text_setting(settings.overflow),
        issues=item.issues,
    )


def _queue_limits_row(
    item: QueueLimits,
    stream: StreamRetention | None,
    quorum: QuorumQueueConfiguration | None,
    display: CaptureDisplay,
) -> QueueLimitsRow:
    limits = item.configuration
    overflow = limits.overflow.value
    return QueueLimitsRow(
        node_id=node_wire_id(item.queue),
        name=item.queue.name,
        vhost=item.queue.vhost,
        queue_type=item.queue_type,
        message_ttl_ms=_numeric_queue_setting(limits.message_ttl_ms, display),
        queue_expiry_ms=_numeric_queue_setting(limits.queue_expiry_ms, display),
        max_length=_numeric_queue_setting(limits.max_length, display),
        max_length_bytes=_numeric_queue_setting(limits.max_length_bytes, display),
        overflow=serialize_queue_setting(
            limits.overflow,
            QueueOverflowMode(overflow)
            if overflow is not None and overflow in QueueOverflowMode
            else None,
            display_text=display,
        ),
        stream_max_age_ms=_numeric_queue_setting(
            stream.stream_max_age_ms if stream is not None else limits.stream_max_age_ms,
            display,
        ),
        stream_max_length_bytes=_numeric_queue_setting(
            stream.stream_max_length_bytes
            if stream is not None
            else limits.stream_max_length_bytes,
            display,
        ),
        stream_max_segment_size_bytes=(
            serialize_stream_creation_setting(stream.stream_max_segment_size_bytes, display)
            if stream is not None
            else None
        ),
        stream_initial_offset=(
            serialize_stream_creation_setting(stream.stream_initial_offset, display)
            if stream is not None
            else None
        ),
        stream_retention_status=stream.status if stream is not None else None,
        quorum_delivery=_quorum_delivery(quorum, display) if quorum is not None else None,
    )


def serialize_queue_limits(
    topology: ClusterTopology,
    query: QueueLimitsQuery,
    capture_hash_fingerprints: CaptureHashFingerprints,
) -> QueueLimitsPage:
    """Page SDK limits and join the configuration reports by full queue identity."""
    auditor = ClusterAuditor.from_topology(topology)
    limits = auditor.queue_limits()
    streams = {item.queue: item for item in auditor.stream_retention()}
    name = query.name.casefold()
    vhost = query.vhost.casefold()
    matches = [
        item
        for item in limits
        if name in item.queue.name.casefold() and vhost in item.queue.vhost.casefold()
    ]
    page = matches[query.offset : query.offset + query.limit]
    quorum = (
        {item.queue: item for item in auditor.quorum_delivery_configuration()}
        if any(item.queue_type == "quorum" for item in page)
        else {}
    )
    display = capture_display_policy(fingerprints=capture_hash_fingerprints)
    return QueueLimitsPage(
        snapshot_revision=query.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=len(matches),
        items=tuple(
            _queue_limits_row(item, streams.get(item.queue), quorum.get(item.queue), display)
            for item in page
        ),
    )


def _policy_declaration_row(
    declaration: PolicyDeclaration, inventory: PolicyInventory
) -> PolicyDeclarationRow:
    policy = declaration.id
    return PolicyDeclarationRow(
        cluster_id=policy.cluster_id,
        vhost=policy.vhost,
        name=policy.name,
        kind=policy.kind,
        pattern=declaration.pattern,
        apply_to=declaration.apply_to,
        priority=str(declaration.priority),
        has_unique_declaration=policy in inventory.by_policy,
    )


def serialize_policy_inventory(
    topology: ClusterTopology, query: PolicyInventoryQuery
) -> PolicyInventoryPage[PolicyDeclarationRow]:
    """Page the SDK policy headers without sending their definition values."""
    inventory = ClusterAuditor.from_topology(topology).policy_inventory()
    return PolicyInventoryPage[PolicyDeclarationRow](
        snapshot_revision=query.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=len(inventory.policies),
        items=tuple(
            _policy_declaration_row(coverage.declaration, inventory)
            for coverage in inventory.policies[query.offset : query.offset + query.limit]
        ),
    )


def _policy_selection_row(
    topology: ClusterTopology,
    resource: NodeId,
    kind: PolicyKind,
    status: PolicySelectionStatus,
    policy_name: str | None,
) -> PolicySelectionRow:
    return PolicySelectionRow(
        node_id=node_wire_id(resource, is_missing=resource not in topology.all_node_ids),
        vhost=resource.vhost,
        name=resource.name,
        resource_kind="queue" if resource.kind is NodeKind.QUEUE else "exchange",
        policy_kind=kind,
        status=status,
        policy_name=policy_name,
    )


def serialize_policy_selections(
    topology: ClusterTopology, query: PolicySelectionsQuery
) -> PolicyInventoryPage[PolicySelectionRow]:
    """Project all SDK observations or the SDK-confirmed membership of one policy."""
    auditor = ClusterAuditor.from_topology(topology)
    window = slice(query.offset, query.offset + query.limit)

    if (
        query.policy_vhost is not None
        and query.policy_kind is not None
        and query.policy_name is not None
    ):
        policy = PolicyId(
            query.policy_vhost, query.policy_name, query.policy_kind, topology.cluster_id
        )
        coverage = auditor.policy_lookup(policy)
        if coverage is None:
            raise PolicyDeclarationNotFoundError
        total = len(coverage.selected_resources)
        items = tuple(
            _policy_selection_row(
                topology, resource, policy.kind, PolicySelectionStatus.SELECTED, policy.name
            )
            for resource in coverage.selected_resources[window]
        )
    else:
        observations = auditor.policy_inventory().selections
        total = len(observations)
        items = tuple(
            _policy_selection_row(
                topology,
                observation.resource,
                observation.kind,
                observation.status,
                observation.policy_name,
            )
            for observation in observations[window]
        )
    return PolicyInventoryPage[PolicySelectionRow](
        snapshot_revision=query.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=total,
        items=items,
    )


def _policy_exchange_reference_row(
    topology: ClusterTopology, reference: PolicyExchangeReference
) -> PolicyExchangeReferenceRow:
    policy, target = reference.policy, reference.target
    name = None if is_sensitive_capture_text(target.name) else target.name
    captured = (
        reference.status is PolicyExchangeReferenceStatus.PRESENT
        and target in topology.all_node_ids
    )
    return PolicyExchangeReferenceRow(
        policy=PolicyIdentityRow(
            cluster_id=policy.cluster_id, vhost=policy.vhost, kind=policy.kind, name=policy.name
        ),
        setting=reference.kind,
        status=reference.status,
        target_name=name,
        target_node_id=node_wire_id(target) if captured and name is not None else None,
    )


def _policy_setting_value(
    topology: ClusterTopology, policy: PolicyId, setting: str, value: str | int | None
) -> PolicySettingValue:
    text = str(value) if value is not None else None
    omitted = text is not None and is_sensitive_capture_text(text)
    target_id = None
    if isinstance(value, str) and not omitted and setting in PolicyExchangeReferenceKind:
        target = NodeId(policy.vhost, value, NodeKind.EXCHANGE, policy.cluster_id)
        if target in topology.all_node_ids:
            target_id = node_wire_id(target)
    return PolicySettingValue(
        value=None if omitted else text, value_omitted=omitted, target_node_id=target_id
    )


def _policy_priority_tie_row(
    topology: ClusterTopology, inventory: PolicyInventory, consequence: PolicyPriorityTieConsequence
) -> PolicyPriorityTieRow:
    first, second = consequence.tie.first, consequence.tie.second

    return PolicyPriorityTieRow(
        first=_policy_declaration_row(first, inventory),
        second=_policy_declaration_row(second, inventory),
        differences=tuple(
            PolicySettingDifferenceRow(
                setting=item.key,
                first=_policy_setting_value(topology, first.id, item.key, item.first_value),
                second=_policy_setting_value(topology, second.id, item.key, item.second_value),
                resource_types=item.resource_types,
            )
            for item in consequence.differences
        ),
        unavailable_keys=consequence.unavailable_keys,
        first_selected_resources=_observed_policy_selections(
            topology, first.id, consequence.first_selected_resources
        ),
        second_selected_resources=_observed_policy_selections(
            topology, second.id, consequence.second_selected_resources
        ),
    )


def _observed_policy_selections(
    topology: ClusterTopology, policy: PolicyId, resources: tuple[NodeId, ...]
) -> tuple[PolicySelectionRow, ...]:
    return tuple(
        _policy_selection_row(
            topology, resource, policy.kind, PolicySelectionStatus.SELECTED, policy.name
        )
        for resource in resources
    )


def _policy_shadowing_row(
    inventory: PolicyInventory, finding: PolicyShadowing
) -> PolicyShadowingRow:
    return PolicyShadowingRow(
        declaration=_policy_declaration_row(finding.declaration, inventory),
        higher_priority_policies=tuple(
            _policy_declaration_row(policy, inventory)
            for policy in finding.higher_priority_policies
        ),
        covered_resource_types=finding.covered_resource_types,
        remaining_resource_types=finding.remaining_resource_types,
        fully_shadowed=finding.fully_shadowed,
    )


def _catch_all_policy_row(
    topology: ClusterTopology, inventory: PolicyInventory, finding: CatchAllPolicyScope
) -> CatchAllPolicyRow:
    return CatchAllPolicyRow(
        declaration=_policy_declaration_row(finding.declaration, inventory),
        selected_resources=_observed_policy_selections(
            topology, finding.declaration.id, finding.selected_resources
        ),
        missing_selections=tuple(
            _policy_selection_row(
                topology,
                selection.resource,
                selection.kind,
                selection.status,
                selection.policy_name,
            )
            for selection in finding.missing_selections
        ),
    )


def serialize_policy_findings(
    topology: ClusterTopology, query: PolicyFindingsQuery
) -> PolicyFindingsPage:
    """Page SDK declaration findings with safe settings and captured graph links."""
    auditor = ClusterAuditor.from_topology(topology)
    window = slice(query.offset, query.offset + query.limit)
    items: tuple[PolicyFinding, ...]
    match query.kind:
        case PolicyFindingKind.EXCHANGE_REFERENCE:
            references = auditor.policy_exchange_references()
            total = len(references)
            items = tuple(
                _policy_exchange_reference_row(topology, item) for item in references[window]
            )
        case PolicyFindingKind.PRIORITY_TIE:
            ties = auditor.policy_priority_tie_consequences()
            inventory = auditor.policy_inventory()
            total = len(ties)
            items = tuple(
                _policy_priority_tie_row(topology, inventory, item) for item in ties[window]
            )
        case PolicyFindingKind.SHADOWING:
            shadowing = auditor.policy_shadowing()
            inventory = auditor.policy_inventory()
            total = len(shadowing)
            items = tuple(_policy_shadowing_row(inventory, item) for item in shadowing[window])
        case PolicyFindingKind.CATCH_ALL:
            scopes = auditor.catch_all_policy_scopes()
            inventory = auditor.policy_inventory()
            total = len(scopes)
            items = tuple(
                _catch_all_policy_row(topology, inventory, item) for item in scopes[window]
            )
    return PolicyFindingsPage(
        kind=query.kind,
        snapshot_revision=query.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=total,
        items=items,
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
