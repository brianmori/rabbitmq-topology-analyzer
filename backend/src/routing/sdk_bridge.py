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
from routing.coverage_index import encode_routing_coverage
from routing.dead_letter_index import encode_dead_letter_coverage
from routing.schemas import (
    DeadLetterCoverageIssue,
    DeadLetterCoverageResult,
    DeadLetterCoverageRow,
    NamedRoutingResult,
    RoutingBatchParameters,
    RoutingBatchResult,
    RoutingCoverageParameters,
    RoutingCoverageResult,
    RoutingCoverageRow,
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


def execute_routing_coverage(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    """Run SDK coverage once on the full snapshot and index the safe evidence."""
    parameters = RoutingCoverageParameters.model_validate(context.parameters)
    coverage = ClusterAuditor.from_topology(topology).exchange_routing_coverage(
        routing_key=parameters.routing_key
    )
    rows = (
        RoutingCoverageRow(
            exchange=_resource(topology, item.exchange.id),
            status=item.status,
            destinations=tuple(_resource(topology, node) for node in item.destinations),
            issues=tuple(
                RoutingReason(resource=_resource(topology, issue.resource), reason=issue.reason)
                for issue in item.issues
            ),
        )
        for item in coverage
    )
    result = RoutingCoverageResult(routing_key=parameters.routing_key, exchange_count=len(coverage))
    return encode_routing_coverage(context, result, rows)


def execute_dead_letter_coverage(
    topology: ClusterTopology, context: ResultEnvelopeContext
) -> bytes:
    """Preserve SDK queue status and evidence from the full snapshot."""
    coverage = ClusterAuditor.from_topology(topology).dead_letter_coverage()
    rows = (
        DeadLetterCoverageRow(
            queue=_resource(topology, item.queue.id),
            status=item.status,
            dead_letter_exchange=_resource(topology, item.dead_letter_exchange)
            if item.dead_letter_exchange is not None
            else None,
            routing_key=item.routing_key,
            destinations=tuple(_resource(topology, node) for node in item.destinations),
            issues=tuple(
                DeadLetterCoverageIssue(
                    resource=_resource(topology, issue.resource), reason=issue.reason
                )
                for issue in item.issues
            ),
        )
        for item in coverage
    )
    return encode_dead_letter_coverage(
        context, DeadLetterCoverageResult(queue_count=len(coverage)), rows
    )


def _routing_contract(
    topology: ClusterTopology, selection: RoutingSelection, name: str
) -> RoutingContract:
    origin, condition = _routing_input(topology, selection)
    return RoutingContract(
        name=name, origin=origin, routing_key=selection.routing_key, conditions=(condition,)
    )


def _resource(topology: ClusterTopology, node: NodeId) -> RoutingResource:
    return RoutingResource(
        node_id=node_wire_id(node, is_missing=node not in topology.all_node_ids),
        vhost=node.vhost,
        name=node.name,
        kind=node.kind,
    )


def _project_evidence(topology: ClusterTopology, evidence: RoutingContractResult) -> RoutingResult:
    (condition,) = evidence.contract.conditions
    return RoutingResult(
        origin=_resource(topology, evidence.contract.origin),
        routing_key=evidence.contract.routing_key,
        expectation=condition.kind,
        queues=tuple(
            _resource(topology, node) for node in sorted(condition.queues, key=node_sort_key)
        ),
        verdict=evidence.verdict,
        origin_status=evidence.origin_status,
        established_destinations=tuple(
            _resource(topology, node) for node in evidence.established_destinations
        ),
        conditional_destinations=tuple(
            _resource(topology, node) for node in evidence.conditional_destinations
        ),
        open_branch=evidence.open_branch,
        issues=tuple(
            RoutingReason(resource=_resource(topology, issue.resource), reason=issue.reason)
            for issue in evidence.issues
        ),
    )
