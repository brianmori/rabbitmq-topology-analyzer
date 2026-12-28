"""Construction of immutable application snapshots and revision identities."""

import hashlib
import json
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Protocol

from core.state import AnalysisSnapshot, AnalysisSource, CaptureCompleteness

if TYPE_CHECKING:
    from collections.abc import Mapping
    from pathlib import Path

    from rabbitmq_management_sdk.topology import ClusterTopology

    from analyses.validation import QuorumPlacementDefaultInput
    from core.capture_text import CaptureHashFingerprints

# SDK 0.10.0 can change permission and quorum verdicts for identical captures.
_SNAPSHOT_CONTRACT_VERSION = "rabbitmq-topology-analyzer-snapshot-v4"
_HASH_CHUNK_BYTES = 1024 * 1024


class _DigestWriter(Protocol):
    """Small structural type shared by hashlib digest implementations."""

    def update(self, data: bytes) -> None:
        """Add bytes to the digest."""


@dataclass(frozen=True, slots=True)
class SnapshotMetadata:
    """Application metadata supplied alongside one normalized SDK topology."""

    analysis_id: str
    source: AnalysisSource
    label: str
    capture_completeness: CaptureCompleteness
    snapshot_revision: str
    cluster_tags: Mapping[str, str]
    in_cluster_amqp_hosts: tuple[str, ...]
    vhost_count: int
    description: str | None = None
    owner_contact: str | None = None
    capture_hash_fingerprints: CaptureHashFingerprints = field(default=frozenset(), repr=False)


def compute_snapshot_revision(
    *,
    definitions_bytes: bytes,
    queues_bytes: bytes | None,
    exchanges_bytes: bytes | None,
    in_cluster_amqp_hosts: tuple[str, ...],
    quorum_placement_default: QuorumPlacementDefaultInput | None = None,
) -> str:
    """Hash every effective topology input with explicit role boundaries."""
    digest = hashlib.sha256()
    inputs = (
        ("contract", _SNAPSHOT_CONTRACT_VERSION.encode()),
        ("definitions", definitions_bytes),
        ("queues", queues_bytes),
        ("exchanges", exchanges_bytes),
        (
            "in_cluster_amqp_hosts",
            json.dumps(in_cluster_amqp_hosts, ensure_ascii=False, separators=(",", ":")).encode(),
        ),
    )
    for role, value in inputs:
        _update_input(digest, role, value)
    _update_placement_default(digest, quorum_placement_default)
    return f"sha256:{digest.hexdigest()}"


def _update_input_header(digest: _DigestWriter, role: str, size: int | None) -> None:
    encoded_role = role.encode()
    digest.update(len(encoded_role).to_bytes(4, "big"))
    digest.update(encoded_role)
    if size is None:
        digest.update(b"\x00")
    else:
        digest.update(b"\x01")
        digest.update(size.to_bytes(8, "big"))


def _update_input(digest: _DigestWriter, role: str, value: bytes | None) -> None:
    _update_input_header(digest, role, len(value) if value is not None else None)
    if value is not None:
        digest.update(value)


def _update_file_input(digest: _DigestWriter, role: str, path: Path | None) -> None:
    _update_input_header(digest, role, path.stat().st_size if path is not None else None)
    if path is not None:
        with path.open("rb") as input_file:
            while chunk := input_file.read(_HASH_CHUNK_BYTES):
                digest.update(chunk)


def _update_placement_default(
    digest: _DigestWriter, evidence: QuorumPlacementDefaultInput | None
) -> None:
    # Ending after hosts preserves the existing revision for absent evidence.
    # A supplied role contains JSON null or the exact JSON string key.
    if evidence is not None:
        value = json.dumps(evidence.tag_key, ensure_ascii=False).encode()
        _update_input(digest, "quorum_placement_default", value)


def compute_snapshot_revision_from_files(
    *,
    definitions_path: Path,
    queues_path: Path | None,
    exchanges_path: Path | None,
    in_cluster_amqp_hosts: tuple[str, ...],
    quorum_placement_default: QuorumPlacementDefaultInput | None = None,
) -> str:
    """Hash staged capture files without loading complete inputs into memory."""
    digest = hashlib.sha256()
    _update_input(digest, "contract", _SNAPSHOT_CONTRACT_VERSION.encode())
    _update_file_input(digest, "definitions", definitions_path)
    _update_file_input(digest, "queues", queues_path)
    _update_file_input(digest, "exchanges", exchanges_path)
    _update_input(
        digest,
        "in_cluster_amqp_hosts",
        json.dumps(in_cluster_amqp_hosts, ensure_ascii=False, separators=(",", ":")).encode(),
    )
    _update_placement_default(digest, quorum_placement_default)
    return f"sha256:{digest.hexdigest()}"


def create_analysis_snapshot(
    topology: ClusterTopology,
    metadata: SnapshotMetadata,
) -> AnalysisSnapshot:
    """Create one timestamped application-owned snapshot record."""
    return AnalysisSnapshot(
        topology=topology,
        analysis_id=metadata.analysis_id,
        source=metadata.source,
        label=metadata.label,
        capture_completeness=metadata.capture_completeness,
        snapshot_revision=metadata.snapshot_revision,
        loaded_at=datetime.now(UTC),
        cluster_name=topology.cluster_name,
        cluster_tags=metadata.cluster_tags,
        in_cluster_amqp_hosts=metadata.in_cluster_amqp_hosts,
        vhost_count=metadata.vhost_count,
        description=metadata.description,
        owner_contact=metadata.owner_contact,
        capture_hash_fingerprints=metadata.capture_hash_fingerprints,
    )
