"""Immediate-capacity spawned processing for one staged capture."""

from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol

from analyses.snapshots import compute_snapshot_revision_from_files
from analyses.validation import InvalidQuorumPlacementDefault
from definitions.sdk_bridge import DefinitionsLoadError, LoadedDefinitions, load_definitions
from jobs.immediate import (
    ImmediateCapacityUnavailableError,
    ImmediateProcessError,
    ImmediateRequestDisconnectedError,
    run_immediate_process,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from multiprocessing.connection import Connection
    from multiprocessing.context import SpawnContext
    from pathlib import Path

    from analyses.validation import QuorumPlacementDefaultInput
    from definitions.staging import StagedCapture
    from jobs.scheduler import JobScheduler

_SUCCESS_MESSAGE_LENGTH = 3


class CaptureCapacityUnavailableError(Exception):
    """Raised when no shared compute slot is immediately available."""


class CaptureValidationError(Exception):
    """Raised when the SDK rejects staged capture content."""


class CaptureProcessingError(Exception):
    """Raised when the parser child fails without a safe validation outcome."""


class CaptureRequestDisconnectedError(Exception):
    """Raised after a disconnected request's parser child has been reaped."""


@dataclass(frozen=True, slots=True)
class _CaptureProcessRequest:
    definitions_path: Path
    queues_path: Path | None
    exchanges_path: Path | None
    in_cluster_amqp_hosts: tuple[str, ...]
    cluster_label: str
    quorum_placement_default: QuorumPlacementDefaultInput | None


@dataclass(frozen=True, slots=True)
class ProcessedCapture:
    """Safe child output used to construct one application snapshot."""

    loaded_definitions: LoadedDefinitions
    snapshot_revision: str


class CaptureChildTarget(Protocol):
    """Picklable spawned-child entrypoint used by processing tests."""

    def __call__(self, request: _CaptureProcessRequest, connection: Connection) -> None:
        """Process one request and send one terminal parent message."""


def process_capture_child(
    request: _CaptureProcessRequest,
    connection: Connection,
) -> None:
    """Load staged paths through the public SDK facade in a spawned child."""
    try:
        loaded = load_definitions(
            request.definitions_path,
            queues_path=request.queues_path,
            exchanges_path=request.exchanges_path,
            in_cluster_amqp_hosts=request.in_cluster_amqp_hosts,
            cluster_label=request.cluster_label,
            quorum_placement_default=request.quorum_placement_default,
        )
        revision = compute_snapshot_revision_from_files(
            definitions_path=request.definitions_path,
            queues_path=request.queues_path,
            exchanges_path=request.exchanges_path,
            in_cluster_amqp_hosts=request.in_cluster_amqp_hosts,
            quorum_placement_default=request.quorum_placement_default,
        )
        connection.send(("success", loaded, revision))
    except InvalidQuorumPlacementDefault:
        connection.send(("invalid_placement_default",))
    except DefinitionsLoadError:
        connection.send(("validation",))
    except BaseException:
        connection.send(("failure",))
    finally:
        connection.close()


def _processed_message(message: object) -> ProcessedCapture:
    """Validate one terminal child message without exposing child failures."""
    if (
        isinstance(message, tuple)
        and len(message) == _SUCCESS_MESSAGE_LENGTH
        and message[0] == "success"
        and isinstance(message[1], LoadedDefinitions)
        and isinstance(message[2], str)
    ):
        return ProcessedCapture(
            loaded_definitions=message[1],
            snapshot_revision=message[2],
        )
    if message == ("validation",):
        raise CaptureValidationError
    if message == ("invalid_placement_default",):
        raise InvalidQuorumPlacementDefault
    raise CaptureProcessingError


async def process_staged_capture(
    staged: StagedCapture,
    *,
    in_cluster_amqp_hosts: tuple[str, ...],
    cluster_label: str,
    scheduler: JobScheduler,
    is_disconnected: Callable[[], Awaitable[bool]],
    process_context: SpawnContext | None = None,
    child_target: CaptureChildTarget = process_capture_child,
) -> ProcessedCapture:
    """Run one unqueued parser child and always release its shared slot."""
    request = _CaptureProcessRequest(
        definitions_path=staged.definitions_path,
        queues_path=staged.queues_path,
        exchanges_path=staged.exchanges_path,
        in_cluster_amqp_hosts=in_cluster_amqp_hosts,
        cluster_label=cluster_label,
        quorum_placement_default=staged.quorum_placement_default,
    )
    try:
        message = await run_immediate_process(
            request,
            scheduler=scheduler,
            is_disconnected=is_disconnected,
            child_target=child_target,
            process_name="analysis-capture-upload",
            process_context=process_context,
        )
    except ImmediateCapacityUnavailableError:
        raise CaptureCapacityUnavailableError from None
    except ImmediateRequestDisconnectedError:
        raise CaptureRequestDisconnectedError from None
    except ImmediateProcessError:
        raise CaptureProcessingError from None
    return _processed_message(message)
