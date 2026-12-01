"""Retain and page exchange coverage in SDK order with bounded read memory."""

import io
from typing import TYPE_CHECKING

from jobs.models import encode_result_envelope
from routing.schemas import (
    RoutingCoverageEvidence,
    RoutingCoveragePage,
    RoutingCoverageResult,
    RoutingCoverageRow,
    StoredRoutingCoverageMetadata,
    StoredRoutingCoverageRowIndex,
)

if TYPE_CHECKING:
    from collections.abc import Iterable
    from typing import BinaryIO

    from jobs.models import AnalysisRun, ResultEnvelopeContext
    from jobs.results import ResultRepository
    from routing.schemas import RoutingCoveragePageQuery


def encode_routing_coverage(
    context: ResultEnvelopeContext,
    result: RoutingCoverageResult,
    rows: Iterable[RoutingCoverageRow],
) -> bytes:
    """Write metadata followed by filterable row headers and their evidence bytes."""
    output = io.BytesIO()
    output.write(encode_result_envelope(context, result.model_dump(mode="json", by_alias=True)))
    output.write(b"\n")
    for row in rows:
        evidence = RoutingCoverageEvidence(destinations=row.destinations, issues=row.issues)
        payload = evidence.model_dump_json(by_alias=True).encode()
        index = StoredRoutingCoverageRowIndex(
            exchange=row.exchange, status=row.status, evidence_size=len(payload)
        )
        output.write(index.model_dump_json(by_alias=True).encode())
        output.write(b"\n")
        output.write(payload)
    return output.getvalue()


def _read_summary(run: AnalysisRun, result_file: BinaryIO) -> RoutingCoverageResult:
    metadata = StoredRoutingCoverageMetadata.model_validate_json(result_file.readline())
    if (
        metadata.operation is not run.operation
        or metadata.source is not run.source
        or metadata.analysis_id != run.analysis_id
        or metadata.snapshot_revision != run.snapshot_revision
        or metadata.parameters.routing_key != metadata.result.routing_key
    ):
        raise ValueError("committed coverage metadata does not match its run")
    return metadata.result


def read_routing_coverage_summary(
    run: AnalysisRun, repository: ResultRepository
) -> RoutingCoverageResult:
    """Read just the summary on status requests."""
    with repository.open_reader(run.run_id) as result_file:
        return _read_summary(run, result_file)


def read_routing_coverage_page(
    run: AnalysisRun, repository: ResultRepository, query: RoutingCoveragePageQuery
) -> RoutingCoveragePage:
    """Count matches in SDK order and decode evidence only for the requested page."""
    items: list[RoutingCoverageRow] = []
    total = 0
    search = query.search.casefold()
    with repository.open_reader(run.run_id) as result_file:
        file_size = result_file.seek(0, io.SEEK_END)
        result_file.seek(0)
        summary = _read_summary(run, result_file)
        for _ in range(summary.exchange_count):
            index = StoredRoutingCoverageRowIndex.model_validate_json(result_file.readline())
            evidence_end = result_file.tell() + index.evidence_size
            if evidence_end > file_size:
                raise ValueError("committed coverage evidence is truncated")
            matches = (
                (query.vhost is None or index.exchange.vhost == query.vhost)
                and (query.status is None or index.status is query.status)
                and search in index.exchange.name.casefold()
            )
            if matches and total >= query.offset and len(items) < query.limit:
                evidence = RoutingCoverageEvidence.model_validate_json(
                    result_file.read(index.evidence_size)
                )
                items.append(
                    RoutingCoverageRow(
                        exchange=index.exchange,
                        status=index.status,
                        destinations=evidence.destinations,
                        issues=evidence.issues,
                    )
                )
            else:
                result_file.seek(evidence_end)
            total += matches
        if result_file.tell() != file_size:
            raise ValueError("committed coverage has unexpected trailing data")
    return RoutingCoveragePage(
        run_id=run.run_id,
        snapshot_revision=run.snapshot_revision,
        routing_key=summary.routing_key,
        offset=query.offset,
        limit=query.limit,
        total=total,
        items=tuple(items),
    )
