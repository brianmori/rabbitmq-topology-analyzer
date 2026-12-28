"""Recognize sensitive capture text before constructing safe DTOs."""

import re
from hashlib import sha256
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable

type CaptureDisplay = Callable[[str | None], str | None]
type CaptureHashFingerprints = frozenset[tuple[int, bytes]]

_CREDENTIAL_TEXT = re.compile(
    r"://|(?:^|\b(?:proxy-)?authorization\s*:)\s*(?:basic|bearer)\s+|"
    r"\b(?:password|passwd|token|secret)\s*=|"
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
    re.IGNORECASE,
)
_PASSWORD_HASH_TEXT = re.compile(r"\$(?:argon2(?:id|i|d)|2[abxy]|pbkdf2-[\w-]+)\$")
_REDACTED = re.compile(r"\[redacted(?: [1-9][0-9]*)?\]", re.IGNORECASE)
_MAX_DISPLAY_LENGTH = 512


def is_sensitive_capture_text(text: str) -> bool:
    """Recognize common credential markers and URI-shaped capture text."""
    return _CREDENTIAL_TEXT.search(text) is not None


def is_sensitive_permission_text(text: str) -> bool:
    """Also recognize common encoded password hash formats in permission evidence."""
    return is_sensitive_capture_text(text) or _PASSWORD_HASH_TEXT.search(text) is not None


def capture_hash_fingerprints(hashes: Iterable[str]) -> CaptureHashFingerprints:
    """Retain only fingerprints for display redaction after the raw capture is gone."""
    return frozenset(
        (len(value), sha256(value.encode()).digest())
        for value in hashes
        if 0 < len(value) <= _MAX_DISPLAY_LENGTH and value.isprintable()
    )


def capture_display_policy(
    captured_password_hashes: frozenset[str] = frozenset(),
    *,
    fingerprints: CaptureHashFingerprints = frozenset(),
) -> CaptureDisplay:
    """Omit known hashes without scanning every captured user for each display field."""
    hash_lengths = {
        len(value) for value in captured_password_hashes if 0 < len(value) <= _MAX_DISPLAY_LENGTH
    }
    fingerprint_lengths = {length for length, _ in fingerprints}

    def contains_captured_hash(text: str) -> bool:
        return any(
            text[start : start + length] in captured_password_hashes
            for length in hash_lengths
            if length <= len(text)
            for start in range(len(text) - length + 1)
        ) or any(
            (length, sha256(text[start : start + length].encode()).digest()) in fingerprints
            for length in fingerprint_lengths
            if length <= len(text)
            for start in range(len(text) - length + 1)
        )

    def display(text: str | None) -> str | None:
        if text is None or text == "":
            return text
        if len(text) > _MAX_DISPLAY_LENGTH or not text.isprintable() or _REDACTED.fullmatch(text):
            return None
        normalized = text.replace(r"\/", "/").replace(r"\+", "+").replace(r"\=", "=")
        if (
            is_sensitive_permission_text(normalized.removeprefix("^"))
            or contains_captured_hash(text)
            or (normalized != text and contains_captured_hash(normalized))
        ):
            return None
        return text

    return display
