"""Project the SDK's private permission comparison into bounded report rows."""

import re
from collections import defaultdict
from dataclasses import dataclass
from itertools import chain
from typing import TYPE_CHECKING, Literal

from rabbitmq_management_sdk.topology import VhostPermission

from comparisons.schemas import (
    CandidatePattern,
    GrantCandidateRow,
    GrantChangeRow,
    GrantExposureCounts,
    GrantFieldChange,
    ManagementTagSummary,
    PermissionComparisonEvidence,
    PrincipalComparisonRow,
    SideGaps,
    StoredPrincipalDetailRow,
    StoredPrincipalRow,
    TagMembershipRow,
)
from core.capture_text import is_sensitive_permission_text

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Sequence

    from rabbitmq_management_sdk.topology import (
        CaptureComparison,
        ComparisonEvidence,
        ManagementTagChange,
        PermissionChange,
        PermissionComparison,
        PermissionExposureCounts,
        PermissionFieldChange,
        PermissionId,
        VhostTopicPermission,
    )

    from comparisons.schemas import GrantChangeKind, GrantSideStatus


type _Grant = VhostPermission | VhostTopicPermission
type _GrantChange = PermissionChange[VhostPermission] | PermissionChange[VhostTopicPermission]
type _ClassifiedGrant = tuple[GrantChangeKind, _GrantChange]
type _DisplayText = Callable[[str | None], str | None]

_REDACTED = re.compile(r"\[redacted(?: [1-9][0-9]*)?\]", re.IGNORECASE)
_MAX_DISPLAY_LENGTH = 512


def _display_policy(captured_password_hashes: frozenset[str]) -> _DisplayText:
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


def _gaps(evidence: ComparisonEvidence) -> SideGaps:
    return SideGaps(before_gaps=evidence.before, after_gaps=evidence.after)


def _counts(counts: PermissionExposureCounts) -> GrantExposureCounts:
    return GrantExposureCounts(
        ordinary_grants=counts.captured_ordinary_grant_count,
        topic_grants=counts.captured_topic_grant_count,
        ordinary_wildcards=counts.captured_ordinary_wildcard_count,
        topic_wildcards=counts.captured_topic_wildcard_count,
    )


def _group_grants(
    comparison: PermissionComparison[VhostPermission] | PermissionComparison[VhostTopicPermission],
) -> dict[str, list[_ClassifiedGrant]]:
    groups: tuple[tuple[GrantChangeKind, Sequence[_GrantChange]], ...] = (
        ("added", comparison.added),
        ("removed", comparison.removed),
        ("changed", comparison.changed),
        ("ambiguous", comparison.ambiguous),
    )
    grouped: dict[str, list[_ClassifiedGrant]] = defaultdict(list)
    for classification, rows in groups:
        for row in rows:
            grouped[row.identity.principal].append((classification, row))
    return grouped


def _side_status(grants: Sequence[_Grant] | None) -> GrantSideStatus:
    if grants is None:
        return "not_captured"
    if not grants:
        return "absent"
    return "conflicting" if len(grants) > 1 else "captured"


def _field(change: PermissionFieldChange, display: _DisplayText) -> GrantFieldChange:
    before, after = display(change.before), display(change.after)
    return GrantFieldChange(
        field=change.field,
        before=before,
        after=after,
        before_omitted=change.before is not None and before is None,
        after_omitted=change.after is not None and after is None,
        entered_wildcard=change.entered_wildcard,
        left_wildcard=change.left_wildcard,
    )


def _candidate_patterns(grant: _Grant, display: _DisplayText) -> tuple[CandidatePattern, ...]:
    common = (
        CandidatePattern(
            field="write", text=display(grant.write_pattern), is_wildcard=grant.write_is_wildcard
        ),
        CandidatePattern(
            field="read", text=display(grant.read_pattern), is_wildcard=grant.read_is_wildcard
        ),
    )
    if isinstance(grant, VhostPermission):
        return (
            CandidatePattern(
                field="configure",
                text=display(grant.configure_pattern),
                is_wildcard=grant.configure_is_wildcard,
            ),
            *common,
        )
    return common


def _candidates(row: _GrantChange, display: _DisplayText) -> Iterator[StoredPrincipalDetailRow]:
    sides: tuple[tuple[Literal["before", "after"], Sequence[_Grant] | None], ...] = (
        ("before", row.before),
        ("after", row.after),
    )
    for side, candidates in sides:
        for number, candidate in enumerate(candidates or (), start=1):
            yield StoredPrincipalDetailRow(
                row=GrantCandidateRow(
                    vhost=display(row.identity.vhost),
                    exchange=display(row.identity.exchange),
                    side=side,
                    candidate_number=number,
                    candidate_count=len(candidates or ()),
                    patterns=_candidate_patterns(candidate, display),
                )
            )


def _grant_rows(
    changes: Sequence[_ClassifiedGrant],
    fields: dict[PermissionId, list[PermissionFieldChange]],
    display: _DisplayText,
) -> Iterator[StoredPrincipalDetailRow]:
    for classification, row in changes:
        yield StoredPrincipalDetailRow(
            row=GrantChangeRow(
                vhost=display(row.identity.vhost),
                exchange=display(row.identity.exchange),
                change=classification,
                before_status=_side_status(row.before),
                after_status=_side_status(row.after),
                fields=tuple(_field(item, display) for item in fields.get(row.identity, ()))
                if classification != "ambiguous"
                else (),
            )
        )
        if classification == "ambiguous":
            yield from _candidates(row, display)


def _grant_row_count(changes: Sequence[_ClassifiedGrant]) -> int:
    return len(changes) + sum(
        len(row.before or ()) + len(row.after or ())
        for classification, row in changes
        if classification == "ambiguous"
    )


def _tag_rows(
    change: ManagementTagChange | None, display: _DisplayText
) -> tuple[ManagementTagSummary | None, int, Iterator[StoredPrincipalDetailRow]]:
    if change is None:
        return None, 0, iter(())
    added, removed = change.added, change.removed
    groups: tuple[
        tuple[Literal["added", "removed", "captured_before", "captured_after"], tuple[str, ...]],
        ...,
    ] = (
        (("added", added), ("removed", removed))
        if added is not None and removed is not None
        else (("captured_before", change.before or ()), ("captured_after", change.after or ()))
    )
    return (
        ManagementTagSummary(
            before_gaps=change.evidence.before,
            after_gaps=change.evidence.after,
            before_count=len(change.before) if change.before is not None else None,
            after_count=len(change.after) if change.after is not None else None,
            added_count=len(added) if added is not None else None,
            removed_count=len(removed) if removed is not None else None,
        ),
        sum(len(tags) for _, tags in groups),
        (
            StoredPrincipalDetailRow(row=TagMembershipRow(change=classification, name=display(tag)))
            for classification, tags in groups
            for tag in tags
        ),
    )


@dataclass(frozen=True, slots=True)
class PermissionRows:
    """Principal headers and a lazy detail segment in the same indexed report."""

    evidence: PermissionComparisonEvidence
    principals: tuple[StoredPrincipalRow, ...]
    detail_count: int
    details: Iterator[StoredPrincipalDetailRow]


def project_permission_rows(
    comparison: CaptureComparison, *, captured_password_hashes: frozenset[str]
) -> PermissionRows:
    """Use SDK identities and evidence without comparing pattern text in the application."""
    exposure = comparison.permission_exposure
    display = _display_policy(captured_password_hashes)
    ordinary_by_principal = _group_grants(comparison.permissions)
    topic_by_principal = _group_grants(comparison.topic_permissions)
    principals = []
    detail_groups: list[Iterator[StoredPrincipalDetailRow]] = []
    detail_offset = 0
    for index, item in enumerate(exposure.principals):
        ordinary = ordinary_by_principal.get(item.principal, [])
        topic = topic_by_principal.get(item.principal, [])
        fields: dict[PermissionId, list[PermissionFieldChange]] = defaultdict(list)
        for field in item.fields:
            fields[field.identity].append(field)
        ordinary_count, topic_count = _grant_row_count(ordinary), _grant_row_count(topic)
        tag_summary, tag_count, tag_details = _tag_rows(item.management_tags, display)
        principals.append(
            StoredPrincipalRow(
                detail_offset=detail_offset,
                row=PrincipalComparisonRow(
                    principal_index=index,
                    name=display(item.principal),
                    before=_counts(item.before),
                    after=_counts(item.after),
                    ordinary_row_count=ordinary_count,
                    topic_row_count=topic_count,
                    management_tags=tag_summary,
                    tag_row_count=tag_count,
                ),
            )
        )
        detail_groups.extend(
            (
                _grant_rows(ordinary, fields, display),
                _grant_rows(topic, fields, display),
                tag_details,
            )
        )
        detail_offset += ordinary_count + topic_count + tag_count

    return PermissionRows(
        evidence=PermissionComparisonEvidence(
            ordinary=_gaps(exposure.permissions_evidence),
            topic=_gaps(exposure.topic_permissions_evidence),
            users=_gaps(exposure.users_evidence),
        ),
        principals=tuple(principals),
        detail_count=detail_offset,
        details=chain.from_iterable(detail_groups),
    )
