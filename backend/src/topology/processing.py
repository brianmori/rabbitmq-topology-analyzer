"""Process snapshot-scoped SDK lookups in a shared compute worker."""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from jobs.immediate import ImmediateProcessError, run_immediate_process
from topology.schemas import (
    DeclarationCompatibilityQuery,
    PermissionExplanationRequest,
    PolicyFindingsQuery,
    PolicyInventoryQuery,
    PolicySelectionsQuery,
    PrincipalExposureRequest,
    PrincipalPermissionDetailRequest,
    PrincipalPermissionsRequest,
    PublicationReachabilityRequest,
    QueueLimitsQuery,
    TopologyDirectReferencesQuery,
    TopologyFindingsQuery,
    TopologyTraceQuery,
    VhostPermissionDetailRequest,
    VhostPermissionsRequest,
)
from topology.sdk_bridge import (
    CapturedPrincipalNotFoundError,
    CapturedVhostNotFoundError,
    DirectReferenceResourceInvalidError,
    DirectReferenceResourceNotFoundError,
    PolicyDeclarationNotFoundError,
    TraceResourceInvalidError,
    serialize_declaration_compatibility,
    serialize_permission_explanation,
    serialize_policy_findings,
    serialize_policy_inventory,
    serialize_policy_selections,
    serialize_principal_exposure,
    serialize_principal_permission_detail,
    serialize_principal_permissions,
    serialize_publication_reachability,
    serialize_queue_limits,
    serialize_topology_direct_references,
    serialize_topology_findings,
    serialize_topology_trace,
    serialize_vhost_permission_detail,
    serialize_vhost_permissions,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from multiprocessing.connection import Connection

    from rabbitmq_management_sdk.topology import ClusterTopology

    from core.capture_text import CaptureHashFingerprints
    from core.schemas import CamelModel
    from jobs.scheduler import JobScheduler


type PermissionsReadQuery = (
    PrincipalPermissionsRequest
    | PrincipalPermissionDetailRequest
    | PrincipalExposureRequest
    | PermissionExplanationRequest
    | PublicationReachabilityRequest
    | VhostPermissionsRequest
    | VhostPermissionDetailRequest
)

type TopologyReadQuery = (
    TopologyTraceQuery
    | TopologyDirectReferencesQuery
    | TopologyFindingsQuery
    | DeclarationCompatibilityQuery
    | QueueLimitsQuery
    | PolicyInventoryQuery
    | PermissionsReadQuery
)

_PROCESS_NAMES = {
    TopologyTraceQuery: "analysis-topology-trace",
    TopologyDirectReferencesQuery: "analysis-topology-direct-references",
    TopologyFindingsQuery: "analysis-topology-findings",
    DeclarationCompatibilityQuery: "analysis-declaration-compatibility",
    QueueLimitsQuery: "analysis-queue-limits",
    PolicyInventoryQuery: "analysis-policy-inventory",
    PolicyFindingsQuery: "analysis-policy-findings",
    PolicySelectionsQuery: "analysis-policy-selections",
    PrincipalPermissionsRequest: "analysis-principal-permissions",
    PrincipalPermissionDetailRequest: "analysis-principal-permission-detail",
    PrincipalExposureRequest: "analysis-principal-exposure",
    PermissionExplanationRequest: "analysis-permission-explanation",
    PublicationReachabilityRequest: "analysis-publication-reachability",
    VhostPermissionsRequest: "analysis-vhost-permissions",
    VhostPermissionDetailRequest: "analysis-vhost-permission-detail",
}


@dataclass(frozen=True, slots=True)
class _TopologyReadRequest:
    topology: ClusterTopology
    query: TopologyReadQuery
    capture_hash_fingerprints: CaptureHashFingerprints


def _project_topology_read(request: _TopologyReadRequest) -> CamelModel:
    """Select the safe SDK projection for the requested read."""
    topology, query = request.topology, request.query
    result: CamelModel
    match query:
        case TopologyTraceQuery():
            result = serialize_topology_trace(topology, query)
        case TopologyDirectReferencesQuery():
            result = serialize_topology_direct_references(topology, query)
        case TopologyFindingsQuery():
            result = serialize_topology_findings(topology, query)
        case DeclarationCompatibilityQuery():
            result = serialize_declaration_compatibility(
                topology, query, request.capture_hash_fingerprints
            )
        case QueueLimitsQuery():
            result = serialize_queue_limits(topology, query, request.capture_hash_fingerprints)
        case PolicySelectionsQuery():
            result = serialize_policy_selections(topology, query)
        case PolicyFindingsQuery():
            result = serialize_policy_findings(topology, query)
        case PolicyInventoryQuery():
            result = serialize_policy_inventory(topology, query)
        case _:
            result = _project_permissions_read(topology, query, request.capture_hash_fingerprints)
    return result


def _project_permissions_read(
    topology: ClusterTopology,
    query: PermissionsReadQuery,
    capture_hash_fingerprints: CaptureHashFingerprints,
) -> CamelModel:
    """Select the allowlisted projection for a Users and permissions read."""
    result: CamelModel
    match query:
        case PrincipalPermissionsRequest():
            result = serialize_principal_permissions(topology, query)
        case PrincipalExposureRequest():
            result = serialize_principal_exposure(topology, query)
        case PrincipalPermissionDetailRequest():
            result = serialize_principal_permission_detail(topology, query)
        case PermissionExplanationRequest():
            result = serialize_permission_explanation(topology, query, capture_hash_fingerprints)
        case PublicationReachabilityRequest():
            result = serialize_publication_reachability(topology, query, capture_hash_fingerprints)
        case VhostPermissionsRequest():
            result = serialize_vhost_permissions(topology, query)
        case VhostPermissionDetailRequest():
            result = serialize_vhost_permission_detail(topology, query)
    return result


def _read_child(request: _TopologyReadRequest, connection: Connection) -> None:
    """Run the SDK lookup and encode the safe response in the spawned worker."""
    try:
        result = _project_topology_read(request)
        connection.send(("success", result.model_dump_json(by_alias=True).encode()))
    except TraceResourceInvalidError:
        connection.send(("invalid_trace_resource",))
    except DirectReferenceResourceInvalidError:
        connection.send(("invalid_reference_resource",))
    except DirectReferenceResourceNotFoundError:
        connection.send(("unknown_reference_resource",))
    except PolicyDeclarationNotFoundError:
        connection.send(("unknown_policy_declaration",))
    except CapturedPrincipalNotFoundError:
        connection.send(("unknown_captured_principal",))
    except CapturedVhostNotFoundError:
        connection.send(("unknown_captured_vhost",))
    except BaseException:
        connection.send(("failure",))
    finally:
        connection.close()


async def process_topology_read(
    topology: ClusterTopology,
    query: TopologyReadQuery,
    *,
    scheduler: JobScheduler,
    is_disconnected: Callable[[], Awaitable[bool]],
    capture_hash_fingerprints: CaptureHashFingerprints = frozenset(),
) -> bytes:
    """Return one serialized SDK result on the captured topology."""
    message = await run_immediate_process(
        _TopologyReadRequest(topology, query, capture_hash_fingerprints),
        scheduler=scheduler,
        is_disconnected=is_disconnected,
        child_target=_read_child,
        process_name=_PROCESS_NAMES[type(query)],
    )
    match message:
        case ("success", bytes(payload)):
            return payload
        case ("invalid_trace_resource",):
            raise TraceResourceInvalidError
        case ("invalid_reference_resource",):
            raise DirectReferenceResourceInvalidError
        case ("unknown_reference_resource",):
            raise DirectReferenceResourceNotFoundError
        case ("unknown_policy_declaration",):
            raise PolicyDeclarationNotFoundError
        case ("unknown_captured_principal",):
            raise CapturedPrincipalNotFoundError
        case ("unknown_captured_vhost",):
            raise CapturedVhostNotFoundError
        case _:
            raise ImmediateProcessError
