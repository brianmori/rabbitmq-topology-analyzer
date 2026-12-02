"""Retain dead-letter coverage with a seekable index in SDK queue order."""

from typing import TYPE_CHECKING

from jobs.indexed_rows import encode_indexed_rows, read_indexed_rows
from routing.schemas import (
    DeadLetterCoveragePage,
    DeadLetterCoverageResult,
    DeadLetterCoverageRow,
    StoredDeadLetterCoverageMetadata,
)

if TYPE_CHECKING:
    from collections.abc import Iterable
    from typing import BinaryIO

    from jobs.models import AnalysisRun, ResultEnvelopeContext
    from jobs.results import ResultRepository
    from routing.schemas import DeadLetterCoveragePageQuery


def encode_dead_letter_coverage(
    context: ResultEnvelopeContext,
    result: DeadLetterCoverageResult,
    rows: Iterable[DeadLetterCoverageRow],
) -> bytes:
    """Store the metadata and JSON rows, then append one fixed-width offset per row."""
    return encode_indexed_rows(context, result, rows)


def _read_summary(run: AnalysisRun, result_file: BinaryIO) -> DeadLetterCoverageResult:
    metadata = StoredDeadLetterCoverageMetadata.model_validate_json(result_file.readline(65_536))
    if (
        metadata.operation is not run.operation
        or metadata.source is not run.source
        or metadata.analysis_id != run.analysis_id
        or metadata.snapshot_revision != run.snapshot_revision
    ):
        raise ValueError("committed dead-letter coverage metadata does not match its run")
    return metadata.result


def read_dead_letter_coverage_summary(
    run: AnalysisRun, repository: ResultRepository
) -> DeadLetterCoverageResult:
    """Read only the run summary."""
    with repository.open_reader(run.run_id) as result_file:
        return _read_summary(run, result_file)


def read_dead_letter_coverage_page(
    run: AnalysisRun, repository: ResultRepository, query: DeadLetterCoveragePageQuery
) -> DeadLetterCoveragePage:
    """Seek directly to the first requested queue and decode only its page."""
    with repository.open_reader(run.run_id) as result_file:
        summary = _read_summary(run, result_file)
        items = read_indexed_rows(
            result_file, DeadLetterCoverageRow, summary.queue_count, query.offset, query.limit
        )
    return DeadLetterCoveragePage(
        run_id=run.run_id,
        snapshot_revision=run.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=summary.queue_count,
        items=items,
    )
