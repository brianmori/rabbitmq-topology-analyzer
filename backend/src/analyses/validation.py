"""Validation shared by manifest and multipart capture inputs."""

import re
from typing import TYPE_CHECKING

from pydantic import BaseModel, ConfigDict, Field, field_validator

from core.capture_text import capture_display_policy

if TYPE_CHECKING:
    from collections.abc import Collection

    from core.capture_text import CaptureHashFingerprints

_ANALYSIS_ID_PATTERN = re.compile(r"[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?\Z")
_MAX_LABEL_LENGTH = 120
_MAX_PLACEMENT_TAG_KEY_LENGTH = 120


class InvalidQuorumPlacementDefault(ValueError):
    """The supplied broker default cannot be used as safe capture evidence."""


class QuorumPlacementDefaultInput(BaseModel):
    """Captured broker default, including an explicit unset value."""

    model_config = ConfigDict(extra="forbid", strict=True)
    tag_key: str | None = Field(
        alias="tagKey", max_length=_MAX_PLACEMENT_TAG_KEY_LENGTH, repr=False
    )

    @field_validator("tag_key")
    @classmethod
    def validate_tag_key(cls, value: str | None) -> str | None:
        """Validate displayable text without normalizing the exact SDK key."""
        if value is not None and (not value.strip() or capture_display_policy()(value) is None):
            raise InvalidQuorumPlacementDefault("Use a nonblank displayable tag key.")
        return value

    def check_captured_hashes(self, fingerprints: CaptureHashFingerprints) -> None:
        """Reject capture-specific secrets before publishing a snapshot."""
        if (
            self.tag_key is not None
            and capture_display_policy(fingerprints=fingerprints)(self.tag_key) is None
        ):
            raise InvalidQuorumPlacementDefault("Use a displayable tag key.")


def unique_json_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """Reject duplicate JSON keys before a model can see only the final value."""
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON field.")
        result[key] = value
    return result


def validate_analysis_id(value: str) -> str:
    """Require the approved lowercase ASCII analysis slug."""
    if _ANALYSIS_ID_PATTERN.fullmatch(value) is None:
        raise ValueError("analysis_id must be a lowercase ASCII slug of 1 to 64 characters")
    return value


def normalize_label(value: str) -> str:
    """Trim and validate a human-readable analysis label."""
    normalized = value.strip()
    if not 1 <= len(normalized) <= _MAX_LABEL_LENGTH:
        raise ValueError("label must contain 1 to 120 characters after trimming")
    return normalized


def normalize_in_cluster_amqp_hosts(values: Collection[str]) -> tuple[str, ...]:
    """Normalize, deduplicate, and order local AMQP host evidence."""
    normalized = {value.strip().casefold() for value in values}
    if "" in normalized:
        raise ValueError("in-cluster AMQP hosts must not be empty")
    return tuple(sorted(normalized))
