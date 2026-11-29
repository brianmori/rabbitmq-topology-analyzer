"""Process a topology trace in a shared compute worker."""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from jobs.immediate import ImmediateProcessError, run_immediate_process
from topology.sdk_bridge import TraceResourceInvalidError, serialize_topology_trace

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from multiprocessing.connection import Connection

    from rabbitmq_management_sdk.topology import ClusterTopology

    from jobs.scheduler import JobScheduler
    from topology.schemas import TopologyTraceQuery


@dataclass(frozen=True, slots=True)
class _TraceRequest:
    topology: ClusterTopology
    query: TopologyTraceQuery


def _trace_child(request: _TraceRequest, connection: Connection) -> None:
    """Traverse, project, and encode the safe response in the spawned worker."""
    try:
        result = serialize_topology_trace(request.topology, request.query)
        connection.send(("success", result.model_dump_json(by_alias=True).encode()))
    except TraceResourceInvalidError:
        connection.send(("invalid_resource",))
    except BaseException:
        connection.send(("failure",))
    finally:
        connection.close()


async def process_topology_trace(
    topology: ClusterTopology,
    query: TopologyTraceQuery,
    *,
    scheduler: JobScheduler,
    is_disconnected: Callable[[], Awaitable[bool]],
) -> bytes:
    """Return one serialized trace on the captured topology."""
    message = await run_immediate_process(
        _TraceRequest(topology, query),
        scheduler=scheduler,
        is_disconnected=is_disconnected,
        child_target=_trace_child,
        process_name="analysis-topology-trace",
    )
    match message:
        case ("success", bytes(payload)):
            return payload
        case ("invalid_resource",):
            raise TraceResourceInvalidError
        case _:
            raise ImmediateProcessError
