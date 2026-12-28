"""Public SDK bridge for manifest-backed static capture loading."""

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, TypedDict

from rabbitmq_management_sdk import ClusterAuditor, TopologyError
from rabbitmq_management_sdk.topology import QuorumPlacementDefault

from analyses.validation import InvalidQuorumPlacementDefault
from core.capture_text import capture_hash_fingerprints

if TYPE_CHECKING:
    from pathlib import Path

    from rabbitmq_management_sdk.topology import ClusterTopology

    from analyses.validation import QuorumPlacementDefaultInput
    from core.capture_text import CaptureHashFingerprints


class StaticAnalysisLoadError(Exception):
    """Raised when the SDK rejects a configured static capture."""


class _PlacementDefaultArgument(TypedDict, total=False):
    quorum_placement_default: QuorumPlacementDefault


def placement_default_argument(
    evidence: QuorumPlacementDefaultInput | None,
) -> _PlacementDefaultArgument:
    """Supply a public SDK value only when the broker setting was captured."""
    if evidence is None:
        return {}
    default = QuorumPlacementDefault(evidence.tag_key)
    if default.tag_key != evidence.tag_key:
        raise InvalidQuorumPlacementDefault("Use a displayable tag key.")
    return {"quorum_placement_default": default}


@dataclass(frozen=True, slots=True)
class LoadedStaticAnalysis:
    """Safe SDK output retained by the application snapshot."""

    topology: ClusterTopology
    vhost_count: int
    cluster_tags: dict[str, str]
    capture_hash_fingerprints: CaptureHashFingerprints = field(default=frozenset(), repr=False)


def load_static_capture(
    definitions_path: Path,
    *,
    queues_path: Path | None,
    exchanges_path: Path | None,
    in_cluster_amqp_hosts: tuple[str, ...],
    cluster_label: str,
    quorum_placement_default: QuorumPlacementDefaultInput | None = None,
) -> LoadedStaticAnalysis:
    """Build one topology exclusively through the SDK's public facade."""
    try:
        auditor = ClusterAuditor.from_files(
            definitions_path=definitions_path,
            queues_path=queues_path,
            exchanges_path=exchanges_path,
            in_cluster_amqp_hosts=in_cluster_amqp_hosts,
            cluster_label=cluster_label,
            **placement_default_argument(quorum_placement_default),
        )
    except TopologyError as exc:
        raise StaticAnalysisLoadError("The SDK rejected a configured static capture.") from exc

    fingerprints = capture_hash_fingerprints(
        user.password_hash for user in auditor.definitions.users
    )
    if quorum_placement_default is not None:
        quorum_placement_default.check_captured_hashes(fingerprints)
    return LoadedStaticAnalysis(
        topology=auditor.topology,
        vhost_count=len(auditor.definitions.vhosts),
        cluster_tags=dict(auditor.definitions.cluster_tags or {}),
        capture_hash_fingerprints=fingerprints,
    )
