"""Analyst multipart submission and owner-scoped capture comparison pages."""

from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Annotated, Literal
from uuid import uuid4

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
)
from fastapi import Path as PathParameter
from pydantic import TypeAdapter, ValidationError

from analyses.validation import normalize_in_cluster_amqp_hosts
from comparisons.quorum_schemas import QuorumComparisonInput
from comparisons.schemas import (
    ComparisonCategory,
    ComparisonPage,
    ComparisonPageQuery,
    ComparisonResponse,
    ExpectationInput,
    PolicyCheckInput,
    PrincipalComparisonPage,
    PrincipalDetailKind,
    PrincipalDetailQuery,
    ReportRow,
    StoredComparisonSummary,
    StoredPrincipalDetailRow,
    StoredPrincipalRow,
)
from comparisons.sdk_bridge import ComparisonRequest, compare_capture_child
from core.concurrency import blocking_route, run_blocking
from core.query import NoQuery  # noqa: TC001 - FastAPI resolves at runtime.
from core.security import require_analyst
from core.session import OwnerContext, require_owner_context
from definitions.config import get_capture_upload_settings
from definitions.multipart import CaptureUploadRoute
from definitions.staging import CaptureUploadTooLargeError, StagedCapture, stage_capture_files
from jobs.immediate import (
    ImmediateCapacityUnavailableError,
    ImmediateProcessError,
    ImmediateRequestDisconnectedError,
    run_immediate_process,
)
from jobs.indexed_rows import read_indexed_rows
from jobs.models import SchedulerShuttingDownError
from jobs.runtime import get_job_scheduler
from topology.permission_operation_schemas import PermissionExample, PublishExample

if TYPE_CHECKING:
    from jobs.scheduler import JobScheduler

router = APIRouter(tags=["capture comparisons"], dependencies=[Depends(require_analyst)])
upload_router = APIRouter(route_class=CaptureUploadRoute)

_VALIDATION_STATUS = {
    "comparison_before_invalid": 400,
    "comparison_after_invalid": 400,
    "comparison_confirmation_required": 422,
    "comparison_cluster_conflict": 422,
    "routing_queues_required": 422,
}
_PERMISSION_EXAMPLE = TypeAdapter(PermissionExample)


@dataclass(frozen=True, slots=True)
class _CaptureParts:
    definitions: UploadFile
    queues: UploadFile | None
    exchanges: UploadFile | None
    hosts: tuple[str, ...]

    async def stage(self, root: Path, budget: int) -> StagedCapture:
        """Use the regular capture staging contract inside a confined side directory."""
        root.mkdir()
        return await stage_capture_files(
            root,
            definitions_file=self.definitions,
            queues_file=self.queues,
            exchanges_file=self.exchanges,
            max_upload_bytes=budget,
        )


def _capture_parts(
    side: Literal["before", "after"],
    definitions: UploadFile,
    queues: UploadFile | None,
    exchanges: UploadFile | None,
    hosts: list[str] | None,
) -> _CaptureParts:
    if (queues is None) != (exchanges is None):
        raise HTTPException(422, f"comparison_{side}_observations_incomplete")
    try:
        normalized = normalize_in_cluster_amqp_hosts(hosts or ())
    except ValueError:
        raise HTTPException(422, "comparison_hosts_invalid") from None
    return _CaptureParts(definitions, queues, exchanges, normalized)


async def _before_parts(
    before_definitions_file: Annotated[UploadFile, File()],
    before_queues_file: Annotated[UploadFile | None, File()] = None,
    before_exchanges_file: Annotated[UploadFile | None, File()] = None,
    before_in_cluster_amqp_host: Annotated[list[str] | None, Form()] = None,
) -> _CaptureParts:
    return _capture_parts(
        "before",
        before_definitions_file,
        before_queues_file,
        before_exchanges_file,
        before_in_cluster_amqp_host,
    )


async def _after_parts(
    after_definitions_file: Annotated[UploadFile, File()],
    after_queues_file: Annotated[UploadFile | None, File()] = None,
    after_exchanges_file: Annotated[UploadFile | None, File()] = None,
    after_in_cluster_amqp_host: Annotated[list[str] | None, Form()] = None,
) -> _CaptureParts:
    return _capture_parts(
        "after",
        after_definitions_file,
        after_queues_file,
        after_exchanges_file,
        after_in_cluster_amqp_host,
    )


def _finish_report(
    scheduler: JobScheduler, job: ComparisonRequest, owner: OwnerContext
) -> ComparisonResponse:
    with job.output.committed_path.open("rb") as report:
        summary = StoredComparisonSummary.model_validate_json(report.readline())
    expiry = scheduler.commit_report(job.output.run_id, owner)
    return ComparisonResponse.model_validate(
        {
            **summary.model_dump(exclude={"principal_detail_count"}),
            "comparison_id": job.output.run_id,
            "expires_at": expiry,
        }
    )


async def _process(
    scheduler: JobScheduler, job: ComparisonRequest, request: Request, owner: OwnerContext
) -> ComparisonResponse:
    repository = scheduler.result_repository
    report_id = job.output.run_id

    def reserve(size: int) -> bool:
        return repository.reserve(report_id, size)

    try:
        message = await run_immediate_process(
            job,
            scheduler=scheduler,
            is_disconnected=request.is_disconnected,
            child_target=compare_capture_child,
            process_name="analysis-capture-comparison",
            reserve_result=reserve,
        )
        match message:
            case ("published", int()):
                if await request.is_disconnected():
                    raise ImmediateRequestDisconnectedError
                return await run_blocking(_finish_report, scheduler, job, owner)
            case ("validation", str(code)) if code in _VALIDATION_STATUS:
                raise HTTPException(_VALIDATION_STATUS[code], code)
            case ("failure", "result_storage_full", _):
                raise HTTPException(503, "result_storage_full", headers={"Retry-After": "1"})
            case _:
                raise ImmediateProcessError
    except ImmediateCapacityUnavailableError, SchedulerShuttingDownError:
        raise HTTPException(
            503, "analysis_capacity_unavailable", headers={"Retry-After": "1"}
        ) from None
    except ImmediateRequestDisconnectedError:
        raise HTTPException(499, "comparison_request_cancelled") from None
    except ImmediateProcessError, OSError, ValidationError:
        raise HTTPException(500, "comparison_processing_failed") from None


@dataclass(frozen=True, slots=True)
class _ComparisonChecks:
    expectation: ExpectationInput | None
    policy: PolicyCheckInput | None
    quorum: QuorumComparisonInput | None
    permission: PermissionExample | None
    publication: PublishExample | None


async def _comparison_checks(
    routing_expectation: Annotated[str | None, Form()] = None,
    policy_check: Annotated[str | None, Form()] = None,
    quorum_resilience: Annotated[str | None, Form()] = None,
    permission_operation: Annotated[str | None, Form()] = None,
    publication_reachability: Annotated[str | None, Form()] = None,
) -> _ComparisonChecks:
    try:
        expectation = (
            ExpectationInput.model_validate_json(routing_expectation)
            if routing_expectation is not None
            else None
        )
    except ValidationError:
        raise HTTPException(422, "comparison_expectation_invalid") from None
    try:
        policy = (
            PolicyCheckInput.model_validate_json(policy_check) if policy_check is not None else None
        )
    except ValidationError:
        raise HTTPException(422, "comparison_policy_check_invalid") from None
    try:
        quorum = (
            QuorumComparisonInput.model_validate_json(quorum_resilience)
            if quorum_resilience is not None
            else None
        )
    except ValidationError:
        raise HTTPException(422, "comparison_quorum_invalid") from None
    try:
        permission = (
            _PERMISSION_EXAMPLE.validate_json(permission_operation)
            if permission_operation is not None
            else None
        )
    except ValidationError:
        raise HTTPException(422, "comparison_permission_operation_invalid") from None
    try:
        publication = (
            PublishExample.model_validate_json(publication_reachability)
            if publication_reachability is not None
            else None
        )
    except ValidationError:
        raise HTTPException(422, "comparison_publication_invalid") from None
    return _ComparisonChecks(expectation, policy, quorum, permission, publication)


@upload_router.post("/capture-comparisons", status_code=201, response_model=ComparisonResponse)
async def submit_comparison(
    request: Request,
    response: Response,
    owner: Annotated[OwnerContext, Depends(require_owner_context)],
    before: Annotated[_CaptureParts, Depends(_before_parts)],
    after: Annotated[_CaptureParts, Depends(_after_parts)],
    checks: Annotated[_ComparisonChecks, Depends(_comparison_checks)],
    _query: NoQuery,
    confirm_same_cluster: Annotated[Literal["true", "false"], Form()] = "false",
) -> ComparisonResponse:
    """Compare one Before and After upload while both evidence sets are staged."""
    scheduler = get_job_scheduler()
    repository = scheduler.result_repository
    report_id = str(uuid4())
    completed = False
    try:
        with TemporaryDirectory(prefix="rabbitmq-topology-comparison-") as directory:
            root = Path(directory)
            limit = get_capture_upload_settings().max_upload_bytes
            staged_before = await before.stage(root / "before", limit)
            staged_after = await after.stage(root / "after", limit - staged_before.total_bytes)
            report = await _process(
                scheduler,
                ComparisonRequest(
                    before=staged_before,
                    after=staged_after,
                    before_hosts=before.hosts,
                    after_hosts=after.hosts,
                    confirm_same_cluster=confirm_same_cluster == "true",
                    expectation=checks.expectation,
                    policy_check=checks.policy,
                    quorum_resilience=checks.quorum,
                    permission_example=checks.permission,
                    publication_example=checks.publication,
                    output=repository.prepare(report_id),
                ),
                request,
                owner,
            )
        completed = True
    except CaptureUploadTooLargeError:
        raise HTTPException(413, "capture_upload_too_large") from None
    finally:
        if not completed:
            await run_blocking(repository.abort, report_id)

    response.headers["Cache-Control"] = "no-store"
    return report


router.include_router(upload_router)


def _category_range(
    summary: StoredComparisonSummary, category: ComparisonCategory
) -> tuple[int, int, int]:
    total = sum(item.count for item in summary.categories)
    start = 0
    for item in summary.categories:
        if item.category == category:
            return start, item.count, total
        start += item.count
    return start, 0, total


@router.get("/capture-comparisons/{comparison_id}/changes", response_model=ComparisonPage)
@blocking_route
def comparison_page(
    comparison_id: str,
    query: Annotated[ComparisonPageQuery, Query()],
    owner: Annotated[OwnerContext, Depends(require_owner_context)],
    response: Response,
) -> ComparisonPage:
    """Page one category without materializing the full report in the web process."""
    repository = get_job_scheduler().result_repository
    try:
        with repository.open_report(comparison_id, owner) as (report, expiry):
            summary = StoredComparisonSummary.model_validate_json(report.readline())
            start, count, public_count = _category_range(summary, query.category)
            size = max(0, min(query.limit, count - query.offset))
            rows = (
                read_indexed_rows(
                    report,
                    ReportRow,
                    public_count + summary.principal_detail_count,
                    start + query.offset,
                    size,
                )
                if size
                else ()
            )
    except FileNotFoundError:
        raise HTTPException(404, headers={"Cache-Control": "no-store"}) from None

    response.headers["Cache-Control"] = "no-store"
    return ComparisonPage(
        comparison_id=comparison_id,
        category=query.category,
        expires_at=expiry,
        offset=query.offset,
        limit=query.limit,
        total=count,
        items=tuple(row.row for row in rows),
    )


@router.get(
    "/capture-comparisons/{comparison_id}/principals/{principal_index}",
    response_model=PrincipalComparisonPage,
)
@blocking_route
def principal_comparison_page(
    comparison_id: str,
    principal_index: Annotated[int, PathParameter(ge=0)],
    query: Annotated[PrincipalDetailQuery, Query()],
    owner: Annotated[OwnerContext, Depends(require_owner_context)],
    response: Response,
) -> PrincipalComparisonPage:
    """Seek directly to an owned principal's grant or tag evidence."""
    repository = get_job_scheduler().result_repository
    try:
        with repository.open_report(comparison_id, owner) as (report, expiry):
            summary = StoredComparisonSummary.model_validate_json(report.readline())
            start, principal_count, public_count = _category_range(
                summary, ComparisonCategory.PRINCIPALS
            )
            if principal_index >= principal_count:
                raise FileNotFoundError
            index_start = report.tell()
            total = public_count + summary.principal_detail_count
            (principal,) = read_indexed_rows(
                report, StoredPrincipalRow, total, start + principal_index, 1
            )
            first = public_count + principal.detail_offset
            ordinary, topic = principal.row.ordinary_row_count, principal.row.topic_row_count
            segment_start, count = {
                PrincipalDetailKind.ORDINARY: (first, ordinary),
                PrincipalDetailKind.TOPIC: (first + ordinary, topic),
                PrincipalDetailKind.MANAGEMENT_TAGS: (
                    first + ordinary + topic,
                    principal.row.tag_row_count,
                ),
            }[query.kind]
            size = max(0, min(query.limit, count - query.offset))
            report.seek(index_start)
            rows = (
                read_indexed_rows(
                    report, StoredPrincipalDetailRow, total, segment_start + query.offset, size
                )
                if size
                else ()
            )
    except FileNotFoundError:
        raise HTTPException(404, headers={"Cache-Control": "no-store"}) from None

    response.headers["Cache-Control"] = "no-store"
    return PrincipalComparisonPage(
        comparison_id=comparison_id,
        principal_index=principal_index,
        kind=query.kind,
        expires_at=expiry,
        offset=query.offset,
        limit=query.limit,
        total=count,
        items=tuple(row.row for row in rows),
    )
