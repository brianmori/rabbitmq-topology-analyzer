"""Evaluate one public SDK policy contract and project its safe evidence."""

from typing import TYPE_CHECKING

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

from jobs.models import encode_result_envelope
from policy_checks.schemas import (
    ByteLimitAtMost,
    PolicyCheckParameters,
    PolicyCheckResult,
    PolicyConditionEvidence,
    PolicyConditionOutcome,
    PolicySelectorEvidence,
    SelectsPolicy,
)
from topology.queue_settings import display_exchange_name, serialize_queue_setting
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
    if isinstance(condition, SelectsPolicy):
        return PolicyCondition.selects_policy(
            PolicyId(queue.vhost, condition.policy_name, condition.policy_kind, queue.cluster_id)
        )
    if isinstance(condition, ByteLimitAtMost):
        return PolicyCondition.byte_limit_at_most(int(condition.max_bytes))
    return PolicyCondition.dead_letter_exchange_is(_exchange(queue, condition.exchange_name))


def build_policy_contract(
    queue: NodeId, conditions: tuple[PolicyCheckCondition, ...]
) -> PolicyContract:
    """Build the same ordered SDK conditions for single and paired checks."""
    return PolicyContract(
        "Check policy", queue, tuple(_sdk_condition(queue, item) for item in conditions)
    )


def serialize_policy_condition(
    result: PolicyConditionResult, *, display_text: CaptureDisplay | None = None
) -> PolicyConditionEvidence:
    """Project SDK evidence without a dependency on the workbench graph."""
    evidence = result.evidence
    outcome = PolicyConditionEvidence(verdict=result.verdict)
    if isinstance(evidence, PolicySelection):
        name = evidence.policy_name if display_text is None else display_text(evidence.policy_name)
        outcome.selection = PolicySelectorEvidence(status=evidence.status, policy_name=name)
    elif isinstance(evidence, ConfigurationValue):
        value = evidence.value
        exchange_name = result.condition.kind is PolicyConditionKind.DEAD_LETTER_EXCHANGE_IS
        if exchange_name and isinstance(value, str):
            label = display_exchange_name(value)
        else:
            label = str(value) if value is not None else None
        if display_text is not None and isinstance(value, str):
            label = display_text(label)
        outcome.setting = serialize_queue_setting(
            evidence, label, exchange_name=exchange_name, display_text=display_text
        )
    return outcome


def _outcome(
    topology: ClusterTopology,
    queue: NodeId,
    condition: PolicyCheckCondition,
    result: PolicyConditionResult,
) -> PolicyConditionOutcome:
    projected = serialize_policy_condition(result)
    evidence = result.evidence
    target_in_graph = None
    if (
        result.condition.kind is PolicyConditionKind.DEAD_LETTER_EXCHANGE_IS
        and isinstance(evidence, ConfigurationValue)
        and isinstance(evidence.value, str)
    ):
        target_in_graph = _exchange(queue, evidence.value) in topology.all_node_ids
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
    result = PolicyCheckResult(
        queue_node_id=parameters.queue_node_id,
        verdict=report.verdict,
        conditions=tuple(
            _outcome(topology, queue, condition, evidence)
            for condition, evidence in zip(parameters.conditions, report.conditions, strict=True)
        ),
    )
    return encode_result_envelope(context, result.model_dump(mode="json", by_alias=True))
