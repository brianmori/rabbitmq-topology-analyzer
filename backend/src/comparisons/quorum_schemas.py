"""Inputs and allowlisted evidence for private quorum comparisons."""

from enum import StrEnum
from typing import Literal, Self

from pydantic import ConfigDict, model_validator

from core.capture_text import capture_display_policy
from core.schemas import CamelModel
from quorum.schemas import BrokerNode, DomainName, QuorumDomainAssignment, QuorumImpact

_display = capture_display_policy(frozenset())


class QuorumComparisonInput(CamelModel):
    """Independent exact assignments with at most one shared loss scenario."""

    model_config = ConfigDict(extra="forbid")

    before_failure_domains: tuple[QuorumDomainAssignment, ...] = ()
    after_failure_domains: tuple[QuorumDomainAssignment, ...] = ()
    failed_nodes: tuple[BrokerNode, ...] = ()
    failed_domains: tuple[DomainName, ...] = ()

    @model_validator(mode="after")
    def validate_exact_names(self) -> Self:
        """Accept names verbatim and prevent silent duplicate assignment overrides."""
        for assignments in (self.before_failure_domains, self.after_failure_domains):
            if len({entry.broker for entry in assignments}) != len(assignments):
                raise ValueError("Duplicate broker assignment")
            for entry in assignments:
                self._validate_names((entry.broker, entry.domain))
        self._validate_names(self.failed_nodes)
        self._validate_names(self.failed_domains)
        return self

    @staticmethod
    def _validate_names(names: tuple[str, ...]) -> None:
        if any(not name.strip() or _display(name) is None for name in names):
            raise ValueError("Invalid broker or domain name")


class QuorumEvidenceField(StrEnum):
    """Closed field labels used by the SDK's placement and scenario comparisons."""

    MEMBERS = "members"
    ONLINE_MEMBERS = "online_members"
    LEADER = "leader"
    REQUIRED_MAJORITY = "required_majority"
    OBSERVED_FAILURE_MARGIN = "observed_failure_margin"
    AFFECTED = "affected"
    LEADER_FAILED = "leader_failed"
    FAILED_MEMBERS = "failed_members"
    UNMAPPED_MEMBERS = "unmapped_members"
    MEMBER_MAJORITY_AFTER_FAILURE = "member_majority_after_failure"
    OBSERVED_ONLINE_MAJORITY_AFTER_FAILURE = "observed_online_majority_after_failure"
    OBSERVED_FAILURE_MARGIN_AFTER_FAILURE = "observed_failure_margin_after_failure"


class QuorumFieldChanges(CamelModel):
    """Independent SDK classifications for the fields of one row."""

    changed: tuple[QuorumEvidenceField, ...]
    gained: tuple[QuorumEvidenceField, ...]
    lost: tuple[QuorumEvidenceField, ...]
    unavailable: tuple[QuorumEvidenceField, ...]


class QuorumComparisonQueue(CamelModel):
    """Vhost-qualified display identity, with no workbench graph reference."""

    vhost: str | None
    name: str | None


class QuorumPlacementSide(CamelModel):
    """Allowlisted captured placement and SDK baseline evidence."""

    members: tuple[str | None, ...] | None
    online_members: tuple[str | None, ...] | None
    leader: str | None
    leader_omitted: bool
    required_majority: int | None
    observed_failure_margin: int | None


class QuorumDeclarationChange(CamelModel):
    """A confirmed SDK declaration change, even when display text is withheld."""

    kind: Literal["added", "removed", "type_changed"]
    before_type: str | None
    after_type: str | None


class QuorumPlacementRow(CamelModel):
    """One changed or incomplete SDK placement comparison."""

    type: Literal["quorum_placement"] = "quorum_placement"
    queue: QuorumComparisonQueue
    before: QuorumPlacementSide | None
    after: QuorumPlacementSide | None
    members_joined: tuple[str | None, ...] | None
    members_left: tuple[str | None, ...] | None
    fields: QuorumFieldChanges
    declaration: QuorumDeclarationChange | None


class QuorumDomainRow(CamelModel):
    """One SDK-reported broker assignment difference."""

    type: Literal["quorum_domain"] = "quorum_domain"
    broker: str | None
    before: str | None
    after: str | None
    before_omitted: bool
    after_omitted: bool


class QuorumScenarioSide(QuorumImpact):
    """One side of the shared hypothetical scenario."""

    affected: bool | None


class QuorumScenarioRow(CamelModel):
    """One changed or incomplete SDK scenario comparison."""

    type: Literal["quorum_scenario"] = "quorum_scenario"
    queue: QuorumComparisonQueue
    before: QuorumScenarioSide | None
    after: QuorumScenarioSide | None
    fields: QuorumFieldChanges
    member_majority_lost: bool
    observed_online_majority_lost: bool
