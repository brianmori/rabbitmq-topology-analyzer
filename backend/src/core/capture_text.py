"""Recognize sensitive capture text before constructing safe DTOs."""

import re

_CREDENTIAL_TEXT = re.compile(
    r"://|^\s*(?:basic|bearer)\s+|\b(?:password|passwd|token|secret)\s*=|"
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
    re.IGNORECASE,
)
_PASSWORD_HASH_TEXT = re.compile(r"\$(?:argon2(?:id|i|d)|2[abxy]|pbkdf2-[\w-]+)\$")


def is_sensitive_capture_text(text: str) -> bool:
    """Recognize common credential markers and URI-shaped capture text."""
    return _CREDENTIAL_TEXT.search(text) is not None


def is_sensitive_permission_text(text: str) -> bool:
    """Also recognize common encoded password hash formats in permission evidence."""
    return is_sensitive_capture_text(text) or _PASSWORD_HASH_TEXT.search(text) is not None
