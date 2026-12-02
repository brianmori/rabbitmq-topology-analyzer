"""Run synchronous SDK requests within the shared spawned-worker capacity."""

import asyncio
from contextlib import suppress
from multiprocessing import get_context
from typing import TYPE_CHECKING

from core.concurrency import complete_on_cancel, run_blocking

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from multiprocessing.connection import Connection
    from multiprocessing.context import SpawnContext
    from multiprocessing.process import BaseProcess

    from jobs.scheduler import ComputeSlotLease, JobScheduler

_POLL_INTERVAL_SECONDS = 0.05


class ImmediateCapacityUnavailableError(Exception):
    """No shared compute slot is immediately available."""


class ImmediateRequestDisconnectedError(Exception):
    """The waiting client disconnected."""


class ImmediateProcessError(Exception):
    """The child failed to deliver its result."""


async def _receive_until_disconnected(
    receive_task: asyncio.Task[object],
    is_disconnected: Callable[[], Awaitable[bool]],
) -> object:
    """Keep checking request disconnects while the result is decoded."""
    while not receive_task.done():
        if await is_disconnected():
            raise ImmediateRequestDisconnectedError
        await asyncio.wait((receive_task,), timeout=_POLL_INTERVAL_SECONDS)
    return receive_task.result()


async def _wait_for_message(
    connection: Connection,
    process: BaseProcess,
    is_disconnected: Callable[[], Awaitable[bool]],
) -> None:
    while not await is_disconnected():
        if await run_blocking(connection.poll, _POLL_INTERVAL_SECONDS):
            return
        if not process.is_alive() and not connection.poll():
            raise ImmediateProcessError
    raise ImmediateRequestDisconnectedError


async def _cleanup(
    *,
    scheduler: JobScheduler,
    lease: ComputeSlotLease,
    process: BaseProcess | None,
    parent_connection: Connection | None,
    child_connection: Connection | None,
    receive_task: asyncio.Task[object] | None,
) -> None:
    """Reap the child and settle IPC before releasing the shared slot."""
    try:
        if process is not None:
            await asyncio.to_thread(scheduler.terminate_immediate_process, lease, process)
        if receive_task is not None:
            # Reaping the child settles a partial message. Drain the receive
            # thread before closing its connection.
            with suppress(BaseException):
                await asyncio.shield(receive_task)
    finally:
        if child_connection is not None:
            child_connection.close()
        if parent_connection is not None:
            parent_connection.close()
        # Releasing may promote a queued job and start its process.
        await asyncio.to_thread(scheduler.release_immediate, lease)


async def run_immediate_process[RequestT](
    request: RequestT,
    *,
    scheduler: JobScheduler,
    is_disconnected: Callable[[], Awaitable[bool]],
    child_target: Callable[[RequestT, Connection], None],
    process_name: str,
    process_context: SpawnContext | None = None,
    reserve_result: Callable[[int], bool] | None = None,
) -> object:
    """Run one unqueued process and return its domain-specific terminal message."""
    lease: ComputeSlotLease | None = None

    def acquire() -> None:
        nonlocal lease
        lease = scheduler.try_acquire_immediate()

    context = process_context or get_context("spawn")
    parent_connection: Connection | None = None
    child_connection: Connection | None = None
    process = None
    receive_task: asyncio.Task[object] | None = None
    try:
        await run_blocking(acquire)
        if lease is None:
            raise ImmediateCapacityUnavailableError
        parent_connection, child_connection = context.Pipe(duplex=reserve_result is not None)
        process = context.Process(
            target=child_target,
            args=(request, child_connection),
            name=process_name,
        )
        try:
            started = await run_blocking(scheduler.start_immediate_process, lease, process)
        except Exception as exc:
            raise ImmediateProcessError from exc
        if not started:
            raise ImmediateCapacityUnavailableError
        child_connection.close()
        child_connection = None

        while True:
            await _wait_for_message(parent_connection, process, is_disconnected)
            receive_task = asyncio.create_task(asyncio.to_thread(parent_connection.recv))
            message = await _receive_until_disconnected(receive_task, is_disconnected)
            if await is_disconnected():
                raise ImmediateRequestDisconnectedError
            match message:
                case ("reserve", int(size)) if reserve_result is not None:
                    reserved = await run_blocking(reserve_result, size)
                    parent_connection.send(("reservation", reserved))
                    reserve_result = None
                case _:
                    return message
    except OSError, EOFError:
        raise ImmediateProcessError from None
    finally:
        if lease is not None:
            await complete_on_cancel(
                _cleanup(
                    scheduler=scheduler,
                    lease=lease,
                    process=process,
                    parent_connection=parent_connection,
                    child_connection=child_connection,
                    receive_task=receive_task,
                ),
            )
