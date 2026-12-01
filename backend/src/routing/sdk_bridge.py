"""Adapt a routing expectation to the public SDK and project safe evidence."""

from typing import TYPE_CHECKING

from rabbitmq_management_sdk import ClusterAuditor, TopologyValidationError
from rabbitmq_management_sdk.topology import (
    NodeKind,
    RoutingCondition,
    RoutingContract,
    node_sort_key,
)

from jobs.models import encode_result_envelope
from routing.schemas import (
    NamedRoutingResult,
    RoutingBatchParameters,
    RoutingBatchResult,
    RoutingReason,
    RoutingResource,
    RoutingResult,
    RoutingSelection,
)
from topology.wire_ids import decode_node_wire_id, node_wire_id

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import ClusterTopology, NodeId, RoutingContractResult

    from jobs.models import ResultEnvelopeContext


class InvalidRoutingSelection(ValueError):
    """Safe validation code for an invalid publication selection."""


def _captured_node(topology: ClusterTopology, wire_id: str, kind: NodeKind, code: str) -> NodeId:
    try:
        decoded = decode_node_wire_id(wire_id)
    except (ValueError, RecursionError) as exc:
        raise InvalidRoutingSelection(code) from exc
    if (
        decoded.is_missing
        or decoded.node_id.kind is not kind
        or decoded.node_id not in topology.all_node_ids
    ):
        raise InvalidRoutingSelection(code)
    return decoded.node_id


def _routing_input(
    topology: ClusterTopology,
    selection: RoutingSelection,
) -> tuple[NodeId, RoutingCondition]:
    origin = _captured_node(
        topology, selection.origin_node_id, NodeKind.EXCHANGE, "routing_origin_invalid"
    )
    queues = frozenset(
        _captured_node(topology, wire_id, NodeKind.QUEUE, "routing_queue_invalid")
        for wire_id in selection.queue_node_ids
    )
    try:
        condition = RoutingCondition(selection.expectation, queues)
    except TopologyValidationError as exc:
        # The wire schema and resource checks validate kind and identity. The
        # SDK owns the remaining rule about which expectations allow no queues.
        raise InvalidRoutingSelection("routing_queues_required") from exc
    return origin, condition


def validate_routing_selection(topology: ClusterTopology, selection: RoutingSelection) -> None:
    """Reject invalid captured identities or queue sets before creating a job."""
    _routing_input(topology, selection)


def execute_routing_expectation(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    """Evaluate one SDK contract in the worker and retain only safe evidence."""
    selection = RoutingSelection.model_validate(context.parameters)
    contract = _routing_contract(topology, selection, "Check a routing expectation")
    (evidence,) = ClusterAuditor.from_topology(topology).evaluate_routing_contracts([contract])
    result = _project_evidence(topology, evidence)
    return encode_result_envelope(context, result.model_dump(mode="json", by_alias=True))


def execute_routing_batch(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    """Evaluate the whole ordered batch with one SDK call and commit it together."""
    parameters = RoutingBatchParameters.model_validate(context.parameters)
    contracts = [_routing_contract(topology, check, check.name) for check in parameters.checks]
    evidence = ClusterAuditor.from_topology(topology).evaluate_routing_contracts(contracts)
    result = RoutingBatchResult(
        checks=tuple(
            NamedRoutingResult.model_validate(
                {**_project_evidence(topology, item).model_dump(), "name": item.contract.name}
            )
            for item in evidence
        )
    )
    return encode_result_envelope(context, result.model_dump(mode="json", by_alias=True))


def _routing_contract(
    topology: ClusterTopology, selection: RoutingSelection, name: str
) -> RoutingContract:
    origin, condition = _routing_input(topology, selection)
    return RoutingContract(
        name=name, origin=origin, routing_key=selection.routing_key, conditions=(condition,)
    )


def _project_evidence(topology: ClusterTopology, evidence: RoutingContractResult) -> RoutingResult:
    def resource(node: NodeId) -> RoutingResource:
        return RoutingResource(
            node_id=node_wire_id(node, is_missing=node not in topology.all_node_ids),
            vhost=node.vhost,
            name=node.name,
            kind=node.kind,
        )

    (condition,) = evidence.contract.conditions
    return RoutingResult(
        origin=resource(evidence.contract.origin),
        routing_key=evidence.contract.routing_key,
        expectation=condition.kind,
        queues=tuple(resource(node) for node in sorted(condition.queues, key=node_sort_key)),
        verdict=evidence.verdict,
        origin_status=evidence.origin_status,
        established_destinations=tuple(map(resource, evidence.established_destinations)),
        conditional_destinations=tuple(map(resource, evidence.conditional_destinations)),
        open_branch=evidence.open_branch,
        issues=tuple(
            RoutingReason(resource=resource(issue.resource), reason=issue.reason)
            for issue in evidence.issues
        ),
    )
