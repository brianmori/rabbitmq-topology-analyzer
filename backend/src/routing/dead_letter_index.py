"""Retain dead-letter coverage with a seekable index in SDK queue order."""

import io
import struct
from typing import TYPE_CHECKING

from jobs.models import encode_result_envelope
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

_ROW_OFFSET = struct.Struct(">Q")


def encode_dead_letter_coverage(
    context: ResultEnvelopeContext,
    result: DeadLetterCoverageResult,
    rows: Iterable[DeadLetterCoverageRow],
) -> bytes:
    """Store the metadata and JSON rows, then append one fixed-width offset per row."""
    output = io.BytesIO()
    output.write(encode_result_envelope(context, result.model_dump(mode="json", by_alias=True)))
    output.write(b"\n")
    offsets = bytearray()
    for row in rows:
        offsets.extend(_ROW_OFFSET.pack(output.tell()))
        output.write(row.model_dump_json(by_alias=True).encode())
        output.write(b"\n")
    output.write(offsets)
    return output.getvalue()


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
    items: list[DeadLetterCoverageRow] = []
    with repository.open_reader(run.run_id) as result_file:
        summary = _read_summary(run, result_file)
        rows_start = result_file.tell()
        index_start = result_file.seek(0, io.SEEK_END) - summary.queue_count * _ROW_OFFSET.size
        if index_start < rows_start:
            raise ValueError("committed dead-letter coverage index exceeds the result file")
        if query.offset < summary.queue_count:
            result_file.seek(index_start + query.offset * _ROW_OFFSET.size)
            entry = result_file.read(_ROW_OFFSET.size)
            if len(entry) != _ROW_OFFSET.size:
                raise ValueError("committed dead-letter coverage index is truncated")
            (row_start,) = _ROW_OFFSET.unpack(entry)
            if not rows_start <= row_start < index_start:
                raise ValueError("committed dead-letter coverage row offset is invalid")
            result_file.seek(row_start)
            for _ in range(min(query.limit, summary.queue_count - query.offset)):
                record = result_file.readline(index_start - result_file.tell())
                if not record.endswith(b"\n"):
                    raise ValueError("committed dead-letter coverage row is truncated")
                items.append(DeadLetterCoverageRow.model_validate_json(record))
    return DeadLetterCoveragePage(
        run_id=run.run_id,
        snapshot_revision=run.snapshot_revision,
        offset=query.offset,
        limit=query.limit,
        total=summary.queue_count,
        items=tuple(items),
    )
