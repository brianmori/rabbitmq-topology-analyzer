"""Viewer-authorized cycle run, page, and detail routes."""

from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status
from pydantic import ValidationError

from core.concurrency import blocking_route
from core.query import NoQuery, SnapshotRevisionQuery  # noqa: TC001 - FastAPI resolves at runtime.
from core.security import require_viewer
from core.session import OwnerContext, require_owner_context
from cycles.result_index import cycle_run_response, read_cycle_detail, read_cycle_page
from cycles.schemas import (
    CycleDetail,  # noqa: TC001 - FastAPI resolves route annotations at runtime.
    CyclePage,  # noqa: TC001 - FastAPI resolves route annotations at runtime.
    CyclePageRequestQuery,  # noqa: TC001 - FastAPI resolves route annotations at runtime.
    CycleRunResponse,  # noqa: TC001 - FastAPI resolves route annotations at runtime.
    CycleStartRequest,  # noqa: TC001 - FastAPI resolves route annotations at runtime.
)
from cycles.sdk_bridge import execute_cycles
from jobs.models import AnalysisRun, JobStart, OperationKind, RunStatus
from jobs.routes import admit_run, owned_run, require_snapshot, validated_start_ids
from jobs.runtime import get_job_scheduler

router = APIRouter(tags=["cycles"], dependencies=[Depends(require_viewer)])


def _owned_cycle_run(
    run_id: str,
    snapshot_revision: str,
    owner_context: OwnerContext,
) -> AnalysisRun:
    return owned_run(
        run_id,
        snapshot_revision,
        owner_context,
        OperationKind.STRUCTURAL_CYCLES,
        OperationKind.MESSAGE_LOOP_CANDIDATES,
    )


def _response_for_run(run: AnalysisRun) -> CycleRunResponse:
    try:
        return cycle_run_response(run, get_job_scheduler().result_repository)
    except (OSError, ValidationError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The completed cycle result is unavailable.",
        ) from exc


def _require_succeeded(run: AnalysisRun) -> None:
    if run.status is not RunStatus.SUCCEEDED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="cycle_run_not_succeeded",
        )


@router.post("/cycle-runs", status_code=status.HTTP_202_ACCEPTED)
@blocking_route
def start_cycle_run(
    request: CycleStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> CycleRunResponse:
    """Atomically replay or admit one SDK cycle search."""
    analysis_id, key = validated_start_ids(request.analysis_id, idempotency_key)
    snapshot = require_snapshot(
        request.source, analysis_id, request.snapshot_revision, owner_context
    )

    parameters: dict[str, str | int | bool | None] = {"maxCycles": request.max_cycles}
    if request.include_all_cross_vhost:
        parameters["includeAllCrossVhost"] = True
    admission = admit_run(
        JobStart(
            owner_context=owner_context,
            operation=request.mode,
            source=request.source,
            analysis_id=analysis_id,
            snapshot_revision=request.snapshot_revision,
            topology=snapshot.topology,
            parameters=parameters,
            worker=execute_cycles,
        ),
        key,
    )

    if admission.replayed and admission.run.status.is_terminal:
        response.status_code = status.HTTP_200_OK
    return _response_for_run(admission.run)


@router.get("/cycle-runs/{run_id}")
@blocking_route
def get_cycle_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> CycleRunResponse:
    """Poll one owned cycle run and renew its heartbeat or terminal TTL."""
    run = _owned_cycle_run(run_id, query.snapshot_revision, owner_context)
    return _response_for_run(run)


@router.delete("/cycle-runs/{run_id}")
@blocking_route
def cancel_cycle_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> CycleRunResponse:
    """Cancel queued/running cycle work and return after process release."""
    current = _owned_cycle_run(run_id, query.snapshot_revision, owner_context)
    scheduler = get_job_scheduler()
    run = scheduler.cancel_owned(current.run_id, owner_context)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Run not found.")
    return _response_for_run(run)


@router.get("/cycle-runs/{run_id}/cycles")
@blocking_route
def get_cycle_page(
    run_id: str,
    query: Annotated[CyclePageRequestQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> CyclePage:
    """Filter, sort, and page summaries from one exact completed SDK run."""
    if (
        query.min_length is not None
        and query.max_length is not None
        and query.max_length < query.min_length
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="max_length must be at least min_length",
        )
    run = _owned_cycle_run(run_id, query.snapshot_revision, owner_context)
    _require_succeeded(run)
    try:
        return read_cycle_page(run, get_job_scheduler().result_repository, query)
    except (OSError, ValidationError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The completed cycle result is unavailable.",
        ) from exc


@router.get("/cycle-runs/{run_id}/cycles/{index}")
@blocking_route
def get_cycle_detail(
    run_id: str,
    index: int,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> CycleDetail:
    """Return the exact ordered node and representative edge path by SDK index."""
    run = _owned_cycle_run(run_id, query.snapshot_revision, owner_context)
    _require_succeeded(run)
    try:
        return read_cycle_detail(run, get_job_scheduler().result_repository, index)
    except IndexError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Cycle not found.",
        ) from exc
    except (OSError, ValidationError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The completed cycle result is unavailable.",
        ) from exc
