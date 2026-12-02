"""Seekable SDK-ordered rows for retained reports with offset pagination."""

import io
import struct
from typing import TYPE_CHECKING

from jobs.models import encode_result_envelope

if TYPE_CHECKING:
    from collections.abc import Iterable
    from typing import BinaryIO

    from core.schemas import CamelModel
    from jobs.models import ResultEnvelopeContext

_ROW_OFFSET = struct.Struct(">Q")


def encode_indexed_rows(
    context: ResultEnvelopeContext, summary: CamelModel, rows: Iterable[CamelModel]
) -> bytes:
    """Write the summary and JSON lines, followed by fixed-width row offsets."""
    return encode_row_report(
        encode_result_envelope(context, summary.model_dump(mode="json", by_alias=True)), rows
    )


def encode_row_report(header: bytes, rows: Iterable[CamelModel]) -> bytes:
    """Index JSON lines after a caller-supplied single-line report header."""
    output = io.BytesIO()
    output.write(header)
    output.write(b"\n")
    offsets = bytearray()
    for row in rows:
        offsets.extend(_ROW_OFFSET.pack(output.tell()))
        output.write(row.model_dump_json(by_alias=True).encode())
        output.write(b"\n")
    output.write(offsets)
    return output.getvalue()


def read_indexed_rows[Row: CamelModel](
    result_file: BinaryIO, row_type: type[Row], total: int, offset: int, limit: int
) -> tuple[Row, ...]:
    """Decode the requested rows from a file positioned just after its summary."""
    rows_start = result_file.tell()
    index_start = result_file.seek(0, io.SEEK_END) - total * _ROW_OFFSET.size
    if index_start < rows_start:
        raise ValueError("committed result index exceeds the result file")
    if offset >= total:
        return ()
    result_file.seek(index_start + offset * _ROW_OFFSET.size)
    entry = result_file.read(_ROW_OFFSET.size)
    if len(entry) != _ROW_OFFSET.size:
        raise ValueError("committed result index is truncated")
    (row_start,) = _ROW_OFFSET.unpack(entry)
    if not rows_start <= row_start < index_start:
        raise ValueError("committed result row offset is invalid")
    result_file.seek(row_start)
    items: list[Row] = []
    for _ in range(min(limit, total - offset)):
        record = result_file.readline(index_start - result_file.tell())
        if not record.endswith(b"\n"):
            raise ValueError("committed result row is truncated")
        items.append(row_type.model_validate_json(record))
    return tuple(items)
