"""Viewer-authorized policy check runs on one exact captured queue."""

from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status

from core.capture_text import capture_display_policy
from core.concurrency import blocking_route
from core.query import NoQuery, SnapshotRevisionQuery  # noqa: TC001 - FastAPI resolves at runtime.
from core.security import require_viewer
from core.session import OwnerContext, require_owner_context
from jobs.models import JobStart, OperationKind, RunStatus
from jobs.routes import admit_run, owned_run, require_snapshot, validated_start_ids
from jobs.runtime import get_job_scheduler
from policy_checks.schemas import (
    DeadLetterExchangeIs,
    PolicyCheckRunResponse,
    PolicyCheckStartRequest,
    SelectsPolicy,
    StoredPolicyCheck,
)
from policy_checks.sdk_bridge import execute_policy_check, require_policy_queue

if TYPE_CHECKING:
    from jobs.models import AnalysisRun

router = APIRouter(
    prefix="/policy-check-runs", tags=["policy checks"], dependencies=[Depends(require_viewer)]
)
_OPERATION = OperationKind.POLICY_CHECK


def _response_for_run(run: AnalysisRun) -> PolicyCheckRunResponse:
    response = PolicyCheckRunResponse.model_validate(run)
    if run.status is RunStatus.SUCCEEDED:
        try:
            data = get_job_scheduler().result_repository.read(run.run_id)
            envelope = StoredPolicyCheck.model_validate_json(data)
            if (
                envelope.source is not run.source
                or envelope.analysis_id != run.analysis_id
                or envelope.snapshot_revision != run.snapshot_revision
                or envelope.result.queue_node_id != envelope.parameters.queue_node_id
                or tuple(row.condition for row in envelope.result.conditions)
                != envelope.parameters.conditions
            ):
                raise ValueError("committed policy evidence does not match its run")
        except (OSError, ValueError) as exc:
            raise HTTPException(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="The completed policy check is unavailable.",
            ) from exc
        response.result = envelope.result
    return response


@router.post("", status_code=status.HTTP_202_ACCEPTED)
@blocking_route
def start_policy_check(
    request: PolicyCheckStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> PolicyCheckRunResponse:
    """Admit or replay one check against an authorized queue and revision."""
    analysis_id, key = validated_start_ids(request.analysis_id, idempotency_key)
    snapshot = require_snapshot(
        request.source, analysis_id, request.snapshot_revision, owner_context
    )
    try:
        require_policy_queue(snapshot.topology, request.queue_node_id)
    except (ValueError, RecursionError) as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, detail="policy_check_queue_invalid"
        ) from exc
    display = capture_display_policy(fingerprints=snapshot.capture_hash_fingerprints)
    for condition in request.conditions:
        if (isinstance(condition, SelectsPolicy) and display(condition.policy_name) is None) or (
            isinstance(condition, DeadLetterExchangeIs) and display(condition.exchange_name) is None
        ):
            raise HTTPException(422, detail="policy_check_name_invalid")
    admission = admit_run(
        JobStart(
            owner_context=owner_context,
            operation=_OPERATION,
            source=request.source,
            analysis_id=analysis_id,
            snapshot_revision=request.snapshot_revision,
            topology=snapshot.topology,
            parameters={
                "queueNodeId": request.queue_node_id,
                "conditions": tuple(
                    item.model_dump(mode="json", by_alias=True) for item in request.conditions
                ),
            },
            worker=execute_policy_check,
            capture_hash_fingerprints=snapshot.capture_hash_fingerprints,
        ),
        key,
    )
    if admission.replayed and admission.run.status.is_terminal:
        response.status_code = status.HTTP_200_OK
    response.headers["Cache-Control"] = "no-store"
    return _response_for_run(admission.run)


@router.get("/{run_id}")
@blocking_route
def get_policy_check(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    response: Response,
) -> PolicyCheckRunResponse:
    """Read an owned check and renew its heartbeat or terminal retention."""
    response.headers["Cache-Control"] = "no-store"
    return _response_for_run(owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION))


@router.delete("/{run_id}")
@blocking_route
def cancel_policy_check(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    response: Response,
) -> PolicyCheckRunResponse:
    """Cancel an owned check and await scheduler process release."""
    current = owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION)
    run = get_job_scheduler().cancel_owned(current.run_id, owner_context)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Run not found.")
    response.headers["Cache-Control"] = "no-store"
    return _response_for_run(run)
