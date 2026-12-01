"""Shared HTTP lifecycle for snapshot-scoped analysis runs."""

from typing import TYPE_CHECKING

from fastapi import HTTPException, status

from analyses.validation import validate_analysis_id
from core.state import AnalysisActiveError, pin_analysis_run, resolve_analysis
from jobs.models import (
    IdempotencyConflictError,
    JobQueueFullError,
    OwnerActiveRunError,
    SchedulerShuttingDownError,
    canonical_start_payload,
    parse_uuid4,
)
from jobs.runtime import get_job_scheduler

if TYPE_CHECKING:
    from core.session import OwnerContext
    from core.state import AnalysisSnapshot, AnalysisSource
    from jobs.models import AdmissionResult, AnalysisRun, JobStart, OperationKind


def validated_run_id(run_id: str) -> str:
    """Canonicalize the run ID or return a safe validation error."""
    try:
        return parse_uuid4(run_id, field_name="runId")
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc


def validated_start_ids(analysis_id: str, idempotency_key: str) -> tuple[str, str]:
    """Validate analysis and idempotency identifiers before admission."""
    try:
        return validate_analysis_id(analysis_id), parse_uuid4(
            idempotency_key,
            field_name="Idempotency-Key",
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc


def require_snapshot(
    source: AnalysisSource,
    analysis_id: str,
    snapshot_revision: str,
    owner_context: OwnerContext,
) -> AnalysisSnapshot:
    """Resolve one authorized snapshot and require its exact revision."""
    snapshot = resolve_analysis(source, analysis_id, owner_context)
    if snapshot is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Analysis not found.")
    if snapshot.snapshot_revision != snapshot_revision:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="snapshot_revision_mismatch")
    return snapshot


def owned_run(
    run_id: str,
    snapshot_revision: str,
    owner_context: OwnerContext,
    operation: OperationKind,
    *other_operations: OperationKind,
) -> AnalysisRun:
    """Refresh an owned run lease and verify its operation and snapshot."""
    run = get_job_scheduler().get_owned(validated_run_id(run_id), owner_context)
    if run is None or run.operation not in (operation, *other_operations):
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Run not found.")
    if run.snapshot_revision != snapshot_revision:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="snapshot_revision_mismatch")
    require_snapshot(run.source, run.analysis_id, snapshot_revision, owner_context)
    return run


def admit_run(start: JobStart, idempotency_key: str) -> AdmissionResult:
    """Admit or replay one run using the shared scheduler and snapshot pin."""
    try:
        return get_job_scheduler().admit(
            start=start,
            canonical_payload=canonical_start_payload(
                source=start.source,
                analysis_id=start.analysis_id,
                snapshot_revision=start.snapshot_revision,
                parameters=start.parameters,
            ),
            idempotency_key=idempotency_key,
            on_admit=lambda: pin_analysis_run(
                start.owner_context,
                start.source,
                start.analysis_id,
                start.snapshot_revision,
            ),
        )
    except IdempotencyConflictError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="idempotency_key_reused") from exc
    except OwnerActiveRunError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="owner_has_active_run") from exc
    except AnalysisActiveError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="analysis_has_active_work") from exc
    except (JobQueueFullError, SchedulerShuttingDownError) as exc:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="analysis_capacity_unavailable",
            headers={"Retry-After": "1"},
        ) from exc
    except KeyError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Analysis not found.") from exc
    except ValueError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="snapshot_revision_mismatch") from exc
