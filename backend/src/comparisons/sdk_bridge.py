"""Run the public SDK comparison with definitions-backed auditors."""

from dataclasses import dataclass
from itertools import chain
from typing import TYPE_CHECKING

from rabbitmq_management_sdk import (
    ClusterAuditor,
    TopologyAnalysisError,
    TopologyError,
    TopologyValidationError,
    compare_captures,
)
from rabbitmq_management_sdk.topology import (
    NodeId,
    NodeKind,
    QuorumFailureScenario,
    QuorumResilienceComparisonRequest,
    RoutingCondition,
    RoutingContract,
)

from comparisons.permission_rows import project_permission_rows
from comparisons.publication_rows import project_publication_report
from comparisons.quorum_rows import quorum_domain_row, quorum_placement_row, quorum_scenario_row
from comparisons.schemas import (
    BindingRow,
    CategorySummary,
    ComparisonCategory,
    DeclarationRow,
    PolicyComparison,
    PolicyOutcome,
    PolicySelectionRow,
    QueueSettingIdentity,
    QueueSettingName,
    QueueSettingRow,
    ReportRow,
    ResourceIdentity,
    RoutingComparison,
    RoutingOutcome,
    SelectionObservation,
    StoredComparisonSummary,
    StreamEvidenceRow,
    VhostCapacityRow,
    VhostCapacitySide,
)
from core.capture_text import capture_display_policy
from jobs.indexed_rows import encode_row_report
from jobs.worker import publish_worker_result
from policy_checks.sdk_bridge import build_policy_contract, serialize_policy_condition
from topology.permission_operation_schemas import PermissionExampleComparison
from topology.permission_operations import build_permission_batch, project_permission_explanation
from topology.queue_settings import (
    display_queue_setting_token,
    serialize_queue_setting,
    serialize_stream_creation_setting,
)
from topology.sdk_bridge import serialize_vhost_cap

if TYPE_CHECKING:
    from collections.abc import Iterator
    from multiprocessing.connection import Connection

    from rabbitmq_management_sdk.topology import (
        BindingComparison,
        CaptureComparison,
        ComparisonEvidence,
        ConfigurationValue,
        DeclarationComparison,
        PolicyContract,
        PolicyContractOutcome,
        PolicyId,
        PolicySelection,
        PolicySelectionComparison,
        QueueSettingsComparison,
        QuorumResilienceComparison,
        StreamConfigurationEvidenceChange,
        StreamConfigurationEvidenceComparison,
        VhostCapacity,
        VhostCapacityComparison,
    )
    from rabbitmq_management_sdk.topology.comparison import RoutingContractOutcome

    from comparisons.quorum_schemas import QuorumComparisonInput
    from comparisons.schemas import ComparisonRow, ExpectationInput, PolicyCheckInput
    from core.capture_text import CaptureDisplay
    from definitions.staging import StagedCapture
    from jobs.results import ResultWriteSpec
    from topology.permission_operation_schemas import PermissionExample, PublishExample
    from topology.schemas import QueueLimitSetting


# The SDK uses a common analysis exception for these identity rejections.
# Match only known identity outcomes and never relay SDK exception text.
_MISSING_ID = "A cluster_id mapping is required when either capture lacks a cluster ID"
_IDENTITY_ERRORS = {
    _MISSING_ID: "comparison_confirmation_required",
    "Comparison inputs have conflicting cluster IDs": "comparison_cluster_conflict",
    "Capture definitions contain conflicting cluster IDs": "comparison_cluster_conflict",
    "The cluster_id mapping conflicts with a captured cluster ID": "comparison_cluster_conflict",
}
_DECLARATION_FIELDS = frozenset(
    {
        "default_queue_type",
        "arguments",
        "auto_delete",
        "durable",
        "internal",
        "type",
        "apply-to",
        "definition",
        "pattern",
        "priority",
        "value",
        "reconnect-delay",
        "dest-add-forward-headers",
        "dest-add-timestamp-header",
        "dest-application-properties",
        "dest-message-annotations",
        "dest-predeclared",
        "dest-properties",
        "dest-publish-properties",
        "dest-queue-args",
        "src-consumer-args",
        "src-consumer-name",
        "src-delete-after",
        "src-delete-after-duration",
        "src-predeclared",
        "src-prefetch-count",
        "src-queue-args",
    }
)


class _ComparisonRejected(Exception):
    """A validation outcome safe to carry across the child boundary."""


@dataclass(frozen=True, slots=True)
class ComparisonRequest:
    """Confined worker inputs for a single pair of staged captures."""

    before: StagedCapture
    after: StagedCapture
    before_hosts: tuple[str, ...]
    after_hosts: tuple[str, ...]
    confirm_same_cluster: bool
    expectation: ExpectationInput | None
    policy_check: PolicyCheckInput | None
    quorum_resilience: QuorumComparisonInput | None
    permission_example: PermissionExample | None
    publication_example: PublishExample | None
    output: ResultWriteSpec


def _load(staged: StagedCapture, hosts: tuple[str, ...], error_code: str) -> ClusterAuditor:
    try:
        return ClusterAuditor.from_files(
            definitions_path=staged.definitions_path,
            queues_path=staged.queues_path,
            exchanges_path=staged.exchanges_path,
            in_cluster_amqp_hosts=hosts,
        )
    except TopologyError:
        raise _ComparisonRejected(error_code) from None


def _contracts(selection: ExpectationInput | None) -> tuple[RoutingContract, ...]:
    if selection is None:
        return ()
    queues = frozenset(
        NodeId(queue.vhost, queue.name, NodeKind.QUEUE) for queue in selection.queues
    )
    try:
        condition = RoutingCondition(selection.expectation, queues)
    except TopologyValidationError:
        raise _ComparisonRejected("routing_queues_required") from None
    return (
        RoutingContract(
            name="Compare routing expectation",
            origin=NodeId(selection.origin_vhost, selection.origin_exchange, NodeKind.EXCHANGE),
            routing_key=selection.routing_key,
            conditions=(condition,),
        ),
    )


def _resource(node: NodeId, display: CaptureDisplay) -> ResourceIdentity:
    return ResourceIdentity(vhost=display(node.vhost), name=display(node.name), kind=node.kind)


def _quorum_request(
    selection: QuorumComparisonInput | None,
) -> QuorumResilienceComparisonRequest | None:
    if selection is None:
        return None
    scenarios = (
        (
            QuorumFailureScenario(
                failed_nodes=selection.failed_nodes, failed_domains=selection.failed_domains
            ),
        )
        if selection.failed_nodes or selection.failed_domains
        else ()
    )
    return QuorumResilienceComparisonRequest(
        scenarios=scenarios,
        before_failure_domains={
            entry.broker: entry.domain for entry in selection.before_failure_domains
        },
        after_failure_domains={
            entry.broker: entry.domain for entry in selection.after_failure_domains
        },
    )


def _declaration_rows[T: (str, NodeId, PolicyId)](
    change: DeclarationComparison[T], display: CaptureDisplay
) -> Iterator[DeclarationRow]:
    def identity(key: T) -> tuple[str | None, str | None]:
        return (
            (display(key), None)
            if isinstance(key, str)
            else (display(key.vhost), display(key.name))
        )

    for key in change.added:
        vhost, name = identity(key)
        yield DeclarationRow(change="added", vhost=vhost, name=name)
    for key in change.removed:
        vhost, name = identity(key)
        yield DeclarationRow(change="removed", vhost=vhost, name=name)
    for row in change.attributes:
        vhost, name = identity(row.identity)
        yield DeclarationRow(
            change="attributes",
            vhost=vhost,
            name=name,
            changed_fields=tuple(
                field for field in row.changed_fields if field in _DECLARATION_FIELDS
            ),
            indeterminate_fields=tuple(
                field for field in row.indeterminate_fields if field in _DECLARATION_FIELDS
            ),
        )


def _binding_rows(change: BindingComparison, display: CaptureDisplay) -> Iterator[BindingRow]:
    for state in ("added", "removed"):
        edges = change.added if state == "added" else change.removed
        for edge in edges:
            yield BindingRow(
                change=state,
                source=_resource(edge.source, display),
                target=_resource(edge.target, display),
                routing_key=display(edge.routing_key),
            )


def _observation(selection: PolicySelection, display: CaptureDisplay) -> SelectionObservation:
    return SelectionObservation(status=selection.status, policy_name=display(selection.policy_name))


def _selection_rows(
    change: PolicySelectionComparison, display: CaptureDisplay
) -> Iterator[PolicySelectionRow]:
    for state in ("changed", "unavailable"):
        rows = change.changed if state == "changed" else change.unavailable
        for row in rows:
            yield PolicySelectionRow(
                change=state,
                resource=_resource(row.before.resource, display),
                policy_kind=row.before.kind,
                before=_observation(row.before, display),
                after=_observation(row.after, display),
            )


def _setting_side(
    name: QueueSettingName,
    setting: ConfigurationValue[int] | ConfigurationValue[str],
    display: CaptureDisplay,
) -> QueueLimitSetting[str]:
    value = setting.value
    exchange_name = name is QueueSettingName.DEAD_LETTER_EXCHANGE
    display_value = None
    if isinstance(value, int):
        display_value = str(value)
    elif value is not None:
        display_value = display(
            value if exchange_name else display_queue_setting_token(name, value)
        )
    return serialize_queue_setting(
        setting,
        display_value,
        exchange_name=exchange_name,
        quorum_delivery=name
        in (
            QueueSettingName.DELIVERY_COUNT_BASIS,
            QueueSettingName.DELAYED_RETRY_TYPE,
            QueueSettingName.EFFECTIVE_DEAD_LETTER_STRATEGY,
        ),
        display_text=display,
    )


def _queue_setting_rows(
    change: QueueSettingsComparison, display: CaptureDisplay
) -> Iterator[QueueSettingRow]:
    for state in ("changed", "unavailable"):
        rows = change.changed if state == "changed" else change.unavailable
        for row in rows:
            name = QueueSettingName(row.setting)
            yield QueueSettingRow(
                change=state,
                queue=QueueSettingIdentity(
                    vhost=display(row.queue.vhost), name=display(row.queue.name)
                ),
                setting=name,
                before=_setting_side(name, row.before, display),
                after=_setting_side(name, row.after, display),
            )


def _vhost_capacity_side(side: VhostCapacity | None) -> VhostCapacitySide | None:
    if side is None:
        return None
    count = side.captured_queue_count
    difference = side.queue_limit_minus_captured_count
    return VhostCapacitySide(
        max_queues=serialize_vhost_cap(side.max_queues),
        max_connections=serialize_vhost_cap(side.max_connections),
        captured_queue_count=str(count) if count is not None else None,
        queue_limit_minus_captured_count=str(difference) if difference is not None else None,
    )


def _vhost_capacity_rows(
    capacity: VhostCapacityComparison, display: CaptureDisplay
) -> Iterator[VhostCapacityRow]:
    for row in capacity.vhosts:
        yield VhostCapacityRow(
            vhost=display(row.vhost),
            before=_vhost_capacity_side(row.before),
            after=_vhost_capacity_side(row.after),
            changed_fields=row.changed_fields,
            indeterminate_fields=row.indeterminate_fields,
            declaration_change=row.declaration_change,
        )


def _outcome(outcome: RoutingContractOutcome) -> RoutingOutcome:
    result = outcome.result
    return RoutingOutcome(
        verdict=outcome.verdict,
        gaps=outcome.gaps,
        origin_status=result.origin_status if result else None,
        open_branch=result.open_branch if result else None,
        uncertainties=tuple(dict.fromkeys(issue.reason for issue in result.issues))
        if result
        else (),
    )


def _policy_outcome(outcome: PolicyContractOutcome, display: CaptureDisplay) -> PolicyOutcome:
    return PolicyOutcome(
        verdict=outcome.verdict,
        gaps=outcome.gaps,
        conditions=tuple(
            serialize_policy_condition(condition, display_text=display)
            for condition in outcome.result.conditions
        )
        if outcome.result is not None
        else (),
    )


def _category_summary(
    category: ComparisonCategory, count: int, evidence: ComparisonEvidence, indeterminate: bool
) -> CategorySummary:
    return CategorySummary(
        category=category,
        count=count,
        indeterminate=indeterminate,
        before_gaps=evidence.before,
        after_gaps=evidence.after,
    )


def _declaration_group[T: (str, NodeId, PolicyId)](
    category: ComparisonCategory, change: DeclarationComparison[T], display: CaptureDisplay
) -> tuple[CategorySummary, Iterator[DeclarationRow]]:
    count = len(change.added) + len(change.removed) + len(change.attributes)
    return (
        _category_summary(category, count, change.evidence, change.indeterminate),
        _declaration_rows(change, display),
    )


def _stream_evidence_row(
    row: StreamConfigurationEvidenceChange, display: CaptureDisplay
) -> StreamEvidenceRow:
    return StreamEvidenceRow(
        queue=QueueSettingIdentity(vhost=display(row.queue.vhost), name=display(row.queue.name)),
        setting=row.setting,
        before=serialize_stream_creation_setting(row.before, display),
        after=serialize_stream_creation_setting(row.after, display),
    )


def _stream_evidence_groups(
    stream: StreamConfigurationEvidenceComparison, display: CaptureDisplay
) -> Iterator[tuple[CategorySummary, Iterator[StreamEvidenceRow]]]:
    for category, rows in (
        (ComparisonCategory.STREAM_EVIDENCE_CHANGED, stream.changed),
        (ComparisonCategory.STREAM_EVIDENCE_CONFLICTS, stream.conflicts),
        (ComparisonCategory.STREAM_EVIDENCE_UNAVAILABLE, stream.unavailable),
    ):
        yield (
            _category_summary(category, len(rows), stream.evidence, stream.indeterminate),
            (_stream_evidence_row(row, display) for row in rows),
        )


def _quorum_groups(
    quorum: QuorumResilienceComparison | None, display: CaptureDisplay
) -> Iterator[tuple[CategorySummary, Iterator[ComparisonRow]]]:
    if quorum is None:
        return
    evidence = quorum.evidence
    yield (
        _category_summary(
            ComparisonCategory.QUORUM_PLACEMENT,
            len(quorum.queues),
            evidence,
            evidence.indeterminate or any(row.fields.indeterminate for row in quorum.queues),
        ),
        (quorum_placement_row(row, display) for row in quorum.queues),
    )
    yield (
        _category_summary(
            ComparisonCategory.QUORUM_DOMAINS,
            len(quorum.failure_domains),
            evidence,
            evidence.indeterminate,
        ),
        (quorum_domain_row(row, display) for row in quorum.failure_domains),
    )
    for scenario in quorum.scenarios:
        yield (
            _category_summary(
                ComparisonCategory.QUORUM_SCENARIO,
                len(scenario.queues),
                evidence,
                evidence.indeterminate or any(row.fields.indeterminate for row in scenario.queues),
            ),
            (quorum_scenario_row(row, display) for row in scenario.queues),
        )


def _encode(
    comparison: CaptureComparison, *, confirmed: bool, captured_password_hashes: frozenset[str]
) -> bytes:
    bindings = comparison.bindings
    selections = comparison.policy_selections
    settings = comparison.effective_queue_settings
    capacity = comparison.vhost_capacity
    display = capture_display_policy(captured_password_hashes)
    permissions = project_permission_rows(comparison, display=display)
    publication = project_publication_report(comparison.publication_reachability, display)
    groups = (
        _declaration_group(ComparisonCategory.VHOSTS, comparison.vhosts, display),
        _declaration_group(ComparisonCategory.QUEUES, comparison.queues, display),
        _declaration_group(ComparisonCategory.EXCHANGES, comparison.exchanges, display),
        _declaration_group(ComparisonCategory.SHOVELS, comparison.shovels, display),
        _declaration_group(
            ComparisonCategory.REGULAR_POLICIES, comparison.regular_policies, display
        ),
        _declaration_group(
            ComparisonCategory.OPERATOR_POLICIES, comparison.operator_policies, display
        ),
        (
            _category_summary(
                ComparisonCategory.BINDINGS,
                len(bindings.added) + len(bindings.removed),
                bindings.evidence,
                bindings.indeterminate,
            ),
            _binding_rows(bindings, display),
        ),
        (
            _category_summary(
                ComparisonCategory.POLICY_SELECTIONS,
                len(selections.changed) + len(selections.unavailable),
                selections.evidence,
                selections.indeterminate,
            ),
            _selection_rows(selections, display),
        ),
        (
            _category_summary(
                ComparisonCategory.EFFECTIVE_QUEUE_SETTINGS,
                len(settings.changed) + len(settings.unavailable),
                settings.evidence,
                settings.indeterminate,
            ),
            _queue_setting_rows(settings, display),
        ),
        (
            _category_summary(
                ComparisonCategory.VHOST_CAPACITY,
                len(capacity.vhosts),
                capacity.evidence,
                capacity.indeterminate,
            ),
            _vhost_capacity_rows(capacity, display),
        ),
        *_stream_evidence_groups(comparison.stream_configuration_evidence, display),
        *_quorum_groups(comparison.quorum_resilience, display),
        *(publication.groups if publication is not None else ()),
    )
    routing = None
    if comparison.routing_contracts:
        (contract,) = comparison.routing_contracts
        routing = RoutingComparison(
            before=_outcome(contract.before), after=_outcome(contract.after)
        )
    policy_check = None
    if comparison.policy_contracts:
        (policy,) = comparison.policy_contracts
        policy_check = PolicyComparison(
            before=_policy_outcome(policy.before, display),
            after=_policy_outcome(policy.after, display),
        )
    permission_operation = None
    if comparison.permission_operations:
        (permission,) = comparison.permission_operations
        permission_operation = PermissionExampleComparison(
            changed=permission.changed,
            before=project_permission_explanation(permission.before, display),
            after=project_permission_explanation(permission.after, display),
        )
    principal_category = CategorySummary(
        category=ComparisonCategory.PRINCIPALS,
        count=len(permissions.principals),
        indeterminate=comparison.permission_exposure.indeterminate,
        before_gaps=(),
        after_gaps=(),
    )
    summary = StoredComparisonSummary(
        cluster_identity="confirmed" if confirmed else "captured",
        categories=(*tuple(category for category, _ in groups), principal_category),
        routing=routing,
        policy_check=policy_check,
        permission_operation=permission_operation,
        publication_reachability=publication.summary if publication is not None else None,
        permission_evidence=permissions.evidence,
        principal_detail_count=permissions.detail_count,
    )
    return encode_row_report(
        summary.model_dump_json(by_alias=True).encode(),
        chain(
            (ReportRow(row=row) for _, rows in groups for row in rows),
            permissions.principals,
            permissions.details,
        ),
    )


def compare_capture_child(request: ComparisonRequest, connection: Connection) -> None:
    """Load both uploads, compare original evidence, and spool only the safe report."""
    try:
        before = _load(request.before, request.before_hosts, "comparison_before_invalid")
        after = _load(request.after, request.after_hosts, "comparison_after_invalid")
        confirmed = request.confirm_same_cluster and not (before.cluster_id and after.cluster_id)
        cluster_mapping = (
            (before.cluster_id or after.cluster_id or request.output.run_id) if confirmed else None
        )
        policy_contracts: tuple[PolicyContract, ...] = ()
        if check := request.policy_check:
            queue = NodeId(check.vhost, check.queue_name, NodeKind.QUEUE)
            policy_contracts = (build_policy_contract(queue, check.conditions),)
        try:
            comparison = compare_captures(
                before,
                after,
                cluster_id=cluster_mapping,
                routing_contracts=_contracts(request.expectation),
                policy_contracts=policy_contracts,
                quorum_resilience=_quorum_request(request.quorum_resilience),
                permission_operations=(
                    build_permission_batch(request.permission_example)
                    if request.permission_example is not None
                    else None
                ),
                publication_reachability=(
                    build_permission_batch(request.publication_example)
                    if request.publication_example is not None
                    else None
                ),
            )
        except TopologyAnalysisError as exc:
            code = _IDENTITY_ERRORS.get(str(exc))
            if code is None:
                raise
            raise _ComparisonRejected(code) from None
        captured_password_hashes = frozenset(
            user.password_hash
            for auditor in (before, after)
            for user in auditor.definitions.users
            if user.password_hash
        )
        publish_worker_result(
            _encode(
                comparison, confirmed=confirmed, captured_password_hashes=captured_password_hashes
            ),
            request.output,
            connection,
        )
    except _ComparisonRejected as exc:
        connection.send(("validation", str(exc)))
    except OSError, EOFError:
        return
    except Exception:
        connection.send(("failure",))
    finally:
        connection.close()
