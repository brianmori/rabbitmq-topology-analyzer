"""Viewer-authorized routing jobs and coverage pages."""

from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status

from core.concurrency import blocking_route
from core.query import NoQuery, SnapshotRevisionQuery  # noqa: TC001 - FastAPI resolves at runtime.
from core.security import require_viewer
from core.session import OwnerContext, require_owner_context
from jobs.models import JobStart, OperationKind, RunStatus
from jobs.routes import admit_run, owned_run, require_snapshot, validated_start_ids
from jobs.runtime import get_job_scheduler
from routing.coverage_index import read_routing_coverage_page, read_routing_coverage_summary
from routing.dead_letter_index import (
    read_dead_letter_coverage_page,
    read_dead_letter_coverage_summary,
)
from routing.schemas import (
    DeadLetterCoveragePage,
    DeadLetterCoveragePageQuery,
    DeadLetterCoverageRunResponse,
    DeadLetterCoverageStartRequest,
    RoutingBatchRunResponse,
    RoutingBatchStartRequest,
    RoutingCoveragePage,
    RoutingCoveragePageQuery,
    RoutingCoverageRunResponse,
    RoutingCoverageStartRequest,
    RoutingResult,
    RoutingRunError,
    RoutingRunResponse,
    RoutingSelection,
    RoutingStartRequest,
    StoredRoutingBatchEnvelope,
    StoredRoutingEnvelope,
)
from routing.sdk_bridge import (
    InvalidRoutingSelection,
    execute_dead_letter_coverage,
    execute_routing_batch,
    execute_routing_coverage,
    execute_routing_expectation,
    validate_routing_selection,
)

if TYPE_CHECKING:
    from jobs.models import AnalysisRun, JobParameter

router = APIRouter(tags=["routing"], dependencies=[Depends(require_viewer)])
_OPERATION = OperationKind.ROUTING_EXPECTATION
_BATCH_OPERATION = OperationKind.ROUTING_EXPECTATION_BATCH
_COVERAGE_OPERATION = OperationKind.EXCHANGE_ROUTING_COVERAGE
_DEAD_LETTER_OPERATION = OperationKind.DEAD_LETTER_COVERAGE
type RoutingResponse = (
    RoutingRunResponse
    | RoutingBatchRunResponse
    | RoutingCoverageRunResponse
    | DeadLetterCoverageRunResponse
)


def _evidence_matches(selection: RoutingSelection, result: RoutingResult) -> bool:
    return (
        selection.origin_node_id == result.origin.node_id
        and selection.routing_key == result.routing_key
        and selection.expectation is result.expectation
        and set(selection.queue_node_ids) == {queue.node_id for queue in result.queues}
    )


def _read_envelope(run: AnalysisRun) -> StoredRoutingEnvelope | StoredRoutingBatchEnvelope:
    try:
        data = get_job_scheduler().result_repository.read(run.run_id)
        envelope: StoredRoutingEnvelope | StoredRoutingBatchEnvelope
        if run.operation is _BATCH_OPERATION:
            envelope = StoredRoutingBatchEnvelope.model_validate_json(data)
            matches = len(envelope.parameters.checks) == len(envelope.result.checks) and all(
                check.name == result.name and _evidence_matches(check, result)
                for check, result in zip(
                    envelope.parameters.checks, envelope.result.checks, strict=True
                )
            )
        else:
            envelope = StoredRoutingEnvelope.model_validate_json(data)
            matches = _evidence_matches(envelope.parameters, envelope.result)
        if (
            not matches
            or envelope.source is not run.source
            or envelope.analysis_id != run.analysis_id
            or envelope.snapshot_revision != run.snapshot_revision
        ):
            raise ValueError("committed routing result does not match its run")
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The completed routing result is unavailable.",
        ) from exc
    return envelope


def _response_for_run(run: AnalysisRun) -> RoutingResponse:
    response = {
        "run_id": run.run_id,
        "operation": run.operation,
        "status": run.status,
        "source": run.source,
        "analysis_id": run.analysis_id,
        "snapshot_revision": run.snapshot_revision,
        "created_at": run.created_at,
        "started_at": run.started_at,
        "finished_at": run.finished_at,
        "heartbeat_expires_at": run.heartbeat_expires_at,
        "result_expires_at": run.result_expires_at,
        "error": RoutingRunError(code=run.error.code, message=run.error.message)
        if run.error
        else None,
    }
    if run.operation in (_COVERAGE_OPERATION, _DEAD_LETTER_OPERATION):
        read_summary = (
            read_dead_letter_coverage_summary
            if run.operation is _DEAD_LETTER_OPERATION
            else read_routing_coverage_summary
        )
        if run.status is RunStatus.SUCCEEDED:
            try:
                response["result"] = read_summary(run, get_job_scheduler().result_repository)
            except (OSError, ValueError) as exc:
                raise HTTPException(
                    status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="The completed routing result is unavailable.",
                ) from exc
        else:
            response["result"] = None
        if run.operation is _DEAD_LETTER_OPERATION:
            return DeadLetterCoverageRunResponse.model_validate(response)
        return RoutingCoverageRunResponse.model_validate(response)
    envelope = _read_envelope(run) if run.status is RunStatus.SUCCEEDED else None
    response["result"] = envelope.result if envelope else None
    if run.operation is _BATCH_OPERATION:
        return RoutingBatchRunResponse.model_validate(response)
    return RoutingRunResponse.model_validate(response)


def _selection_parameters(selection: RoutingSelection) -> dict[str, JobParameter]:
    return {
        "originNodeId": selection.origin_node_id,
        "routingKey": selection.routing_key,
        "expectation": selection.expectation.value,
        "queueNodeIds": tuple(sorted(set(selection.queue_node_ids))),
    }


def _start_run(
    request: RoutingStartRequest
    | RoutingBatchStartRequest
    | RoutingCoverageStartRequest
    | DeadLetterCoverageStartRequest,
    response: Response,
    owner_context: OwnerContext,
    idempotency_key: str,
) -> RoutingResponse:
    analysis_id, key = validated_start_ids(request.analysis_id, idempotency_key)
    snapshot = require_snapshot(
        request.source, analysis_id, request.snapshot_revision, owner_context
    )
    try:
        parameters: dict[str, JobParameter]
        if isinstance(request, DeadLetterCoverageStartRequest):
            parameters = {}
            operation, worker = _DEAD_LETTER_OPERATION, execute_dead_letter_coverage
        elif isinstance(request, RoutingCoverageStartRequest):
            parameters = {"routingKey": request.routing_key}
            operation, worker = _COVERAGE_OPERATION, execute_routing_coverage
        elif isinstance(request, RoutingBatchStartRequest):
            for check in request.checks:
                validate_routing_selection(snapshot.topology, check)
            parameters = {
                "checks": tuple(
                    {"name": check.name, **_selection_parameters(check)} for check in request.checks
                ),
            }
            operation, worker = _BATCH_OPERATION, execute_routing_batch
        else:
            validate_routing_selection(snapshot.topology, request)
            parameters = _selection_parameters(request)
            operation, worker = _OPERATION, execute_routing_expectation
    except InvalidRoutingSelection as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    admission = admit_run(
        JobStart(
            owner_context=owner_context,
            operation=operation,
            source=request.source,
            analysis_id=analysis_id,
            snapshot_revision=request.snapshot_revision,
            topology=snapshot.topology,
            parameters=parameters,
            worker=worker,
        ),
        key,
    )
    if admission.replayed and admission.run.status.is_terminal:
        response.status_code = status.HTTP_200_OK
    return _response_for_run(admission.run)


@router.post(
    "/routing-runs", status_code=status.HTTP_202_ACCEPTED, response_model=RoutingRunResponse
)
@blocking_route
def start_routing_run(
    request: RoutingStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> RoutingResponse:
    """Admit or replay one full-snapshot routing expectation."""
    return _start_run(request, response, owner_context, idempotency_key)


@router.post(
    "/routing-runs/batch",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RoutingBatchRunResponse,
)
@blocking_route
def start_routing_batch(
    request: RoutingBatchStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> RoutingResponse:
    """Admit or replay one ordered batch on the full snapshot."""
    return _start_run(request, response, owner_context, idempotency_key)


@router.post(
    "/routing-runs/coverage",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RoutingCoverageRunResponse,
)
@blocking_route
def start_routing_coverage(
    request: RoutingCoverageStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> RoutingResponse:
    """Admit or replay coverage for every exchange in the full snapshot."""
    return _start_run(request, response, owner_context, idempotency_key)


@router.post(
    "/routing-runs/dead-letter-coverage",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=DeadLetterCoverageRunResponse,
)
@blocking_route
def start_dead_letter_coverage(
    request: DeadLetterCoverageStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> RoutingResponse:
    """Admit or replay dead-letter coverage for every captured queue."""
    return _start_run(request, response, owner_context, idempotency_key)


def _owned_routing_run(
    run_id: str, snapshot_revision: str, owner_context: OwnerContext
) -> AnalysisRun:
    return owned_run(
        run_id,
        snapshot_revision,
        owner_context,
        _OPERATION,
        _BATCH_OPERATION,
        _COVERAGE_OPERATION,
        _DEAD_LETTER_OPERATION,
    )


@router.get("/routing-runs/{run_id}")
@blocking_route
def get_routing_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> RoutingResponse:
    """Read an owned run and renew its heartbeat or terminal retention."""
    return _response_for_run(_owned_routing_run(run_id, query.snapshot_revision, owner_context))


@router.delete("/routing-runs/{run_id}")
@blocking_route
def cancel_routing_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> RoutingResponse:
    """Cancel owned work and wait for scheduler process release."""
    current = _owned_routing_run(run_id, query.snapshot_revision, owner_context)
    run = get_job_scheduler().cancel_owned(current.run_id, owner_context)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Run not found.")
    return _response_for_run(run)


@router.get("/routing-runs/{run_id}/exchanges")
@blocking_route
def get_routing_coverage_page(
    run_id: str,
    query: Annotated[RoutingCoveragePageQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> RoutingCoveragePage:
    """Page the completed result for one owned exchange coverage job."""
    run = owned_run(run_id, query.snapshot_revision, owner_context, _COVERAGE_OPERATION)
    if run.status is not RunStatus.SUCCEEDED:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="routing_coverage_not_succeeded")
    try:
        return read_routing_coverage_page(run, get_job_scheduler().result_repository, query)
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The completed routing result is unavailable.",
        ) from exc


@router.get("/routing-runs/{run_id}/queues")
@blocking_route
def get_dead_letter_coverage_page(
    run_id: str,
    query: Annotated[DeadLetterCoveragePageQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
) -> DeadLetterCoveragePage:
    """Page the completed result for one owned dead-letter coverage job."""
    run = owned_run(run_id, query.snapshot_revision, owner_context, _DEAD_LETTER_OPERATION)
    if run.status is not RunStatus.SUCCEEDED:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="dead_letter_coverage_not_succeeded")
    try:
        return read_dead_letter_coverage_page(run, get_job_scheduler().result_repository, query)
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The completed routing result is unavailable.",
        ) from exc
