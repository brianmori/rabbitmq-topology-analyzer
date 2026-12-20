"""Recognize sensitive capture text before constructing safe DTOs."""

import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

type CaptureDisplay = Callable[[str | None], str | None]

_CREDENTIAL_TEXT = re.compile(
    r"://|^\s*(?:basic|bearer)\s+|\b(?:password|passwd|token|secret)\s*=|"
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


def capture_display_policy(captured_password_hashes: frozenset[str]) -> CaptureDisplay:
    """Omit known hashes without scanning every captured user for each display field."""
    hash_lengths = {
        len(value) for value in captured_password_hashes if 0 < len(value) <= _MAX_DISPLAY_LENGTH
    }

    def contains_captured_hash(text: str) -> bool:
        return any(
            text[start : start + length] in captured_password_hashes
            for length in hash_lengths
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
