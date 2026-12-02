"""Common wire lifecycle fields for caller-owned analysis runs."""

from datetime import datetime  # noqa: TC003 - Pydantic resolves this at runtime.

from pydantic import ConfigDict

from core.schemas import CamelModel
from core.state import AnalysisSource  # noqa: TC001 - Pydantic resolves this at runtime.
from jobs.models import RunStatus  # noqa: TC001 - Pydantic resolves this at runtime.


class RunErrorResponse(CamelModel):
    """Safe terminal worker failure."""

    model_config = ConfigDict(from_attributes=True)

    code: str
    message: str


class RunResponse(CamelModel):
    """Lifecycle metadata shared by operation-specific run responses."""

    model_config = ConfigDict(from_attributes=True)

    run_id: str
    status: RunStatus
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None
    heartbeat_expires_at: datetime | None
    result_expires_at: datetime | None
    error: RunErrorResponse | None
