"""Viewer-authorized start, status, and cancellation for routing expectations."""

from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status

from core.concurrency import blocking_route
from core.query import NoQuery, SnapshotRevisionQuery  # noqa: TC001 - FastAPI resolves at runtime.
from core.security import require_viewer
from core.session import OwnerContext, require_owner_context
from jobs.models import JobStart, OperationKind, RunStatus
from jobs.routes import admit_run, owned_run, require_snapshot, validated_start_ids
from jobs.runtime import get_job_scheduler
from routing.schemas import (
    RoutingRunError,
    RoutingRunResponse,
    RoutingStartRequest,
    StoredRoutingEnvelope,
)
from routing.sdk_bridge import (
    InvalidRoutingSelection,
    execute_routing_expectation,
    validate_routing_selection,
)

if TYPE_CHECKING:
    from jobs.models import AnalysisRun

router = APIRouter(tags=["routing expectations"], dependencies=[Depends(require_viewer)])
_OPERATION = OperationKind.ROUTING_EXPECTATION


def _response_for_run(run: AnalysisRun) -> RoutingRunResponse:
    result = None
    if run.status is RunStatus.SUCCEEDED:
        try:
            envelope = StoredRoutingEnvelope.model_validate_json(
                get_job_scheduler().result_repository.read(run.run_id),
            )
            if (
                envelope.source is not run.source
                or envelope.analysis_id != run.analysis_id
                or envelope.snapshot_revision != run.snapshot_revision
                or envelope.parameters.origin_node_id != envelope.result.origin.node_id
                or envelope.parameters.routing_key != envelope.result.routing_key
                or envelope.parameters.expectation is not envelope.result.expectation
                or set(envelope.parameters.queue_node_ids)
                != {queue.node_id for queue in envelope.result.queues}
            ):
                raise ValueError("committed routing result does not match its run")
            result = envelope.result
        except (OSError, ValueError) as exc:
            raise HTTPException(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="The completed routing result is unavailable.",
            ) from exc

    return RoutingRunResponse(
        run_id=run.run_id,
        operation=_OPERATION,
        status=run.status,
        source=run.source,
        analysis_id=run.analysis_id,
        snapshot_revision=run.snapshot_revision,
        created_at=run.created_at,
        started_at=run.started_at,
        finished_at=run.finished_at,
        heartbeat_expires_at=run.heartbeat_expires_at,
        result_expires_at=run.result_expires_at,
        error=RoutingRunError(code=run.error.code, message=run.error.message)
        if run.error
        else None,
        result=result,
    )


@router.post("/routing-runs", status_code=status.HTTP_202_ACCEPTED)
@blocking_route
def start_routing_run(
    request: RoutingStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> RoutingRunResponse:
    """Admit or replay one full-snapshot routing expectation."""
    analysis_id, key = validated_start_ids(request.analysis_id, idempotency_key)
    snapshot = require_snapshot(
        request.source, analysis_id, request.snapshot_revision, owner_context
    )
    try:
        validate_routing_selection(snapshot.topology, request)
    except InvalidRoutingSelection as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    admission = admit_run(
        JobStart(
            owner_context=owner_context,
            operation=_OPERATION,
            source=request.source,
            analysis_id=analysis_id,
            snapshot_revision=request.snapshot_revision,
            topology=snapshot.topology,
            parameters={
                "originNodeId": request.origin_node_id,
                "routingKey": request.routing_key,
                "expectation": request.expectation.value,
                "queueNodeIds": tuple(sorted(set(request.queue_node_ids))),
            },
            worker=execute_routing_expectation,
        ),
        key,
    )
    if admission.replayed and admission.run.status.is_terminal:
        response.status_code = status.HTTP_200_OK
    return _response_for_run(admission.run)


@router.get("/routing-runs/{run_id}")
@blocking_route
def get_routing_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> RoutingRunResponse:
    """Read an owned run and renew its heartbeat or terminal retention."""
    return _response_for_run(owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION))


@router.delete("/routing-runs/{run_id}")
@blocking_route
def cancel_routing_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> RoutingRunResponse:
    """Cancel owned work and wait for scheduler process release."""
    current = owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION)
    run = get_job_scheduler().cancel_owned(current.run_id, owner_context)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Run not found.")
    return _response_for_run(run)
