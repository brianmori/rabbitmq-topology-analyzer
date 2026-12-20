"""Project SDK publication changes and evidence into the existing report pages."""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from comparisons.publication_schemas import PublicationChangeRow, PublicationComparison
from comparisons.schemas import CategorySummary, ComparisonCategory
from topology.publication_rows import (
    publication_issue,
    publication_resource,
    publication_summary,
    structural_destinations,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

    from rabbitmq_management_sdk.topology import (
        NodeId,
        PublicationReachabilityComparison,
        RoutingIssue,
    )

    from comparisons.publication_schemas import PublicationChange
    from comparisons.schemas import ComparisonRow
    from core.capture_text import CaptureDisplay
    from topology.publication_schemas import PublicationIssueRow


@dataclass(frozen=True, slots=True)
class PublicationReport:
    """Bounded summary and ordered streams for the retained comparison index."""

    summary: PublicationComparison
    groups: tuple[tuple[CategorySummary, Iterator[ComparisonRow]], ...]


def _issues(
    category: ComparisonCategory, issues: tuple[RoutingIssue, ...], display: CaptureDisplay
) -> tuple[CategorySummary, Iterator[PublicationIssueRow]]:
    return (
        CategorySummary(
            category=category, count=len(issues), indeterminate=False, before_gaps=(), after_gaps=()
        ),
        (publication_issue(row, display) for row in issues),
    )


def project_publication_report(
    results: tuple[PublicationReachabilityComparison, ...], display: CaptureDisplay
) -> PublicationReport | None:
    """Use the SDK's ordered rows and change collections without recomputing verdicts."""
    if not results:
        return None
    (result,) = results
    gained, lost, undetermined = result.gained, result.lost, result.undetermined
    changes: dict[NodeId, PublicationChange] = {
        **dict.fromkeys(gained, "gained"),
        **dict.fromkeys(lost, "lost"),
        **dict.fromkeys((row.queue for row in undetermined), "undetermined"),
    }
    before = structural_destinations(result.before)
    after = structural_destinations(result.after)
    groups: tuple[tuple[CategorySummary, Iterator[ComparisonRow]], ...] = (
        (
            CategorySummary(
                category=ComparisonCategory.PUBLICATION_QUEUES,
                count=len(result.queues),
                indeterminate=bool(undetermined),
                before_gaps=(),
                after_gaps=(),
            ),
            (
                PublicationChangeRow(
                    queue=publication_resource(row.queue, display),
                    before=row.before,
                    after=row.after,
                    before_structural=before.get(row.queue),
                    after_structural=after.get(row.queue),
                    change=changes.get(row.queue),
                )
                for row in result.queues
            ),
        ),
        _issues(ComparisonCategory.PUBLICATION_BEFORE_ISSUES, result.before.issues, display),
        _issues(ComparisonCategory.PUBLICATION_AFTER_ISSUES, result.after.issues, display),
    )
    return PublicationReport(
        summary=PublicationComparison(
            before=publication_summary(result.before, display),
            after=publication_summary(result.after, display),
            gained_count=len(gained),
            lost_count=len(lost),
            undetermined_count=len(undetermined),
        ),
        groups=groups,
    )
