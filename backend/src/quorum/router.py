"""Viewer-authorized quorum runs and snapshot-scoped result pages."""

import json
from contextlib import contextmanager
from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status

from core.capture_text import capture_display_policy
from core.concurrency import blocking_route
from core.query import NoQuery, SnapshotRevisionQuery  # noqa: TC001 - FastAPI resolves at runtime.
from core.security import require_viewer
from core.session import OwnerContext, require_owner_context
from jobs.indexed_rows import read_indexed_rows
from jobs.models import JobStart, OperationKind, RunStatus, parse_uuid4
from jobs.routes import admit_run, owned_run, require_snapshot, validated_start_ids
from jobs.runtime import get_job_scheduler
from jobs.schemas import RunResponse
from quorum.schemas import (
    QuorumPage,
    QuorumPageQuery,
    QuorumParameters,
    QuorumQueueRow,
    QuorumResult,
    QuorumRunResponse,
    QuorumStartRequest,
    StoredQuorumMetadata,
)
from quorum.sdk_bridge import captured_broker_nodes, execute_quorum_resilience

if TYPE_CHECKING:
    from collections.abc import Iterator
    from typing import BinaryIO

    from jobs.models import AnalysisRun

router = APIRouter(
    prefix="/quorum-runs", tags=["quorum resilience"], dependencies=[Depends(require_viewer)]
)
_OPERATION = OperationKind.QUORUM_RESILIENCE


@contextmanager
def _open_result(run: AnalysisRun) -> Iterator[tuple[QuorumResult, BinaryIO]]:
    try:
        with get_job_scheduler().result_repository.open_reader(run.run_id) as result_file:
            metadata = StoredQuorumMetadata.model_validate_json(result_file.readline())
            if (
                metadata.source is not run.source
                or metadata.analysis_id != run.analysis_id
                or metadata.snapshot_revision != run.snapshot_revision
                or metadata.result.failed_nodes != metadata.parameters.failed_nodes
                or metadata.result.failed_domains != metadata.parameters.failed_domains
                or metadata.result.failure_domains != metadata.parameters.failure_domains
                or metadata.result.node_tags != metadata.parameters.node_tags
            ):
                raise ValueError("committed quorum evidence does not match its run")
            yield metadata.result, result_file
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The completed quorum result is unavailable.",
        ) from exc


def _response_for_run(run: AnalysisRun) -> QuorumRunResponse:
    payload = get_job_scheduler().get_owned_start_payload(run.run_id, run.owner_context)
    if payload is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Run not found.")
    parameters = QuorumParameters.model_validate(json.loads(payload)["parameters"])
    result = None
    broker_nodes = None
    if run.status is RunStatus.SUCCEEDED:
        with _open_result(run) as (summary, _):
            result = summary
    elif run.status in {RunStatus.FAILED, RunStatus.CANCELLED}:
        snapshot = require_snapshot(
            run.source, run.analysis_id, run.snapshot_revision, run.owner_context
        )
        display = capture_display_policy(fingerprints=snapshot.capture_hash_fingerprints)
        broker_nodes = tuple(sorted(captured_broker_nodes(snapshot.topology, display)))
    return QuorumRunResponse.model_validate(
        {
            **RunResponse.model_validate(run).model_dump(),
            "operation": run.operation,
            "parameters": parameters,
            "brokerNodes": broker_nodes,
            "result": result,
        }
    )


@router.post("", status_code=status.HTTP_202_ACCEPTED)
@blocking_route
def start_quorum_run(
    request: QuorumStartRequest,
    response: Response,
    _query: NoQuery,
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> QuorumRunResponse:
    """Admit a baseline or explicit loss scenario on the full authorized snapshot."""
    analysis_id, key = validated_start_ids(request.analysis_id, idempotency_key)
    snapshot = require_snapshot(
        request.source, analysis_id, request.snapshot_revision, owner_context
    )
    failed_nodes = tuple(sorted(set(request.failed_nodes)))
    failed_domains = tuple(sorted(set(request.failed_domains)))
    assignments = sorted(request.failure_domains, key=lambda assignment: assignment.broker)
    mapped = {assignment.broker: assignment.domain for assignment in assignments}
    if len(mapped) != len(assignments):
        raise HTTPException(422, "quorum_domain_assignment_duplicate")
    display = capture_display_policy(fingerprints=snapshot.capture_hash_fingerprints)
    selected_brokers = set(failed_nodes) | mapped.keys() | {tag.broker for tag in request.node_tags}
    if selected_brokers and not captured_broker_nodes(snapshot.topology, display).issuperset(
        selected_brokers
    ):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail="quorum_broker_invalid")
    if any(not name.strip() or display(name) is None for name in mapped.values()) or not set(
        failed_domains
    ).issubset(mapped.values()):
        raise HTTPException(422, "quorum_domain_invalid")
    tags = {(tag.broker, tag.key, tag.value) for tag in request.node_tags}
    if any(
        text is not None and (not text.strip() or display(text) is None)
        for _, key_text, value in tags
        for text in (key_text, value)
    ):
        raise HTTPException(422, "quorum_node_tag_invalid")
    node_tags = tuple(
        {"broker": broker, "key": tag_key, "value": value}
        for broker, tag_key, value in sorted(tags, key=lambda tag: (tag[0], tag[1], tag[2] or ""))
    )
    admission = admit_run(
        JobStart(
            owner_context=owner_context,
            operation=_OPERATION,
            source=request.source,
            analysis_id=analysis_id,
            snapshot_revision=request.snapshot_revision,
            topology=snapshot.topology,
            parameters={
                "failedNodes": failed_nodes,
                "failedDomains": failed_domains,
                "failureDomains": tuple(
                    {"broker": entry.broker, "domain": entry.domain} for entry in assignments
                ),
                "nodeTags": node_tags,
            },
            worker=execute_quorum_resilience,
            capture_hash_fingerprints=snapshot.capture_hash_fingerprints,
        ),
        key,
    )
    if admission.replayed and admission.run.status.is_terminal:
        response.status_code = status.HTTP_200_OK
    response.headers["Cache-Control"] = "no-store"
    return _response_for_run(admission.run)


@router.get("/by-key")
@blocking_route
def recover_quorum_run(
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
    response: Response,
) -> QuorumRunResponse:
    """Resume an admitted run whose start response did not reach the browser."""
    try:
        key = parse_uuid4(idempotency_key, field_name="Idempotency-Key")
    except ValueError as exc:
        raise HTTPException(422, detail=str(exc)) from exc
    try:
        run_id = get_job_scheduler().find_replay_run_id(owner_context, _OPERATION, key)
        if run_id is None:
            raise HTTPException(404, detail="Run not found.")
        run = _response_for_run(
            owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION)
        )
    except HTTPException as exc:
        exc.headers = {**(exc.headers or {}), "Cache-Control": "no-store"}
        raise
    response.headers["Cache-Control"] = "no-store"
    return run


@router.get("/{run_id}")
@blocking_route
def get_quorum_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    response: Response,
) -> QuorumRunResponse:
    """Read the current run and renew its heartbeat or result retention."""
    response.headers["Cache-Control"] = "no-store"
    return _response_for_run(owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION))


@router.delete("/{run_id}")
@blocking_route
def cancel_quorum_run(
    run_id: str,
    query: Annotated[SnapshotRevisionQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    response: Response,
) -> QuorumRunResponse:
    """Cancel an owned run and await process release."""
    current = owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION)
    run = get_job_scheduler().cancel_owned(current.run_id, owner_context)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Run not found.")
    response.headers["Cache-Control"] = "no-store"
    return _response_for_run(run)


@router.get("/{run_id}/queues")
@blocking_route
def get_quorum_page(
    run_id: str,
    query: Annotated[QuorumPageQuery, Query()],
    owner_context: Annotated[OwnerContext, Depends(require_owner_context)],
    response: Response,
) -> QuorumPage:
    """Page the exact completed result without repeating the SDK analysis."""
    run = owned_run(run_id, query.snapshot_revision, owner_context, _OPERATION)
    if run.status is not RunStatus.SUCCEEDED:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="quorum_run_not_succeeded")
    with _open_result(run) as (summary, result_file):
        items = read_indexed_rows(
            result_file, QuorumQueueRow, summary.queue_count, query.offset, query.limit
        )
    response.headers["Cache-Control"] = "no-store"
    return QuorumPage(
        run_id=run.run_id,
        snapshot_revision=run.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=summary.queue_count,
        items=items,
    )
