"""Viewer-authorized topology graph and download endpoints."""

from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status

from analyses.validation import validate_analysis_id
from core.concurrency import blocking_route, run_blocking
from core.query import NoQuery  # noqa: TC001 - FastAPI resolves at runtime.
from core.security import require_viewer
from core.session import OwnerContext, get_optional_owner_context
from core.state import AnalysisSource, resolve_analysis
from jobs.immediate import (
    ImmediateCapacityUnavailableError,
    ImmediateProcessError,
    ImmediateRequestDisconnectedError,
)
from jobs.runtime import get_job_scheduler
from topology.permission_operation_schemas import PermissionExplanationResponse
from topology.processing import process_topology_read
from topology.publication_schemas import PublicationResponse
from topology.schemas import (
    DeclarationCompatibilityPage,
    DeclarationCompatibilityQuery,
    PermissionExplanationRequest,
    PolicyDeclarationRow,
    PolicyFindingsPage,
    PolicyFindingsQuery,
    PolicyInventoryPage,
    PolicyInventoryQuery,
    PolicySelectionRow,
    PolicySelectionsQuery,
    PrincipalExposureEvidence,
    PrincipalExposureRequest,
    PrincipalPermissionDetail,
    PrincipalPermissionDetailRequest,
    PrincipalPermissionsPage,
    PrincipalPermissionsRequest,
    PublicationReachabilityRequest,
    QueueLimitsPage,
    QueueLimitsQuery,
    TopicBindingCompatibilityPage,
    TopologyDirectReferencesQuery,
    TopologyDirectReferencesResponse,
    TopologyExport,
    TopologyFindingsPage,
    TopologyFindingsQuery,
    TopologyQuery,
    TopologyResponse,
    TopologySnapshotQuery,
    TopologyTraceQuery,
    TopologyTraceResponse,
    VhostPermissionDetail,
    VhostPermissionDetailRequest,
    VhostPermissionsPage,
    VhostPermissionsRequest,
)
from topology.sdk_bridge import (
    CapturedPrincipalNotFoundError,
    CapturedVhostNotFoundError,
    DirectReferenceResourceInvalidError,
    DirectReferenceResourceNotFoundError,
    PolicyDeclarationNotFoundError,
    TraceResourceInvalidError,
    serialize_topology,
    serialize_topology_export,
)

if TYPE_CHECKING:
    from core.state import AnalysisSnapshot
    from topology.processing import PermissionsReadQuery, TopologyReadQuery

router = APIRouter(tags=["topology"], dependencies=[Depends(require_viewer)])


def _resolve_topology(query: TopologyQuery, owner_context: OwnerContext | None) -> AnalysisSnapshot:
    try:
        validated_analysis_id = validate_analysis_id(query.analysis_id)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc
    if query.source is AnalysisSource.SESSION and owner_context is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="X-Session-Token is required for a session analysis.",
        )

    snapshot = resolve_analysis(query.source, validated_analysis_id, owner_context)
    if snapshot is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Analysis not found.")
    return snapshot


def _resolve_topology_revision(
    query: TopologySnapshotQuery, owner_context: OwnerContext | None
) -> AnalysisSnapshot:
    snapshot = _resolve_topology(query, owner_context)
    if snapshot.snapshot_revision != query.snapshot_revision:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="snapshot_revision_mismatch"
        )
    return snapshot


@router.get("/topology")
@blocking_route
def get_topology(
    query: Annotated[TopologyQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
) -> TopologyResponse:
    """Return the complete safe graph for one accessible snapshot."""
    return serialize_topology(_resolve_topology(query, owner_context))


async def _read_topology(
    query: TopologyReadQuery,
    owner_context: OwnerContext | None,
    request: Request,
    *,
    cancelled_code: str,
) -> Response:
    snapshot = await run_blocking(_resolve_topology_revision, query, owner_context)
    try:
        result = await process_topology_read(
            snapshot.topology,
            query,
            scheduler=get_job_scheduler(),
            is_disconnected=request.is_disconnected,
            capture_hash_fingerprints=(
                snapshot.capture_hash_fingerprints
                if isinstance(
                    query,
                    DeclarationCompatibilityQuery
                    | QueueLimitsQuery
                    | PermissionExplanationRequest
                    | PublicationReachabilityRequest,
                )
                else frozenset()
            ),
        )
    except TraceResourceInvalidError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail="trace_resource_invalid"
        ) from exc
    except DirectReferenceResourceInvalidError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="direct_reference_resource_invalid",
        ) from exc
    except DirectReferenceResourceNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="direct_reference_resource_not_found"
        ) from exc
    except PolicyDeclarationNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="policy_declaration_not_found"
        ) from exc
    except CapturedPrincipalNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="captured_principal_not_found"
        ) from exc
    except CapturedVhostNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="captured_vhost_not_found"
        ) from exc
    except ImmediateCapacityUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="analysis_capacity_unavailable",
            headers={"Retry-After": "1"},
        ) from exc
    except ImmediateRequestDisconnectedError as exc:
        raise HTTPException(status_code=499, detail=cancelled_code) from exc
    except ImmediateProcessError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR) from exc
    return Response(
        content=result, media_type="application/json", headers={"Cache-Control": "no-store"}
    )


@router.get("/topology/trace", response_model=TopologyTraceResponse)
async def get_topology_trace(
    query: Annotated[TopologyTraceQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return the directed trace for one captured resource in an exact revision."""
    return await _read_topology(
        query, owner_context, request, cancelled_code="trace_request_cancelled"
    )


@router.get("/topology/direct-references", response_model=TopologyDirectReferencesResponse)
async def get_topology_direct_references(
    query: Annotated[TopologyDirectReferencesQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return SDK references to a queue or exchange in an exact revision."""
    return await _read_topology(query, owner_context, request, cancelled_code="request_cancelled")


@router.get("/topology/findings", response_model=TopologyFindingsPage)
async def get_topology_findings(
    query: Annotated[TopologyFindingsQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return a bounded page of SDK facts on the exact snapshot."""
    return await _read_topology(query, owner_context, request, cancelled_code="request_cancelled")


@router.get("/topology/queue-limits", response_model=QueueLimitsPage)
async def get_queue_limits(
    query: Annotated[QueueLimitsQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return effective queue limits and delivery evidence for an exact capture."""
    return await _read_topology(query, owner_context, request, cancelled_code="request_cancelled")


@router.get(
    "/topology/declaration-compatibility",
    response_model=DeclarationCompatibilityPage | TopicBindingCompatibilityPage,
)
async def get_declaration_compatibility(
    query: Annotated[DeclarationCompatibilityQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return one page of SDK declaration compatibility evidence."""
    return await _read_topology(query, owner_context, request, cancelled_code="request_cancelled")


@router.get("/topology/policies", response_model=PolicyInventoryPage[PolicyDeclarationRow])
async def get_policy_inventory(
    query: Annotated[PolicyInventoryQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return a page of regular and operator policies on the exact capture."""
    return await _read_topology(query, owner_context, request, cancelled_code="request_cancelled")


@router.get("/topology/policy-selections", response_model=PolicyInventoryPage[PolicySelectionRow])
async def get_policy_selections(
    query: Annotated[PolicySelectionsQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return captured selection evidence or confirmed resources for one policy."""
    return await _read_topology(query, owner_context, request, cancelled_code="request_cancelled")


@router.get("/topology/policy-findings", response_model=PolicyFindingsPage)
async def get_policy_findings(
    query: Annotated[PolicyFindingsQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return one page of SDK policy findings on the exact capture."""
    return await _read_topology(query, owner_context, request, cancelled_code="request_cancelled")


async def _read_permissions(
    payload: PermissionsReadQuery,
    owner_context: OwnerContext | None,
    request: Request,
) -> Response:
    try:
        return await _read_topology(
            payload, owner_context, request, cancelled_code="request_cancelled"
        )
    except HTTPException as exc:
        exc.headers = {**(exc.headers or {}), "Cache-Control": "no-store"}
        raise


@router.post(
    "/topology/principals",
    response_model=PrincipalPermissionsPage,
)
async def get_principal_permissions(
    payload: PrincipalPermissionsRequest,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Page captured principal names in a readable capture."""
    return await _read_permissions(payload, owner_context, request)


@router.post(
    "/topology/principals/detail",
    response_model=PrincipalPermissionDetail,
)
async def get_principal_permission_detail(
    payload: PrincipalPermissionDetailRequest,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return captured grants and tags for one exact principal name."""
    return await _read_permissions(payload, owner_context, request)


@router.post("/topology/principals/exposure", response_model=PrincipalExposureEvidence)
async def get_principal_exposure(
    payload: PrincipalExposureRequest,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Page the selected exposure evidence for an exact captured principal."""
    return await _read_permissions(payload, owner_context, request)


@router.post("/topology/principals/explain", response_model=PermissionExplanationResponse)
async def explain_principal_permission(
    payload: PermissionExplanationRequest,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Explain one offline AMQP example for a principal in a readable capture."""
    return await _read_permissions(payload, owner_context, request)


@router.post("/topology/principals/publication-reachability", response_model=PublicationResponse)
async def get_publication_reachability(
    payload: PublicationReachabilityRequest,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Page the modeled publication on the caller's exact readable revision."""
    return await _read_permissions(payload, owner_context, request)


@router.post("/topology/vhost-permissions", response_model=VhostPermissionsPage)
async def get_vhost_permissions(
    payload: VhostPermissionsRequest,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Page captured virtual hosts in a readable capture."""
    return await _read_permissions(payload, owner_context, request)


@router.post("/topology/vhost-permissions/detail", response_model=VhostPermissionDetail)
async def get_vhost_permission_detail(
    payload: VhostPermissionDetailRequest,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return grant pages and cap evidence for an exact captured virtual host."""
    return await _read_permissions(payload, owner_context, request)


@router.get("/topology/export")
@blocking_route
def export_topology(
    query: Annotated[TopologySnapshotQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    response: Response,
) -> TopologyExport:
    """Download the complete safe graph for the requested capture revision."""
    snapshot = _resolve_topology_revision(query, owner_context)
    filename = f"{snapshot.analysis_id}.topology.json"
    response.headers["Content-Disposition"] = f'attachment; filename="{filename}"'
    response.headers["Cache-Control"] = "no-store"
    return serialize_topology_export(snapshot)
