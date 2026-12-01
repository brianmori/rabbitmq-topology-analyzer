"""Process snapshot-scoped SDK lookups in a shared compute worker."""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from jobs.immediate import ImmediateProcessError, run_immediate_process
from topology.schemas import (
    QueueLimitsQuery,
    TopologyDirectReferencesQuery,
    TopologyFindingsQuery,
    TopologyTraceQuery,
)
from topology.sdk_bridge import (
    DirectReferenceResourceInvalidError,
    DirectReferenceResourceNotFoundError,
    TraceResourceInvalidError,
    serialize_queue_limits,
    serialize_topology_direct_references,
    serialize_topology_findings,
    serialize_topology_trace,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from multiprocessing.connection import Connection

    from rabbitmq_management_sdk.topology import ClusterTopology

    from jobs.scheduler import JobScheduler
    from topology.schemas import (
        QueueLimitsPage,
        TopologyDirectReferencesResponse,
        TopologyFindingsPage,
        TopologyTraceResponse,
    )


type TopologyReadQuery = (
    TopologyTraceQuery | TopologyDirectReferencesQuery | TopologyFindingsQuery | QueueLimitsQuery
)

_PROCESS_NAMES = {
    TopologyTraceQuery: "analysis-topology-trace",
    TopologyDirectReferencesQuery: "analysis-topology-direct-references",
    TopologyFindingsQuery: "analysis-topology-findings",
    QueueLimitsQuery: "analysis-queue-limits",
}


@dataclass(frozen=True, slots=True)
class _TopologyReadRequest:
    topology: ClusterTopology
    query: TopologyReadQuery


def _read_child(request: _TopologyReadRequest, connection: Connection) -> None:
    """Run the SDK lookup and encode the safe response in the spawned worker."""
    try:
        result: (
            TopologyTraceResponse
            | TopologyDirectReferencesResponse
            | TopologyFindingsPage
            | QueueLimitsPage
        )
        match request.query:
            case TopologyTraceQuery() as query:
                result = serialize_topology_trace(request.topology, query)
            case TopologyDirectReferencesQuery() as query:
                result = serialize_topology_direct_references(request.topology, query)
            case TopologyFindingsQuery() as query:
                result = serialize_topology_findings(request.topology, query)
            case QueueLimitsQuery() as query:
                result = serialize_queue_limits(request.topology, query)
        connection.send(("success", result.model_dump_json(by_alias=True).encode()))
    except TraceResourceInvalidError:
        connection.send(("invalid_trace_resource",))
    except DirectReferenceResourceInvalidError:
        connection.send(("invalid_reference_resource",))
    except DirectReferenceResourceNotFoundError:
        connection.send(("unknown_reference_resource",))
    except BaseException:
        connection.send(("failure",))
    finally:
        connection.close()


async def process_topology_read(
    topology: ClusterTopology,
    query: TopologyReadQuery,
    *,
    scheduler: JobScheduler,
    is_disconnected: Callable[[], Awaitable[bool]],
) -> bytes:
    """Return one serialized SDK result on the captured topology."""
    message = await run_immediate_process(
        _TopologyReadRequest(topology, query),
        scheduler=scheduler,
        is_disconnected=is_disconnected,
        child_target=_read_child,
        process_name=_PROCESS_NAMES[type(query)],
    )
    match message:
        case ("success", bytes(payload)):
            return payload
        case ("invalid_trace_resource",):
            raise TraceResourceInvalidError
        case ("invalid_reference_resource",):
            raise DirectReferenceResourceInvalidError
        case ("unknown_reference_resource",):
            raise DirectReferenceResourceNotFoundError
        case _:
            raise ImmediateProcessError
