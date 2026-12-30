"""Evaluate one public SDK policy contract and project its safe evidence."""

from typing import TYPE_CHECKING, assert_never

from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import (
    ConfigurationValue,
    NodeId,
    NodeKind,
    PolicyCondition,
    PolicyConditionKind,
    PolicyContract,
    PolicyId,
    PolicySelection,
)

from core.capture_text import capture_display_policy
from jobs.models import encode_result_envelope
from policy_checks.schemas import (
    ByteLimitAtMost,
    ConsumerTimeoutAtMost,
    DeadLetterExchangeIs,
    DeadLetterStrategyIs,
    DelayedRetryTypeIs,
    DeliveryLimitAtMost,
    PolicyCheckParameters,
    PolicyCheckResult,
    PolicyConditionEvidence,
    PolicyConditionOutcome,
    PolicySelectorEvidence,
    SelectsPolicy,
)
from topology.queue_settings import (
    display_exchange_name,
    display_queue_setting_token,
    serialize_queue_setting,
)
from topology.wire_ids import captured_node_id

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import ClusterTopology, PolicyConditionResult

    from core.capture_text import CaptureDisplay
    from jobs.models import ResultEnvelopeContext
    from policy_checks.schemas import PolicyCheckCondition


def require_policy_queue(topology: ClusterTopology, wire_id: str) -> NodeId:
    """Resolve the exact captured queue before admission and in the worker."""
    return captured_node_id(topology, wire_id, NodeKind.QUEUE)


def _exchange(queue: NodeId, name: str) -> NodeId:
    return NodeId(queue.vhost, name, NodeKind.EXCHANGE, queue.cluster_id)


def _sdk_condition(queue: NodeId, condition: PolicyCheckCondition) -> PolicyCondition:
    match condition:
        case SelectsPolicy(policy_name=name, policy_kind=kind):
            sdk_condition = PolicyCondition.selects_policy(
                PolicyId(queue.vhost, name, kind, queue.cluster_id)
            )
        case ByteLimitAtMost(max_bytes=limit):
            sdk_condition = PolicyCondition.byte_limit_at_most(int(limit))
        case DeadLetterExchangeIs(exchange_name=name):
            sdk_condition = PolicyCondition.dead_letter_exchange_is(_exchange(queue, name))
        case DeliveryLimitAtMost(max_deliveries=limit):
            sdk_condition = PolicyCondition.delivery_limit_at_most(int(limit))
        case DelayedRetryTypeIs(retry_type=retry_type):
            sdk_condition = PolicyCondition.delayed_retry_type_is(retry_type)
        case ConsumerTimeoutAtMost(timeout_ms=limit):
            sdk_condition = PolicyCondition.consumer_timeout_at_most(int(limit))
        case DeadLetterStrategyIs(strategy=strategy):
            sdk_condition = PolicyCondition.dead_letter_strategy_is(strategy)
        case _:
            assert_never(condition)
    return sdk_condition


def build_policy_contract(
    queue: NodeId, conditions: tuple[PolicyCheckCondition, ...]
) -> PolicyContract:
    """Build the same ordered SDK conditions for single and paired checks."""
    return PolicyContract(
        "Check policy", queue, tuple(_sdk_condition(queue, item) for item in conditions)
    )


_QUORUM_SETTING_TOKENS = {
    PolicyConditionKind.DELAYED_RETRY_TYPE_IS: "delayed_retry_type",
    PolicyConditionKind.DEAD_LETTER_STRATEGY_IS: "effective_dead_letter_strategy",
}


def serialize_policy_condition(
    result: PolicyConditionResult, *, display_text: CaptureDisplay
) -> PolicyConditionEvidence:
    """Project SDK evidence without a dependency on the workbench graph."""
    evidence = result.evidence
    outcome = PolicyConditionEvidence(verdict=result.verdict)
    if isinstance(evidence, PolicySelection):
        outcome.selection = PolicySelectorEvidence(
            status=evidence.status, policy_name=display_text(evidence.policy_name)
        )
    elif isinstance(evidence, ConfigurationValue):
        value = evidence.value
        kind = result.condition.kind
        exchange_name = kind is PolicyConditionKind.DEAD_LETTER_EXCHANGE_IS
        token = _QUORUM_SETTING_TOKENS.get(kind)
        label = None
        if isinstance(value, int):
            label = str(value)
        elif isinstance(value, str):
            if exchange_name:
                label = display_text(display_exchange_name(value))
            elif token is not None:
                label = display_text(display_queue_setting_token(token, value))
        outcome.setting = serialize_queue_setting(
            evidence,
            label,
            exchange_name=exchange_name,
            quorum_delivery=token is not None,
            display_text=display_text,
        )
    return outcome


def _outcome(
    topology: ClusterTopology,
    queue: NodeId,
    condition: PolicyCheckCondition,
    result: PolicyConditionResult,
    display: CaptureDisplay,
) -> PolicyConditionOutcome:
    projected = serialize_policy_condition(result, display_text=display)
    target_in_graph = None
    if (
        result.condition.kind is PolicyConditionKind.DEAD_LETTER_EXCHANGE_IS
        and projected.setting is not None
        and projected.setting.value is not None
    ):
        target_in_graph = _exchange(queue, projected.setting.value) in topology.all_node_ids
    return PolicyConditionOutcome(
        condition=condition,
        verdict=projected.verdict,
        selection=projected.selection,
        setting=projected.setting,
        target_in_graph=target_in_graph,
    )


def execute_policy_check(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    """Evaluate the ordered conditions in one SDK call on the captured snapshot."""
    parameters = PolicyCheckParameters.model_validate(context.parameters)
    queue = require_policy_queue(topology, parameters.queue_node_id)
    contract = build_policy_contract(queue, parameters.conditions)
    (report,) = ClusterAuditor.from_topology(topology).evaluate_policy_contracts((contract,))
    display = capture_display_policy(fingerprints=context.capture_hash_fingerprints)
    result = PolicyCheckResult(
        queue_node_id=parameters.queue_node_id,
        verdict=report.verdict,
        conditions=tuple(
            _outcome(topology, queue, condition, evidence, display)
            for condition, evidence in zip(parameters.conditions, report.conditions, strict=True)
        ),
    )
    return encode_result_envelope(context, result.model_dump(mode="json", by_alias=True))
