"""Project SDK queue configuration evidence for inventory and comparison."""

import re
from typing import TYPE_CHECKING

from rabbitmq_management_sdk.topology import StreamInitialOffset, StreamSegmentSize

from topology.schemas import (
    QueueLimitEvidence,
    QueueLimitSetting,
    QueueOverflowMode,
    StreamCreationSetting,
)

if TYPE_CHECKING:
    from rabbitmq_management_sdk.topology import ConfigurationEvidence, ConfigurationValue

    from core.capture_text import CaptureDisplay


_CAPTURED_STREAM_AGE = re.compile(r"[0-9]{1,4300}[YMDhms]")
_DEAD_LETTER_KEYS = frozenset(
    {"dead-letter-exchange", "x-dead-letter-exchange", "dead_letter_exchange"}
)
_PLACEMENT_TAG_KEYS = frozenset(
    {"member-placement-tag", "x-member-placement-tag", "quorum_queue_member_placement_tag"}
)
_RETRY_TYPES = ("disabled", "all", "failed", "returned")
_DEAD_LETTER_STRATEGIES = ("at-most-once", "at-least-once")
_DELIVERY_COUNT_BASES = ("acquired", "failed")
_SETTING_TOKENS: dict[str, tuple[str, ...]] = {
    "overflow": tuple(QueueOverflowMode),
    "delivery_count_basis": _DELIVERY_COUNT_BASES,
    "delayed_retry_type": _RETRY_TYPES,
    "effective_dead_letter_strategy": (*_DEAD_LETTER_STRATEGIES, "disabled"),
}
_QUORUM_DELIVERY_TEXT: dict[str, tuple[str, ...]] = {
    "delivery_count_basis": _DELIVERY_COUNT_BASES,
    "delayed-retry-type": _RETRY_TYPES,
    "x-delayed-retry-type": _RETRY_TYPES,
    "retry_without_positive_minimum": ("disabled",),
    "dead-letter-strategy": _DEAD_LETTER_STRATEGIES,
    "x-dead-letter-strategy": _DEAD_LETTER_STRATEGIES,
    "no_dead_letter_exchange": ("disabled",),
    "at_least_once_fallback": ("at-most-once",),
    "unsupported_quorum_overflow_fallback": ("drop-head",),
}


def display_exchange_name(value: str) -> str | None:
    """Expose a RabbitMQ exchange name while excluding URI-shaped text."""
    return None if "://" in value else value


def display_queue_setting_token(name: str, value: str) -> str | None:
    """Expose only the closed tokens of a named effective queue setting."""
    return value if value in _SETTING_TOKENS.get(name, ()) else None


def _evidence_value(
    item: ConfigurationEvidence, *, exchange_name: bool, quorum_delivery: bool
) -> str | None:
    value = item.value
    if value is None or (quorum_delivery and item.key in _DEAD_LETTER_KEYS):
        return None
    if isinstance(value, int):
        return str(value)
    if exchange_name and item.key in _DEAD_LETTER_KEYS:
        return display_exchange_name(value)
    if item.key in {"max-age", "x-max-age"} and _CAPTURED_STREAM_AGE.fullmatch(value):
        return value
    if item.key in {"overflow", "x-overflow"}:
        return display_queue_setting_token("overflow", value)
    return value if quorum_delivery and value in _QUORUM_DELIVERY_TEXT.get(item.key, ()) else None


def _setting_evidence(
    item: ConfigurationEvidence,
    *,
    exchange_name: bool,
    placement_tag: bool,
    quorum_delivery: bool,
    display_text: CaptureDisplay | None,
) -> QueueLimitEvidence:
    if placement_tag:
        value = (
            item.value
            if display_text is not None
            and item.key in _PLACEMENT_TAG_KEYS
            and isinstance(item.value, str)
            else None
        )
    else:
        value = _evidence_value(item, exchange_name=exchange_name, quorum_delivery=quorum_delivery)
    policy_name = item.policy_name
    if display_text is not None:
        policy_name = display_text(policy_name)
        if isinstance(item.value, str):
            value = display_text(value)
    return QueueLimitEvidence(
        source=item.source,
        policy_name=policy_name,
        value=value,
        value_omitted=item.value is not None and value is None,
    )


def serialize_queue_setting[T: str](
    setting: ConfigurationValue[int] | ConfigurationValue[str],
    value: T | None,
    *,
    exchange_name: bool = False,
    placement_tag: bool = False,
    quorum_delivery: bool = False,
    display_text: CaptureDisplay | None = None,
) -> QueueLimitSetting[T]:
    """Preserve SDK state and uncertainties with allowlisted scalar evidence."""
    return QueueLimitSetting(
        status=setting.status,
        value=value,
        evidence=tuple(
            _setting_evidence(
                item,
                exchange_name=exchange_name,
                placement_tag=placement_tag,
                quorum_delivery=quorum_delivery,
                display_text=display_text,
            )
            for item in setting.evidence
        ),
        uncertainties=setting.uncertainties,
    )


def serialize_stream_creation_setting(
    setting: ConfigurationValue[int], display: CaptureDisplay
) -> StreamCreationSetting:
    """Project the SDK's applied state, captured inputs, and conflict decision."""
    if not isinstance(setting, (StreamInitialOffset, StreamSegmentSize)):
        # The SDK can return unsplit segment evidence for a topology without retained limits.
        setting = StreamSegmentSize(
            value=setting.value,
            status=setting.status,
            evidence=setting.evidence,
            uncertainties=setting.uncertainties,
        )

    def numeric(value: ConfigurationValue[int]) -> QueueLimitSetting[str]:
        return serialize_queue_setting(
            value, None if value.value is None else str(value.value), display_text=display
        )

    applied = numeric(setting)
    return StreamCreationSetting(
        status=applied.status,
        value=applied.value,
        evidence=applied.evidence,
        uncertainties=applied.uncertainties,
        declared_argument=numeric(setting.declared_argument),
        observed_argument=numeric(setting.observed_argument),
        arguments_conflict=setting.arguments_conflict,
    )
