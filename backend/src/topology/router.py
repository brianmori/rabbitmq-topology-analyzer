"""Viewer-authorized topology graph and download endpoints."""

from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status

from analyses.validation import validate_analysis_id
from core.concurrency import blocking_route, run_blocking
from core.security import require_viewer
from core.session import OwnerContext, get_optional_owner_context
from core.state import AnalysisSource, resolve_analysis
from jobs.immediate import (
    ImmediateCapacityUnavailableError,
    ImmediateProcessError,
    ImmediateRequestDisconnectedError,
)
from jobs.runtime import get_job_scheduler
from topology.processing import process_topology_trace
from topology.schemas import (
    TopologyExport,
    TopologyExportQuery,
    TopologyQuery,
    TopologyResponse,
    TopologyTraceQuery,
    TopologyTraceResponse,
)
from topology.sdk_bridge import (
    TraceResourceInvalidError,
    serialize_topology,
    serialize_topology_export,
)

if TYPE_CHECKING:
    from core.state import AnalysisSnapshot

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


@router.get("/topology")
@blocking_route
def get_topology(
    query: Annotated[TopologyQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
) -> TopologyResponse:
    """Return the complete safe graph for one accessible snapshot."""
    return serialize_topology(_resolve_topology(query, owner_context))


@router.get("/topology/trace", response_model=TopologyTraceResponse)
async def get_topology_trace(
    query: Annotated[TopologyTraceQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    request: Request,
) -> Response:
    """Return the directed trace for one captured resource in an exact revision."""
    snapshot = await run_blocking(_resolve_topology, query, owner_context)
    if snapshot.snapshot_revision != query.snapshot_revision:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="snapshot_revision_mismatch"
        )
    try:
        trace = await process_topology_trace(
            snapshot.topology,
            query,
            scheduler=get_job_scheduler(),
            is_disconnected=request.is_disconnected,
        )
    except TraceResourceInvalidError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail="trace_resource_invalid"
        ) from exc
    except ImmediateCapacityUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="analysis_capacity_unavailable",
            headers={"Retry-After": "1"},
        ) from exc
    except ImmediateRequestDisconnectedError as exc:
        raise HTTPException(status_code=499, detail="trace_request_cancelled") from exc
    except ImmediateProcessError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR) from exc
    return Response(
        content=trace, media_type="application/json", headers={"Cache-Control": "no-store"}
    )


@router.get("/topology/export")
@blocking_route
def export_topology(
    query: Annotated[TopologyExportQuery, Query()],
    owner_context: Annotated[OwnerContext | None, Depends(get_optional_owner_context)],
    response: Response,
) -> TopologyExport:
    """Download the complete safe graph for the requested capture revision."""
    snapshot = _resolve_topology(query, owner_context)
    if snapshot.snapshot_revision != query.snapshot_revision:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="snapshot_revision_mismatch",
        )
    filename = f"{snapshot.analysis_id}.topology.json"
    response.headers["Content-Disposition"] = f'attachment; filename="{filename}"'
    response.headers["Cache-Control"] = "no-store"
    return serialize_topology_export(snapshot)
