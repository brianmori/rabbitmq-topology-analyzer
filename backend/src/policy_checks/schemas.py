"""Safe policy check inputs, condition evidence, and retained run results."""

from typing import Annotated, Literal

from pydantic import ConfigDict, Field, StringConstraints
from rabbitmq_management_sdk.topology import (  # noqa: TC002 - Pydantic resolves at runtime.
    PolicyConditionKind,
    PolicyKind,
    PolicySelectionStatus,
    RoutingVerdict,
)

from core.schemas import CamelModel
from core.state import AnalysisSource  # noqa: TC001 - Pydantic resolves at runtime.
from jobs.models import OperationKind  # noqa: TC001 - Pydantic resolves at runtime.
from jobs.schemas import RunResponse
from topology.schemas import QueueLimitSetting  # noqa: TC001 - Pydantic resolves at runtime.

type NonnegativeDecimal = Annotated[
    str, StringConstraints(strict=True, pattern=r"^(0|[1-9][0-9]*)$", max_length=4300)
]


class _Condition(CamelModel):
    model_config = ConfigDict(extra="forbid")


class SelectsPolicy(_Condition):
    """Require one exact policy name in the chosen policy namespace."""

    kind: Literal[PolicyConditionKind.SELECTS_POLICY]
    policy_kind: PolicyKind
    policy_name: str = Field(min_length=1)


class ByteLimitAtMost(_Condition):
    """Use an exact decimal string for the byte ceiling across JSON clients."""

    kind: Literal[PolicyConditionKind.BYTE_LIMIT_AT_MOST]
    max_bytes: NonnegativeDecimal


class DeadLetterExchangeIs(_Condition):
    """Check a configured exchange name in the queue's own virtual host."""

    kind: Literal[PolicyConditionKind.DEAD_LETTER_EXCHANGE_IS]
    exchange_name: str


class DeliveryLimitAtMost(_Condition):
    """Require a finite effective quorum delivery limit within the ceiling."""

    kind: Literal[PolicyConditionKind.DELIVERY_LIMIT_AT_MOST]
    max_deliveries: NonnegativeDecimal


class DelayedRetryTypeIs(_Condition):
    """Require an effective quorum delayed retry type."""

    kind: Literal[PolicyConditionKind.DELAYED_RETRY_TYPE_IS]
    retry_type: Literal["disabled", "all", "failed", "returned"]


class ConsumerTimeoutAtMost(_Condition):
    """Require a quorum acknowledgement timeout within the millisecond ceiling."""

    kind: Literal[PolicyConditionKind.CONSUMER_TIMEOUT_AT_MOST]
    timeout_ms: NonnegativeDecimal


class DeadLetterStrategyIs(_Condition):
    """Require an effective quorum dead-letter strategy."""

    kind: Literal[PolicyConditionKind.DEAD_LETTER_STRATEGY_IS]
    strategy: Literal["disabled", "at-most-once", "at-least-once"]


type PolicyCheckCondition = Annotated[
    SelectsPolicy
    | ByteLimitAtMost
    | DeadLetterExchangeIs
    | DeliveryLimitAtMost
    | DelayedRetryTypeIs
    | ConsumerTimeoutAtMost
    | DeadLetterStrategyIs,
    Field(discriminator="kind"),
]
type PolicyCheckConditions = Annotated[
    tuple[PolicyCheckCondition, ...], Field(min_length=1, max_length=4)
]


class PolicyCheckParameters(CamelModel):
    """One queue and the requested conditions in submission order."""

    model_config = ConfigDict(extra="forbid")

    queue_node_id: str
    conditions: PolicyCheckConditions


class PolicyCheckStartRequest(PolicyCheckParameters):
    """Check the queue on one exact authorized revision."""

    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")


class PolicySelectorEvidence(CamelModel):
    """Broker-observed selector status and its policy name when selected."""

    status: PolicySelectionStatus
    policy_name: str | None


class PolicyConditionEvidence(CamelModel):
    """The SDK verdict and safe captured evidence for one condition."""

    verdict: RoutingVerdict
    selection: PolicySelectorEvidence | None = None
    setting: QueueLimitSetting[str] | None = None


class PolicyConditionOutcome(PolicyConditionEvidence):
    """A condition outcome associated with a single workbench snapshot."""

    condition: PolicyCheckCondition
    target_in_graph: bool | None = None


class PolicyCheckResult(CamelModel):
    """The overall SDK verdict and per-condition evidence in input order."""

    queue_node_id: str
    verdict: RoutingVerdict
    conditions: tuple[PolicyConditionOutcome, ...]


class PolicyCheckRunResponse(RunResponse):
    """One caller-owned policy check run."""

    operation: Literal[OperationKind.POLICY_CHECK]
    result: PolicyCheckResult | None = None


class StoredPolicyCheck(CamelModel):
    """Versioned result with its exact snapshot and submitted parameters."""

    schema_version: Literal[1]
    operation: Literal[OperationKind.POLICY_CHECK]
    source: AnalysisSource
    analysis_id: str
    snapshot_revision: str
    parameters: PolicyCheckParameters
    result: PolicyCheckResult
