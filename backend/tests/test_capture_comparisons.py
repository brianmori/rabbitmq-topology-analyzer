import asyncio
import json
import time
from base64 import b64encode
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

import comparisons.router as comparison_routes
from core.security import AppRole, AuthMode, Principal, get_principal
from core.session import OwnerContext
from definitions.config import configure_capture_uploads
from jobs.runtime import get_job_scheduler
from main import app

if TYPE_CHECKING:
    from collections.abc import Iterator
    from multiprocessing.connection import Connection

    from starlette.types import Message, Scope

    from comparisons.sdk_bridge import ComparisonRequest


_API = "/api/capture-comparisons"
_FIXTURES = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
_ROUTING = {
    "originVhost": "/",
    "originExchange": "publish",
    "routingKey": None,
    "expectation": "reaches_all",
    "queues": [{"vhost": "/", "name": "B"}],
}
_DEFAULT_DLX = {"kind": "dead_letter_exchange_is", "exchangeName": ""}
_REGULAR_SHARED = {"kind": "selects_policy", "policyKind": "regular", "policyName": "shared"}
_OPERATOR_SHARED = {**_REGULAR_SHARED, "policyKind": "operator"}


@pytest.fixture
def test_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    monkeypatch.setenv("RABBITMQ_AUTH_MODE", "none")
    with TestClient(app) as client:
        yield client


@pytest.fixture
def staged_dirs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    paths: list[Path] = []

    def temporary_dir(*, prefix: str) -> TemporaryDirectory[str]:
        directory = TemporaryDirectory(prefix=prefix, dir=tmp_path)
        paths.append(Path(directory.name))
        return directory

    monkeypatch.setattr(comparison_routes, "TemporaryDirectory", temporary_dir)
    return paths


def _definitions(name: str = "routing-fanout") -> dict:
    return json.loads((_FIXTURES / f"{name}.definitions.json").read_text())


def _part(value: object) -> tuple[str, bytes, str]:
    return "test.json", json.dumps(value).encode(), "application/json"


def _files(before: object, after: object) -> dict[str, tuple[str, bytes, str]]:
    return {"before_definitions_file": _part(before), "after_definitions_file": _part(after)}


def _headers() -> dict[str, str]:
    return {"X-Session-Token": str(uuid4())}


_STREAM_GROUPS = (
    "stream_evidence_changed",
    "stream_evidence_conflicts",
    "stream_evidence_unavailable",
)
_STREAM_OFFSET = "x-stream-initial-offset"


def _stream_capture() -> tuple[dict, list[dict]]:
    definitions = _definitions("stream-initial-offset")
    definitions["queues"] = [
        row
        for row in definitions["queues"]
        if row["name"] == "events-archive" and row["vhost"] == "/payments"
    ]
    observations = json.loads((_FIXTURES / "stream-initial-offset.queues.json").read_bytes())
    return definitions, [
        row
        for row in observations
        if row["name"] == "events-archive" and row["vhost"] == "/payments"
    ]


def _stream_files(
    before: dict, after: dict, observed_before: list[dict] | None, observed_after: list[dict] | None
) -> dict:
    files = _files(before, after)
    exchanges = (_FIXTURES / "queue-limits.exchanges.json").read_bytes()
    for side, observations in (("before", observed_before), ("after", observed_after)):
        if observations is not None:
            files[f"{side}_queues_file"] = _part(observations)
            files[f"{side}_exchanges_file"] = ("exchanges.json", exchanges, "application/json")
    return files


@pytest.mark.parametrize(
    ("observed_before", "observed_after", "counts", "after_status"),
    [
        (0, 42, (1, 1, 0), "known"),
        (42, 42, (0, 1, 0), "known"),
        (0, None, (1, 1, 1), "unknown"),
        (0, "omitted", (1, 0, 0), "unset"),
        (0, "unobserved", (2, 0, 2), "unknown"),
    ],
)
def test_stream_comparison_pages_exact_overlapping_sdk_memberships(
    test_app: TestClient,
    observed_before: int,
    observed_after: int | str | None,
    counts: tuple[int, int, int],
    after_status: str,
) -> None:
    before, before_queues = _stream_capture()
    after, after_queues = _stream_capture()
    before_queues[0]["arguments"][_STREAM_OFFSET] = observed_before
    if observed_after == "omitted":
        del after_queues[0]["arguments"][_STREAM_OFFSET]
    elif observed_after != "unobserved":
        after_queues[0]["arguments"][_STREAM_OFFSET] = observed_after
    files = _stream_files(
        before, after, before_queues, None if observed_after == "unobserved" else after_queues
    )
    owner = _headers()
    response = test_app.post(_API, headers=owner, files=files)
    assert response.status_code == 201, response.text
    report = response.json()
    summaries = {entry["category"]: entry for entry in report["categories"]}
    assert summaries["effective_queue_settings"]["count"] == 0
    path = f"{_API}/{report['comparisonId']}/changes"
    for category, count in zip(_STREAM_GROUPS, counts, strict=True):
        assert summaries[category] == {
            "category": category,
            "count": count,
            "indeterminate": bool(counts[1] or counts[2]),
            "beforeGaps": [],
            "afterGaps": [],
        }
        page = test_app.get(path, params={"category": category}, headers=owner)
        assert page.status_code == 200, page.text
        assert page.json()["total"] == count
        items = page.json()["items"]
        assert len(items) == count
        if not count:
            continue
        row = items[0]
        assert row["type"] == "stream_evidence"
        assert row["queue"] == {"name": "events-archive", "vhost": "/payments"}
        assert row["setting"] == "stream_initial_offset"
        assert row["before"]["observedArgument"]["value"] == str(observed_before)
        for side in (row["before"], row["after"]):
            assert side["declaredArgument"]["value"] == "0"
            assert side["status"] == "unknown" and side["value"] is None
            assert "stream_creation_configuration_not_captured" in side["uncertainties"]
        right = row["after"]
        assert right["argumentsConflict"] is (observed_after in (42, None))
        argument = right["observedArgument"]
        assert argument["status"] == after_status
        assert argument["value"] == (
            str(observed_after) if isinstance(observed_after, int) else None
        )
        if observed_after is None:
            assert argument["uncertainties"] == ["captured_null"]
            assert argument["evidence"] == [
                {
                    "source": "observed_queue_argument",
                    "policyName": None,
                    "value": None,
                    "valueOmitted": False,
                }
            ]
        elif observed_after == "omitted":
            assert argument["evidence"] == argument["uncertainties"] == []
        elif observed_after == "unobserved":
            assert argument["uncertainties"] == ["observations_not_captured"]
            assert items[1]["setting"] == "stream_max_segment_size_bytes"
            assert items[1]["after"]["observedArgument"]["uncertainties"] == [
                "observations_not_captured"
            ]


def test_empty_stream_comparison_keeps_capture_gaps(test_app: TestClient) -> None:
    before, observations = _stream_capture()
    after = _definitions("stream-initial-offset")
    del after["queues"]
    owner = _headers()
    response = test_app.post(
        _API, headers=owner, files=_stream_files(before, after, observations, None)
    )
    assert response.status_code == 201, response.text
    summary = response.json()
    assert [
        category for category in summary["categories"] if category["category"] in _STREAM_GROUPS
    ] == [
        {
            "category": category,
            "count": 0,
            "indeterminate": True,
            "beforeGaps": [],
            "afterGaps": ["queues_not_captured"],
        }
        for category in _STREAM_GROUPS
    ]
    for category in _STREAM_GROUPS:
        page = test_app.get(
            f"{_API}/{summary['comparisonId']}/changes",
            params={"category": category},
            headers=owner,
        )
        assert page.status_code == 200, page.text
        assert page.json()["items"] == [] and page.json()["total"] == 0


@pytest.mark.parametrize("malformed", [False, True])
def test_stream_comparison_redacts_policy_text_and_keeps_other_sources(
    test_app: TestClient, malformed: bool, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    before, before_queues = _stream_capture()
    after, after_queues = _stream_capture()
    key = "stream-max-segment-size-bytes"
    private_hash = "synthetic-stream-policy-hash"
    private_uri = "amqp://fixture:private-segment@invalid.example"
    marker = "private-stream-policy-map"
    after["users"] = [
        {
            "name": "fixture",
            "password_hash": private_hash,
            "hashing_algorithm": "rabbit_password_hashing_sha256",
            "tags": [],
        }
    ]
    for definitions, observations, name, effective in (
        (before, before_queues, f"segment-{private_hash}", 8192),
        (after, after_queues, "current-segment-size", 16384),
    ):
        definitions["policies"] = [
            {
                "name": name,
                "vhost": "/payments",
                "pattern": "^events-archive$",
                "apply-to": "streams",
                "priority": 1,
                "definition": {
                    key: private_uri if malformed and definitions is after else effective,
                    marker: "withheld",
                },
            }
        ]
        observations[0]["policy"] = name
        observations[0]["effective_policy_definition"] = {key: effective}
        observations[0]["arguments"][_STREAM_OFFSET] = 0
    after["queues"][0]["arguments"].update(
        {"x-max-age": "3h", "x-max-length-bytes": 9007199254740995}
    )
    owner = _headers()
    response = test_app.post(
        _API, headers=owner, files=_stream_files(before, after, before_queues, after_queues)
    )
    assert response.status_code == 201, response.text
    report = response.json()
    path = f"{_API}/{report['comparisonId']}/changes"
    for index, category in enumerate(_STREAM_GROUPS):
        page = test_app.get(path, params={"category": category}, headers=owner)
        assert page.status_code == 200, page.text
        assert page.json()["total"] == int(index == 0 or malformed)
        if not page.json()["items"]:
            continue
        (row,) = page.json()["items"]
        assert row["setting"] == "stream_max_segment_size_bytes"
        assert row["before"]["status"] == row["after"]["status"] == "unknown"
        assert row["before"]["argumentsConflict"] is row["after"]["argumentsConflict"] is False
        for side in (row["before"], row["after"]):
            assert (
                side["declaredArgument"]["value"] == side["observedArgument"]["value"] == "1048576"
            )
        assert [
            (entry["source"], entry["value"], entry["policyName"])
            for entry in row["before"]["evidence"]
        ] == [
            ("effective_policy", "8192", None),
            ("observed_queue_argument", "1048576", None),
            ("queue_argument", "1048576", None),
            ("regular_policy", "8192", None),
        ]
        assert row["after"]["evidence"][0]["value"] == "16384"
        if malformed:
            assert "invalid_value" in row["after"]["uncertainties"]
        else:
            assert row["after"]["evidence"][-1]["policyName"] == "current-segment-size"
    retention = test_app.get(path, params={"category": "effective_queue_settings"}, headers=owner)
    assert retention.status_code == 200, retention.text
    assert [(row["setting"], row["after"]["value"]) for row in retention.json()["items"]] == [
        ("stream_max_age_ms", "10800000"),
        ("stream_max_length_bytes", "9007199254740995"),
    ]
    policies = test_app.get(path, params={"category": "regular_policies"}, headers=owner)
    assert policies.status_code == 200, policies.text
    assert [(row["change"], row["vhost"], row["name"]) for row in policies.json()["items"]] == [
        ("added", "/payments", "current-segment-size"),
        ("removed", "/payments", None),
    ]
    (retained,) = (tmp_path / "results").glob("*.json")
    data = retained.read_bytes()
    for private in (private_hash, private_uri, marker):
        assert private.encode() not in data and private not in caplog.text


def test_stream_comparison_pages_same_named_queues_in_sdk_order_and_is_private(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    definitions, observations = _stream_capture()
    template = definitions["queues"][0]
    observed = observations[0]
    identities = [("/ops", f"events-{number:02}") for number in range(19)]
    identities += [("/ops", "events-archive"), ("/payments", "events-archive")]
    definitions["queues"] = [
        {**template, "name": name, "vhost": vhost} for vhost, name in reversed(identities)
    ]
    before = [
        {
            **observed,
            "name": name,
            "vhost": vhost,
            "arguments": {**observed["arguments"], _STREAM_OFFSET: 0},
        }
        for vhost, name in reversed(identities)
    ]
    after = [{**row, "arguments": {**row["arguments"], _STREAM_OFFSET: 42}} for row in before]
    after[0]["arguments"][_STREAM_OFFSET] = 4611686018427387903
    files = _stream_files(definitions, definitions, before, after)
    owner = _headers()
    response = test_app.post(_API, headers=owner, files=files)
    assert response.status_code == 201, response.text
    path = f"{_API}/{response.json()['comparisonId']}/changes"
    for category in _STREAM_GROUPS[:2]:
        page = test_app.get(path, params={"category": category}, headers=owner)
        assert page.status_code == 200, page.text
        assert page.json()["total"] == 21
        assert [
            (row["queue"]["vhost"], row["queue"]["name"]) for row in page.json()["items"]
        ] == identities[:20]
        last = test_app.get(path, params={"category": category, "offset": 20}, headers=owner)
        assert last.status_code == 200, last.text
        (row,) = last.json()["items"]
        assert row["queue"] == {"vhost": "/payments", "name": "events-archive"}
        assert row["after"]["observedArgument"]["value"] == "4611686018427387903"

    query = {"category": _STREAM_GROUPS[0]}
    assert test_app.get(path, params=query, headers=_headers()).status_code == 404
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    assert test_app.get(path, params=query, headers=owner).status_code == 403
    assert test_app.post(_API, headers=owner, files=files).status_code == 403


def _with_policy_observations(before: dict, after: dict) -> dict:
    files = _files(before, after)
    for side in ("before", "after"):
        for role in ("queues", "exchanges"):
            data = (_FIXTURES / f"policy-inventory.{role}.json").read_bytes()
            files[f"{side}_{role}_file"] = (f"{role}.json", data, "application/json")
    return files


_A, _B, _C, _D = (f"rabbit@broker-{letter}" for letter in "abcd")


def _quorum_observations() -> list[dict]:
    return json.loads((_FIXTURES / "quorum-resilience.queues.json").read_text())


def _quorum_files(
    before: dict, after: dict, before_queues: list[dict], after_queues: list[dict]
) -> dict:
    files = _files(before, after)
    exchanges = (_FIXTURES / "quorum-resilience.exchanges.json").read_bytes()
    for side, queues in (("before", before_queues), ("after", after_queues)):
        files[f"{side}_queues_file"] = _part(queues)
        files[f"{side}_exchanges_file"] = ("exchanges.json", exchanges, "application/json")
    return files


def _assignments(*pairs: tuple[str, str]) -> list[dict[str, str]]:
    return [{"broker": broker, "domain": domain} for broker, domain in pairs]


def test_quorum_comparison_pages_same_named_queues_and_shared_zone_loss(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch, staged_dirs: list[Path]
) -> None:
    capture = _definitions("quorum-resilience")
    before, after = _quorum_observations(), _quorum_observations()
    after[0].update(members=[_A, _B, _D], online=[_A, _B, _D])
    files = _quorum_files(capture, capture, before, after)
    owner = _headers()
    data = {
        "quorum_resilience": json.dumps(
            {
                "beforeFailureDomains": _assignments(
                    (_A, "zone 1"), (_B, "zone 2"), (_C, "zone 3")
                ),
                "afterFailureDomains": _assignments((_A, "zone 1"), (_B, "zone 2"), (_D, "zone 1")),
                "failedDomains": ["zone 1"],
            }
        )
    }
    response = test_app.post(_API, headers=owner, files=files, data=data)
    assert response.status_code == 201, response.text
    summary = response.json()
    assert [
        (row["category"], row["count"])
        for row in summary["categories"]
        if row["category"].startswith("quorum_")
    ] == [("quorum_placement", 2), ("quorum_domains", 2), ("quorum_scenario", 2)]
    assert "zone 1" not in response.text and _A not in response.text
    assert staged_dirs and not any(path.exists() for path in staged_dirs)
    path = f"{_API}/{summary['comparisonId']}/changes"

    def item(category: str, offset: int) -> dict:
        page = test_app.get(
            path, headers=owner, params={"category": category, "offset": offset, "limit": 1}
        )
        assert page.status_code == 200, page.text
        assert page.headers["Cache-Control"] == "no-store"
        assert "nodeId" not in page.text and "opaque-placement-fixture" not in page.text
        assert page.json()["total"] == 2
        (row,) = page.json()["items"]
        return row

    incomplete = item("quorum_placement", 0)
    placement = item("quorum_placement", 1)
    assert incomplete["queue"] == {"vhost": "/ops", "name": "orders"}
    assert incomplete["before"]["members"] is None and incomplete["before"]["onlineMembers"] == [_D]
    assert placement["queue"] == {"vhost": "/payments", "name": "orders"}
    assert placement["membersJoined"] == [_D] and placement["membersLeft"] == [_C]
    assert placement["before"] == {
        "members": [_A, _B, _C],
        "onlineMembers": [_A, _B, _C],
        "leader": _A,
        "leaderOmitted": False,
        "requiredMajority": 2,
        "observedFailureMargin": 1,
    }
    assert placement["after"]["onlineMembers"] == [_A, _B, _D]
    assert placement["fields"] == {
        "changed": ["members", "online_members"],
        "gained": [],
        "lost": [],
        "unavailable": [],
    }
    assert item("quorum_domains", 0) == {
        "type": "quorum_domain",
        "broker": _C,
        "before": "zone 3",
        "after": None,
        "beforeOmitted": False,
        "afterOmitted": False,
    }
    assert item("quorum_domains", 1)["after"] == "zone 1"
    incomplete = item("quorum_scenario", 0)
    impact = item("quorum_scenario", 1)
    assert incomplete["queue"]["vhost"] == "/ops" and impact["queue"]["vhost"] == "/payments"
    for side in ("before", "after"):
        assert all(
            incomplete[side][field] is None
            for field in (
                "memberMajorityAfterFailure",
                "observedOnlineMajorityAfterFailure",
                "observedFailureMarginAfterFailure",
            )
        )
    assert not incomplete["memberMajorityLost"] and not incomplete["observedOnlineMajorityLost"]
    assert impact["memberMajorityLost"] and impact["observedOnlineMajorityLost"]
    for side, failed, margin, majority in (
        ("before", [_A], 0, True),
        ("after", [_A, _D], -1, False),
    ):
        evidence = impact[side]
        assert evidence["observedFailureMarginAfterFailure"] == margin
        assert evidence["memberMajorityAfterFailure"] is majority
        assert evidence["observedOnlineMajorityAfterFailure"] is majority
        assert evidence["leaderFailed"] and evidence["failedMembers"] == failed
        assert evidence["unmappedMembers"] == []

    query = {"category": "quorum_scenario"}
    other = test_app.get(path, headers=_headers(), params=query)
    assert other.status_code == 404 and "orders" not in other.text

    async def viewer() -> Principal:
        return Principal("anonymous", frozenset({AppRole.VIEWER}), AuthMode.NONE)

    monkeypatch.setitem(app.dependency_overrides, get_principal, viewer)
    assert test_app.get(path, headers=owner, params=query).status_code == 403
    assert test_app.post(_API, headers=owner, files=files, data=data).status_code == 403


@pytest.mark.parametrize("request_kind", ["omitted", "equal", "mapping_only", "partial_mapping"])
def test_quorum_comparison_optional_placement_and_mappings(
    test_app: TestClient, request_kind: str
) -> None:
    capture = _definitions("quorum-resilience")
    observations = _quorum_observations()[:1]
    capture["queues"] = capture["queues"][:1]
    files = _quorum_files(capture, capture, observations, observations)
    settings: dict = {}
    if request_kind in {"mapping_only", "partial_mapping"}:
        settings = {
            "beforeFailureDomains": _assignments((_A, "zone 1")),
            "afterFailureDomains": _assignments((_A, "Zone 1")),
        }
    if request_kind == "partial_mapping":
        settings["failedDomains"] = ["zone 1"]
    data = {} if request_kind == "omitted" else {"quorum_resilience": json.dumps(settings)}
    owner = _headers()
    response = test_app.post(_API, headers=owner, files=files, data=data)
    assert response.status_code == 201, response.text
    report = response.json()
    categories = {
        row["category"]: row["count"]
        for row in report["categories"]
        if row["category"].startswith("quorum_")
    }
    expected = {
        "omitted": {},
        "equal": {"quorum_placement": 0, "quorum_domains": 0},
        "mapping_only": {"quorum_placement": 0, "quorum_domains": 1},
        "partial_mapping": {"quorum_placement": 0, "quorum_domains": 1, "quorum_scenario": 1},
    }
    assert categories == expected[request_kind]
    path = f"{_API}/{report['comparisonId']}/changes"
    scenario = test_app.get(path, headers=owner, params={"category": "quorum_scenario"})
    assert scenario.status_code == 200
    if request_kind == "partial_mapping":
        (row,) = scenario.json()["items"]
        assert row["before"]["unmappedMembers"] == [_B, _C]
        assert row["before"]["failedMembers"] == [_A] and row["after"]["failedMembers"] == []
        assert row["before"]["memberMajorityAfterFailure"] is None
        assert row["after"]["observedOnlineMajorityAfterFailure"] is None
        assert not row["memberMajorityLost"] and not row["observedOnlineMajorityLost"]
    else:
        assert scenario.json()["items"] == [] and scenario.json()["total"] == 0
    if request_kind == "mapping_only":
        domains = test_app.get(path, headers=owner, params={"category": "quorum_domains"})
        (row,) = domains.json()["items"]
        assert row["broker"] == _A and row["before"] == "zone 1" and row["after"] == "Zone 1"


def test_identical_quorum_comparison_pages_unavailable_timeouts_without_a_scenario(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    capture = _definitions("quorum-resilience")
    observations = _quorum_observations()
    for queue in (*capture["queues"], *observations):
        queue["arguments"].pop("x-consumer-timeout", None)
        queue["arguments"].pop("x-consumer-disconnected-timeout", None)
    files = _quorum_files(capture, capture, observations, observations)
    owner = _headers()
    response = test_app.post(_API, headers=owner, files=files)
    assert response.status_code == 201, response.text
    report = response.json()
    category = "effective_queue_settings"
    assert not any(row["category"].startswith("quorum_") for row in report["categories"])
    assert next(row for row in report["categories"] if row["category"] == category) == {
        "category": category,
        "count": 4,
        "indeterminate": True,
        "beforeGaps": [],
        "afterGaps": [],
    }
    path = f"{_API}/{report['comparisonId']}/changes"
    query = {"category": category, "limit": 1}
    unknown = {
        "status": "unknown",
        "value": None,
        "evidence": [],
        "uncertainties": ["broker_default_not_captured"],
    }
    for offset, (vhost, setting) in enumerate(
        (vhost, setting)
        for vhost in ("/ops", "/payments")
        for setting in ("consumer_disconnected_timeout", "consumer_timeout")
    ):
        page = test_app.get(path, params={**query, "offset": offset}, headers=owner)
        assert page.status_code == 200, page.text
        assert page.json()["total"] == 4
        assert page.json()["items"] == [
            {
                "type": "effective_queue_setting",
                "change": "unavailable",
                "queue": {"vhost": vhost, "name": "orders"},
                "setting": setting,
                "before": unknown,
                "after": unknown,
            }
        ]
    assert test_app.get(path, params=query, headers=_headers()).status_code == 404
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("anonymous", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    assert test_app.get(path, params=query, headers=owner).status_code == 403
    assert test_app.post(_API, headers=owner, files=files).status_code == 403


def test_quorum_comparison_retains_delivery_changes_alongside_missing_defaults(
    test_app: TestClient,
) -> None:
    before, after = (_definitions("quorum-resilience") for _ in range(2))
    before_queues, after_queues = (_quorum_observations()[:1] for _ in range(2))
    for capture, observations, version, limit in (
        (before, before_queues, "4.2.9", 5),
        (after, after_queues, "4.4.2", -1),
    ):
        capture["rabbitmq_version"] = version
        capture["queues"] = capture["queues"][:1]
        for queue in (capture["queues"][0], observations[0]):
            queue["arguments"]["x-delivery-limit"] = limit
            queue["arguments"].pop("x-consumer-timeout", None)
            queue["arguments"].pop("x-consumer-disconnected-timeout", None)
    owner = _headers()
    response = test_app.post(
        _API, headers=owner, files=_quorum_files(before, after, before_queues, after_queues)
    )
    assert response.status_code == 201, response.text
    report = response.json()
    category = "effective_queue_settings"
    page = test_app.get(
        f"{_API}/{report['comparisonId']}/changes", params={"category": category}, headers=owner
    )
    assert page.status_code == 200, page.text
    rows = page.json()["items"]
    assert [
        (row["setting"], row["change"], row["before"]["value"], row["after"]["value"])
        for row in rows
    ] == [
        ("delayed_retry_type", "changed", None, "disabled"),
        ("delivery_count_basis", "changed", "acquired", "failed"),
        ("delivery_limit", "changed", "5", "-1"),
        ("consumer_disconnected_timeout", "unavailable", None, None),
        ("consumer_timeout", "unavailable", None, None),
    ]
    for row in rows[3:]:
        assert row["before"]["status"] == "not_applicable"
        assert row["after"]["status"] == "unknown"
        assert row["after"]["uncertainties"] == ["broker_default_not_captured"]
    assert rows[0]["after"]["evidence"][0]["value"] == "disabled"
    assert rows[1]["before"]["evidence"][0]["value"] == "acquired"
    assert rows[1]["after"]["evidence"][0]["value"] == "failed"
    assert rows[2]["after"]["evidence"][0]["value"] == "-1"
    summary = next(row for row in report["categories"] if row["category"] == category)
    assert summary["indeterminate"] and summary["count"] == len(rows)


def test_quorum_comparison_projects_safe_retry_timeout_and_strategy_evidence(
    test_app: TestClient, tmp_path: Path
) -> None:
    private_hash = "synthetic-queue-setting-hash"
    private_uri = "amqp://fixture:private@invalid.example"
    policy_name = f"timeout-{private_hash}"
    before, after = (_definitions("quorum-resilience") for _ in range(2))
    before_queues, after_queues = (_quorum_observations()[:1] for _ in range(2))
    for capture, observations, newer in (
        (before, before_queues, False),
        (after, after_queues, True),
    ):
        capture["queues"] = capture["queues"][:1]
        capture["policies"] = [
            {
                "name": policy_name,
                "vhost": "/payments",
                "pattern": "^orders$",
                "priority": 1,
                "apply-to": "quorum_queues",
                "definition": {"consumer-timeout": 9007199254740993},
            }
        ]
        observations[0]["policy"] = policy_name
        arguments = {
            "x-delayed-retry-type": "returned" if newer else "all",
            "x-delayed-retry-min": 30 if newer else 20,
            "x-delayed-retry-max": 9007199254740995 if newer else 9007199254740994,
            "x-consumer-timeout": 1500 if newer else 1000,
            "x-consumer-disconnected-timeout": 3000 if newer else 2000,
            "x-dead-letter-exchange": private_uri if newer else f"dlx-{private_hash}",
            "x-dead-letter-strategy": "at-least-once" if newer else "at-most-once",
            "x-overflow": "reject-publish",
        }
        capture["queues"][0]["arguments"].update(arguments)
        observations[0]["arguments"].update(arguments)
    after["users"] = [
        {
            "name": "captured-user",
            "password_hash": private_hash,
            "hashing_algorithm": "rabbit_password_hashing_sha256",
            "tags": [],
        }
    ]

    owner = _headers()
    response = test_app.post(
        _API, headers=owner, files=_quorum_files(before, after, before_queues, after_queues)
    )
    assert response.status_code == 201, response.text
    page = test_app.get(
        f"{_API}/{response.json()['comparisonId']}/changes",
        params={"category": "effective_queue_settings"},
        headers=owner,
    )
    assert page.status_code == 200, page.text
    rows = {row["setting"]: row for row in page.json()["items"]}
    for setting, left, right in (
        ("consumer_disconnected_timeout", "2000", "3000"),
        ("consumer_timeout", "1000", "1500"),
        ("delayed_retry_max", "9007199254740994", "9007199254740995"),
        ("delayed_retry_min", "20", "30"),
        ("delayed_retry_type", "all", "returned"),
        ("effective_dead_letter_strategy", "at-most-once", "at-least-once"),
    ):
        row = rows[setting]
        assert row["change"] == "changed"
        assert (row["before"]["value"], row["after"]["value"]) == (left, right)
        assert (row["before"]["evidence"][0]["value"], row["after"]["evidence"][0]["value"]) == (
            left,
            right,
        )
    assert rows["consumer_timeout"]["before"]["evidence"][1] == {
        "source": "regular_policy",
        "policyName": None,
        "value": "9007199254740993",
        "valueOmitted": False,
    }
    dlx = rows["dead_letter_exchange"]
    assert dlx["before"]["status"] == "known" and dlx["before"]["value"] is None
    assert dlx["before"]["evidence"][0]["valueOmitted"] is True
    assert dlx["change"] == "unavailable" and dlx["after"]["status"] == "unknown"
    (retained,) = (tmp_path / "results").glob("*.json")
    for marker in (private_hash, private_uri):
        assert marker not in page.text
        assert marker.encode() not in retained.read_bytes()


def test_quorum_comparison_keeps_majority_bounds_with_a_partial_domain_map(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    capture = {**_definitions("quorum-resilience"), "rabbitmq_version": "4.4.2"}
    observations = _quorum_observations()
    files = _quorum_files(capture, capture, observations, observations)
    settings = {
        "beforeFailureDomains": _assignments((_A, "west"), (_B, "east")),
        "afterFailureDomains": _assignments((_A, "west"), (_B, "west")),
        "failedDomains": ["west"],
    }
    owner = _headers()
    data = {"quorum_resilience": json.dumps(settings)}
    response = test_app.post(_API, headers=owner, files=files, data=data)
    assert response.status_code == 201, response.text
    report = response.json()
    assert report["clusterIdentity"] == "captured"
    path = f"{_API}/{report['comparisonId']}/changes"
    params = {"category": "quorum_scenario"}
    page = test_app.get(path, headers=owner, params=params)
    assert page.status_code == 200, page.text
    payments = next(row for row in page.json()["items"] if row["queue"]["vhost"] == "/payments")
    assert payments["queue"]["name"] == "orders"
    for side, failed, majority in (("before", [_A], None), ("after", [_A, _B], False)):
        impact = payments[side]
        assert impact["failedMembers"] == failed
        assert impact["unmappedMembers"] == [_C]
        assert impact["memberMajorityAfterFailure"] is majority
        assert impact["observedOnlineMajorityAfterFailure"] is majority
        assert impact["observedFailureMarginAfterFailure"] is None
    assert payments["memberMajorityLost"] is False
    assert payments["observedOnlineMajorityLost"] is False
    for output in (response.text, page.text):
        assert "opaque-placement-fixture" not in output and "nodeId" not in output
    assert test_app.get(path, headers=_headers(), params=params).status_code == 404
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("quorum-viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    assert test_app.get(path, headers=owner, params=params).status_code == 403
    assert test_app.post(_API, headers=owner, files=files, data=data).status_code == 403


def test_quorum_comparison_preserves_declarations_and_evidence_availability(
    test_app: TestClient,
) -> None:
    before, after = (_definitions("quorum-resilience") for _ in range(2))
    before_queues, after_queues = _quorum_observations(), _quorum_observations()
    before["queues"][0]["name"] = before_queues[0]["name"] = "removed"
    after["queues"][0]["name"] = after_queues[0]["name"] = "added"
    after["queues"][2]["arguments"]["x-queue-type"] = "quorum"
    after_queues[2].update(type="quorum", arguments={"x-queue-type": "quorum"})
    after_queues[1].update(leader=_D)
    del after_queues[1]["online"]
    owner = _headers()
    response = test_app.post(
        _API,
        headers=owner,
        files=_quorum_files(before, after, before_queues, after_queues),
        data={"quorum_resilience": json.dumps({"failedNodes": [_A]})},
    )
    assert response.status_code == 201, response.text
    path = f"{_API}/{response.json()['comparisonId']}/changes"
    for category in ("quorum_placement", "quorum_scenario"):
        page = test_app.get(path, headers=owner, params={"category": category})
        rows = {(row["queue"]["vhost"], row["queue"]["name"]): row for row in page.json()["items"]}
        removed = rows["/payments", "removed"]
        changed_type = rows["/ops", "classic-orders"]
        added = rows["/payments", "added"]
        assert removed["after"] is None and removed["before"] is not None
        assert changed_type["before"] is None and changed_type["after"] is not None
        assert added["before"] is None and added["after"] is not None
        if category == "quorum_placement":
            assert removed["declaration"] == {
                "kind": "removed",
                "beforeType": "quorum",
                "afterType": None,
            }
            assert changed_type["declaration"] == {
                "kind": "type_changed",
                "beforeType": "classic",
                "afterType": "quorum",
            }
            assert added["declaration"] == {
                "kind": "added",
                "beforeType": None,
                "afterType": "quorum",
            }
            fields = rows["/ops", "orders"]["fields"]
            assert fields["gained"] == ["leader"] and fields["lost"] == ["online_members"]
            assert "members" in fields["unavailable"] and fields["changed"] == []


def test_quorum_comparison_omits_sensitive_placement_text_from_retained_report(
    test_app: TestClient,
) -> None:
    capture = _definitions("quorum-resilience")
    private_hash = "fixture-private-hash"
    private_uri = "amqps://private:secret@broker.example"
    capture["users"] = [
        {
            "name": "test",
            "password_hash": private_hash,
            "hashing_algorithm": "rabbit_password_hashing_sha256",
            "tags": [],
        }
    ]
    before, after = _quorum_observations(), _quorum_observations()
    after[0].update(members=[private_uri, _B, _C], online=[private_uri, _B, _C], leader=private_uri)
    owner = _headers()
    response = test_app.post(
        _API,
        headers=owner,
        files=_quorum_files(capture, capture, before, after),
        data={
            "quorum_resilience": json.dumps(
                {"afterFailureDomains": _assignments((_B, private_hash))}
            )
        },
    )
    assert response.status_code == 201, response.text
    report_id = response.json()["comparisonId"]
    path = f"{_API}/{report_id}/changes"
    placement = test_app.get(path, headers=owner, params={"category": "quorum_placement"})
    updated = placement.json()["items"][1]
    assert updated["after"]["leader"] is None and updated["after"]["leaderOmitted"]
    assert updated["membersJoined"] == [None] and "leader" in updated["fields"]["changed"]
    domain = test_app.get(path, headers=owner, params={"category": "quorum_domains"})
    (change,) = domain.json()["items"]
    assert change["after"] is None and change["afterOmitted"]
    repository = get_job_scheduler().result_repository
    with repository.open_report(report_id, OwnerContext("anonymous", owner["X-Session-Token"])) as (
        file,
        _,
    ):
        retained = file.read()
    for private in (private_hash, private_uri, "opaque-placement-fixture"):
        assert private.encode() not in retained
        assert all(private not in message.text for message in (response, placement, domain))


@pytest.mark.parametrize(
    "payload",
    [
        {"scenarios": [{"private": "invalid-secret"}]},
        {"beforeFailureDomains": _assignments((_A, "invalid-secret"), (_A, "zone 1"))},
        {"failedNodes": ["amqps://invalid-secret@broker.example"]},
        {"failedDomains": [" "], "afterFailureDomains": {"private": "invalid-secret"}},
    ],
)
def test_quorum_comparison_rejects_invalid_input_safely_before_staging(
    test_app: TestClient, staged_dirs: list[Path], payload: dict
) -> None:
    capture = _definitions("quorum-resilience")
    response = test_app.post(
        _API,
        headers=_headers(),
        files=_files(capture, capture),
        data={"quorum_resilience": json.dumps(payload)},
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "comparison_quorum_invalid"
    assert "invalid-secret" not in response.text and not staged_dirs


@pytest.mark.parametrize("include_routing", [False, True])
def test_comparison_checks_one_queue_policy_on_both_sides(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch, include_routing: bool
) -> None:
    before, after = (_definitions("policy-inventory") for _ in range(2))
    for capture, cap in ((before, 2048), (after, 8192)):
        capture["policies"][1]["definition"]["max-length-bytes"] = cap
        capture["queues"][0]["arguments"]["x-dead-letter-exchange"] = ""
        capture["bindings"] = [
            {
                "source": "events",
                "vhost": "/east",
                "destination": "events",
                "destination_type": "queue",
                "routing_key": "events",
                "arguments": {},
            }
        ]
    conditions = [
        _DEFAULT_DLX,
        {"kind": "byte_limit_at_most", "maxBytes": "4096"},
        _REGULAR_SHARED,
        _OPERATOR_SHARED,
    ]
    data = {
        "policy_check": json.dumps(
            {"vhost": "/east", "queueName": "events", "conditions": conditions}
        )
    }
    if include_routing:
        data["routing_expectation"] = json.dumps(
            {
                "originVhost": "/east",
                "originExchange": "events",
                "routingKey": "events",
                "expectation": "reaches_all",
                "queues": [{"vhost": "/east", "name": "events"}],
            }
        )
    files = _with_policy_observations(before, after)
    owner = _headers()
    creation = test_app.post(_API, headers=owner, files=files, data=data)
    assert creation.status_code == 201, creation.text
    assert creation.headers["Cache-Control"] == "no-store"
    report = creation.json()
    if include_routing:
        assert (
            report["routing"]["before"]["verdict"]
            == report["routing"]["after"]["verdict"]
            == "satisfied"
        )
    else:
        assert report["routing"] is None
    for side, verdict, cap in (("before", "satisfied", "2048"), ("after", "violated", "8192")):
        result = report["policyCheck"][side]
        assert result["verdict"] == verdict and result["gaps"] == []
        exchange, byte_limit, regular, operator = result["conditions"]
        assert exchange["verdict"] == "satisfied" and exchange["setting"]["value"] == ""
        assert byte_limit == {
            "verdict": verdict,
            "selection": None,
            "setting": {
                "status": "known",
                "value": cap,
                "uncertainties": [],
                "evidence": [
                    {
                        "value": cap,
                        "valueOmitted": False,
                        "source": "regular_policy",
                        "policyName": "shared",
                    }
                ],
            },
        }
        for selection in (regular, operator):
            assert selection == {
                "verdict": "satisfied",
                "setting": None,
                "selection": {"status": "selected", "policyName": "shared"},
            }
    assert "opaque-policy-value" not in creation.text
    assert "targetInGraph" not in creation.text and "queueName" not in creation.text
    page = f"{_API}/{report['comparisonId']}/changes"
    query = {"category": "effective_queue_settings"}
    assert test_app.get(page, headers=owner, params=query).status_code == 200
    assert test_app.get(page, headers=_headers(), params=query).status_code == 404

    async def viewer() -> Principal:
        return Principal("anonymous", frozenset({AppRole.VIEWER}), AuthMode.NONE)

    monkeypatch.setitem(app.dependency_overrides, get_principal, viewer)
    assert test_app.post(_API, headers=owner, files=files, data=data).status_code == 403
    assert test_app.get(page, headers=owner, params=query).status_code == 403


def test_comparison_checks_quorum_effective_settings_with_a_stable_selected_policy(
    test_app: TestClient,
) -> None:
    before, after = (_definitions("quorum-policy") for _ in range(2))
    after["policies"][0]["definition"]["delivery-limit"] = -1
    observations = json.loads((_FIXTURES / "quorum-policy.queues.json").read_text())
    conditions = [
        {**_REGULAR_SHARED, "policyName": "budget"},
        {"kind": "delivery_limit_at_most", "maxDeliveries": "5"},
        {"kind": "delayed_retry_type_is", "retryType": "disabled"},
        {"kind": "dead_letter_strategy_is", "strategy": "at-most-once"},
    ]
    owner = _headers()
    creation = test_app.post(
        _API,
        headers=owner,
        files=_quorum_files(before, after, observations, observations),
        data={
            "policy_check": json.dumps(
                {"vhost": "/payments", "queueName": "orders", "conditions": conditions}
            )
        },
    )
    assert creation.status_code == 201, creation.text
    report = creation.json()
    for side, verdict, limit in (("before", "satisfied", "5"), ("after", "violated", "-1")):
        result = report["policyCheck"][side]
        assert result["verdict"] == verdict and result["gaps"] == []
        selection, delivery, retry, strategy = result["conditions"]
        assert selection["verdict"] == "satisfied"
        assert selection["selection"] == {"status": "selected", "policyName": "budget"}
        assert delivery["verdict"] == verdict and delivery["setting"]["value"] == limit
        assert retry["verdict"] == strategy["verdict"] == "satisfied"
        assert retry["setting"]["value"] == "disabled"
        assert strategy["setting"]["value"] == "at-most-once"
    assert "targetInGraph" not in creation.text
    assert (
        test_app.get(
            f"{_API}/{report['comparisonId']}/changes",
            headers=_headers(),
            params={"category": "effective_queue_settings"},
        ).status_code
        == 404
    )


@pytest.mark.parametrize("after_queue_exists", [False, True])
def test_comparison_policy_check_keeps_missing_evidence_and_exact_byte_limits(
    test_app: TestClient, after_queue_exists: bool
) -> None:
    before, after = (_definitions("queue-limits") for _ in range(2))
    if after_queue_exists:
        after["queues"][2]["arguments"] = {
            "x-queue-type": "classic",
            "x-max-length-bytes": 9_007_199_254_740_995,
        }
    else:
        del after["queues"][2]
    conditions = [
        {"kind": "byte_limit_at_most", "maxBytes": "9007199254740993"},
        _OPERATOR_SHARED,
        _DEFAULT_DLX,
    ]
    request = {"vhost": "/payments", "queueName": "events-archive", "conditions": conditions}
    creation = test_app.post(
        _API,
        headers=_headers(),
        files=_files(before, after),
        data={"policy_check": json.dumps(request)},
    )
    assert creation.status_code == 201, creation.text
    before_result, after_result = (
        creation.json()["policyCheck"][side] for side in ("before", "after")
    )
    byte_limit, selector, exchange = before_result["conditions"]
    assert byte_limit["verdict"] == "satisfied"
    assert byte_limit["setting"]["value"] == "9007199254740993"
    assert selector == {
        "verdict": "undetermined",
        "selection": {"status": "not_captured", "policyName": None},
        "setting": None,
    }
    assert exchange["setting"]["status"] == "not_applicable"

    if after_queue_exists:
        after_limit, after_selector, after_exchange = after_result["conditions"]
        assert after_limit["verdict"] == "violated"
        assert after_limit["setting"]["value"] == "9007199254740995"
        assert after_selector == selector
        assert after_exchange["setting"]["status"] == "unset"
    else:
        assert after_result == {
            "verdict": "undetermined",
            "gaps": [],
            "conditions": [
                {"verdict": "undetermined", "selection": None, "setting": None},
            ]
            * 3,
        }


@pytest.mark.parametrize(
    "conditions",
    [
        [],
        [_DEFAULT_DLX] * 5,
        [{"kind": "byte_limit_at_most", "maxBytes": -1}],
        [{"kind": "byte_limit_at_most", "maxBytes": "-1"}],
        [{"kind": "byte_limit_at_most", "maxBytes": "01"}],
        [{"kind": "selects_policy", "policyKind": "invalid-secret", "policyName": "shared"}],
        [{"kind": "dead_letter_exchange_is", "exchangeName": None}],
        [{**_DEFAULT_DLX, "private": "invalid-secret"}],
        [{"kind": "consumer_timeout_at_most", "timeoutMs": False}],
        [{"kind": "dead_letter_strategy_is", "strategy": "invalid-secret"}],
    ],
)
def test_comparison_policy_rejects_invalid_conditions_before_staging(
    test_app: TestClient, staged_dirs: list[Path], conditions: list[dict]
) -> None:
    capture = _definitions()
    response = test_app.post(
        _API,
        headers=_headers(),
        files=_files(capture, capture),
        data={
            "policy_check": json.dumps({"vhost": "/", "queueName": "A", "conditions": conditions}),
        },
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "comparison_policy_check_invalid"
    assert "invalid-secret" not in response.text
    assert not staged_dirs
    assert get_job_scheduler().result_repository.accounted_bytes == 0


def test_comparison_policy_omits_sensitive_selector_and_setting_evidence(
    test_app: TestClient,
) -> None:
    before, after = (_definitions("policy-inventory") for _ in range(2))
    private_name = before["policies"][1]["name"] = after["policies"][1]["name"] = (
        "fixture-capture-hash"
    )
    for capture in (before, after):
        capture["users"] = [
            {
                "name": "test-user",
                "password_hash": private_name,
                "hashing_algorithm": "rabbit_password_hashing_sha256",
                "tags": [],
            }
        ]
        capture["policies"][1]["definition"]["max-length-bytes"] = 2048
    files = _with_policy_observations(before, after)
    for side in ("before", "after"):
        for role in ("queues", "exchanges"):
            field = f"{side}_{role}_file"
            observations = json.loads(files[field][1])
            for row in observations:
                if row["vhost"] == "/east" and row.get("policy") == "shared":
                    row["policy"] = private_name
            files[field] = _part(observations)
    conditions = [
        {**_REGULAR_SHARED, "policyName": private_name},
        {"kind": "byte_limit_at_most", "maxBytes": "4096"},
    ]
    owner = _headers()
    creation = test_app.post(
        _API,
        headers=owner,
        files=files,
        data={
            "policy_check": json.dumps(
                {"vhost": "/east", "queueName": "events", "conditions": conditions}
            ),
        },
    )
    assert creation.status_code == 201
    assert private_name not in creation.text
    report = creation.json()
    for side in ("before", "after"):
        result = report["policyCheck"][side]
        assert result["verdict"] == "satisfied"
        assert result["conditions"][0]["selection"] == {"status": "selected", "policyName": None}
        (evidence,) = result["conditions"][1]["setting"]["evidence"]
        assert evidence["value"] == "2048" and evidence["policyName"] is None
    repository = get_job_scheduler().result_repository
    with repository.open_report(
        report["comparisonId"], OwnerContext("anonymous", owner["X-Session-Token"])
    ) as (file, _):
        assert private_name.encode() not in file.read()


def _vhost_caps(vhost: str, queues: int, connections: int) -> dict:
    return {
        "component": "vhost-limits",
        "name": "limits",
        "vhost": vhost,
        "value": {"max-queues": queues, "max-connections": connections},
    }


def test_vhost_capacity_pages_sdk_rows_with_exact_caps_and_private_access(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    before, after = (_definitions("queue-limits") for _ in range(2))
    adjacent = [f"/z-{index:02}" for index in range(21)]
    private_name = "amqps://synthetic:capacity-secret@example.invalid"
    before["vhosts"].extend({"name": name} for name in ["/removed", *adjacent, private_name])
    after["vhosts"].extend({"name": name} for name in ["/added", *adjacent, private_name])
    before["parameters"] = [
        _vhost_caps("/payments", 5, -7),
        _vhost_caps("/ops", 0, 100),
        *(_vhost_caps(name, 0, 10) for name in [*adjacent, private_name]),
    ]
    after["parameters"] = [
        _vhost_caps("/payments", 1, 0),
        _vhost_caps("/ops", -1, 100),
        *(_vhost_caps(name, 9_007_199_254_740_995, -1) for name in [*adjacent, private_name]),
    ]
    owner = _headers()
    creation = test_app.post(_API, headers=owner, files=_files(before, after))
    assert creation.status_code == 201, creation.text
    report = creation.json()
    capacity = next(
        category for category in report["categories"] if category["category"] == "vhost_capacity"
    )
    assert capacity == {
        "category": "vhost_capacity",
        "count": 26,
        "indeterminate": True,
        "beforeGaps": [],
        "afterGaps": [],
    }
    assert private_name not in creation.text

    path = f"{_API}/{report['comparisonId']}/changes"
    query = {"category": "vhost_capacity"}
    first = test_app.get(path, headers=owner, params=query)
    last = test_app.get(path, headers=owner, params={**query, "offset": 20})
    assert first.status_code == last.status_code == 200
    assert first.headers["Cache-Control"] == last.headers["Cache-Control"] == "no-store"
    assert first.json()["total"] == last.json()["total"] == 26
    rows = [*first.json()["items"], *last.json()["items"]]
    assert [row["vhost"] for row in rows] == [
        "/added",
        "/ops",
        "/payments",
        "/removed",
        *adjacent,
        None,
    ]
    assert rows[0]["declarationChange"] == "added" and rows[0]["before"] is None
    assert rows[3]["declarationChange"] == "removed" and rows[3]["after"] is None
    assert rows[1]["before"]["maxQueues"] == {"status": "blocked", "value": "0"}
    assert rows[1]["before"]["queueLimitMinusCapturedCount"] == "-3"
    assert rows[1]["after"]["maxQueues"] == {"status": "unlimited", "value": "-1"}
    assert rows[1]["after"]["queueLimitMinusCapturedCount"] is None
    assert rows[2] == {
        "type": "vhost_capacity",
        "vhost": "/payments",
        "declarationChange": None,
        "before": {
            "maxQueues": {"status": "capped", "value": "5"},
            "maxConnections": {"status": "unlimited", "value": "-7"},
            "capturedQueueCount": "2",
            "queueLimitMinusCapturedCount": "3",
        },
        "after": {
            "maxQueues": {"status": "capped", "value": "1"},
            "maxConnections": {"status": "blocked", "value": "0"},
            "capturedQueueCount": "2",
            "queueLimitMinusCapturedCount": "-1",
        },
        "changedFields": ["max_queues", "max_connections"],
        "indeterminateFields": [],
    }
    exact = rows[-2]["after"]
    assert (
        exact["maxQueues"]["value"] == exact["queueLimitMinusCapturedCount"] == "9007199254740995"
    )
    assert exact["capturedQueueCount"] == "0"
    assert "capacity-secret" not in last.text and "opaque-fixture-value" not in first.text
    assert test_app.get(path, headers=_headers(), params=query).status_code == 404

    async def viewer() -> Principal:
        return Principal("anonymous", frozenset({AppRole.VIEWER}), AuthMode.NONE)

    monkeypatch.setitem(app.dependency_overrides, get_principal, viewer)
    assert test_app.get(path, headers=owner, params=query).status_code == 403


@pytest.mark.parametrize("capture_empty_queues", [False, True])
def test_vhost_capacity_keeps_cap_edits_with_missing_or_empty_queue_evidence(
    test_app: TestClient, capture_empty_queues: bool
) -> None:
    before, after = (_definitions("queue-limits") for _ in range(2))
    before["parameters"] = [_vhost_caps("/payments", 5, 10)]
    after["parameters"] = [_vhost_caps("/payments", 1, 10)]
    if capture_empty_queues:
        after["queues"] = []
    else:
        del after["queues"]

    owner = _headers()
    created = test_app.post(_API, headers=owner, files=_files(before, after))
    assert created.status_code == 201
    report = created.json()
    summary = next(item for item in report["categories"] if item["category"] == "vhost_capacity")
    assert summary["beforeGaps"] == []
    assert summary["afterGaps"] == ([] if capture_empty_queues else ["queues_not_captured"])
    assert summary["indeterminate"] is not capture_empty_queues
    page = test_app.get(
        f"{_API}/{report['comparisonId']}/changes",
        headers=owner,
        params={"category": "vhost_capacity"},
    )
    assert page.status_code == 200
    row = next(item for item in page.json()["items"] if item["vhost"] == "/payments")
    assert row["before"]["capturedQueueCount"] == "2"
    assert row["before"]["queueLimitMinusCapturedCount"] == "3"
    assert row["after"]["maxQueues"] == {"status": "capped", "value": "1"}
    assert row["after"]["capturedQueueCount"] == ("0" if capture_empty_queues else None)
    assert row["after"]["queueLimitMinusCapturedCount"] == ("1" if capture_empty_queues else None)
    assert row["changedFields"] == (
        ["max_queues", "captured_queue_count"] if capture_empty_queues else ["max_queues"]
    )
    assert row["indeterminateFields"] == ([] if capture_empty_queues else ["captured_queue_count"])


def test_real_binding_removal_changes_routing_verdict_and_report_is_private(
    test_app: TestClient, staged_dirs: list[Path]
) -> None:
    before, after = _definitions(), _definitions()
    after["bindings"].remove(
        next(
            binding
            for binding in after["bindings"]
            if binding["source"] == "publish" and binding["destination"] == "B"
        )
    )
    owner = _headers()
    response = test_app.post(
        _API,
        headers=owner,
        files=_files(before, after),
        data={"routing_expectation": json.dumps(_ROUTING)},
    )
    assert response.status_code == 201, response.text
    assert response.headers["Cache-Control"] == "no-store"
    report = response.json()
    assert report["clusterIdentity"] == "captured"
    assert report["routing"]["before"]["verdict"] == "satisfied"
    assert report["policyCheck"] is None
    assert report["routing"]["after"]["verdict"] == "violated"
    assert len(staged_dirs) == 1 and not staged_dirs[0].exists()
    assert test_app.get("/api/analyses", headers=owner).json()["session"] == []

    path = f"{_API}/{report['comparisonId']}/changes?category=bindings"
    page = test_app.get(path, headers=owner).json()
    assert page["total"] == 1
    assert page["items"] == [
        {
            "type": "binding",
            "change": "removed",
            "routingKey": "",
            "source": {"vhost": "/", "name": "publish", "kind": "exchange"},
            "target": {"vhost": "/", "name": "B", "kind": "queue"},
        }
    ]
    assert test_app.get(f"{path}&offset=1&limit=1", headers=owner).json()["items"] == []
    assert test_app.get(path, headers=_headers()).status_code == 404
    assert test_app.get(path).status_code == 400
    scheduler = get_job_scheduler()
    scheduler.cleanup_owner(OwnerContext("anonymous", owner["X-Session-Token"]))
    assert test_app.get(path, headers=owner).status_code == 404
    assert scheduler.result_repository.accounted_bytes == 0


def test_report_retains_missing_evidence_and_expires(
    test_app: TestClient, staged_dirs: list[Path]
) -> None:
    before, after = _definitions(), _definitions()
    del after["bindings"]
    owner = _headers()
    response = test_app.post(
        _API,
        headers=owner,
        files=_files(before, after),
        data={"routing_expectation": json.dumps(_ROUTING)},
    )
    assert response.status_code == 201, response.text
    report = response.json()
    assert report["routing"]["after"] == {
        "verdict": "undetermined",
        "gaps": ["bindings_not_captured"],
        "originStatus": None,
        "openBranch": None,
        "uncertainties": [],
    }
    categories = {item["category"]: item for item in report["categories"]}
    assert categories["bindings"]["indeterminate"] is True
    assert categories["bindings"]["count"] == 0
    assert categories["policy_selections"]["beforeGaps"] == ["observations_not_captured"]
    assert categories["policy_selections"]["afterGaps"] == ["observations_not_captured"]
    assert staged_dirs and not staged_dirs[0].exists()
    base = f"{_API}/{report['comparisonId']}/changes?category=policy_selections&limit=1"
    first = test_app.get(base, headers=owner).json()
    second = test_app.get(f"{base}&offset=1", headers=owner).json()
    assert first["total"] > 1 and len(first["items"]) == len(second["items"]) == 1
    assert first["items"] != second["items"]
    assert first["items"][0]["change"] == "unavailable"
    assert first["items"][0]["before"] == {"status": "not_captured", "policyName": None}
    repository = get_job_scheduler().result_repository
    repository.reap_reports(datetime.now(UTC) + timedelta(hours=5))
    assert test_app.get(base, headers=owner).status_code == 404
    assert repository.accounted_bytes == 0


@pytest.mark.parametrize("topic_captured", [False, True])
def test_compares_service_account_grants_and_tags_with_safe_exact_owner_pages(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch, topic_captured: bool
) -> None:
    before, after = (_definitions("service-accounts") for _ in range(2))
    before_uri = "amqps://captured-user:before-secret@example.invalid"
    after_uri = "amqps://captured-user:after-secret@example.invalid"
    before["permissions"][0].update(write="^events$", configure=before_uri, read=".*")
    after["permissions"][0].update(write=".*", configure=after_uri, read="^.*$")
    after["users"][0]["tags"].append("management")
    if topic_captured:
        after["topic_permissions"] = []
    else:
        del after["topic_permissions"]

    owner = _headers()
    response = test_app.post(
        _API, headers=owner, files=_files(before, after), data={"confirm_same_cluster": "true"}
    )
    assert response.status_code == 201, response.text
    report = response.json()
    assert report["permissionEvidence"] == {
        "ordinary": {"beforeGaps": [], "afterGaps": []},
        "topic": {
            "beforeGaps": [],
            "afterGaps": [] if topic_captured else ["topic_permissions_not_captured"],
        },
        "users": {"beforeGaps": [], "afterGaps": []},
    }
    assert "principalDetailCount" not in report
    path = f"{_API}/{report['comparisonId']}"
    principals = test_app.get(f"{path}/changes", params={"category": "principals"}, headers=owner)
    assert principals.status_code == 200, principals.text
    assert principals.headers["Cache-Control"] == "no-store"
    (principal,) = principals.json()["items"]
    assert principal == {
        "type": "principal",
        "principalIndex": 0,
        "name": "svc/billing+report",
        "before": {
            "ordinaryGrants": 1,
            "topicGrants": 1,
            "ordinaryWildcards": 1,
            "topicWildcards": 1,
        },
        "after": {
            "ordinaryGrants": 1,
            "topicGrants": 0 if topic_captured else None,
            "ordinaryWildcards": 1,
            "topicWildcards": 0 if topic_captured else None,
        },
        "ordinaryRowCount": 1,
        "topicRowCount": int(topic_captured),
        "tagRowCount": 1,
        "managementTags": {
            "beforeCount": 1,
            "afterCount": 2,
            "addedCount": 1,
            "removedCount": 0,
            "beforeGaps": [],
            "afterGaps": [],
        },
    }
    pages = {
        kind: test_app.get(f"{path}/principals/0", params={"kind": kind}, headers=owner)
        for kind in ("ordinary", "topic", "management_tags")
    }
    for page in pages.values():
        assert page.status_code == 200, page.text
        assert page.headers["Cache-Control"] == "no-store"
    (ordinary,) = pages["ordinary"].json()["items"]
    assert ordinary["type"] == "grant_change" and ordinary["change"] == "changed"
    assert ordinary["vhost"] == "/billing" and ordinary["exchange"] is None
    fields = {field["field"]: field for field in ordinary["fields"]}
    assert fields["configure"] == {
        "field": "configure",
        "before": None,
        "after": None,
        "beforeOmitted": True,
        "afterOmitted": True,
        "enteredWildcard": False,
        "leftWildcard": False,
    }
    assert (fields["write"]["before"], fields["write"]["after"]) == ("^events$", ".*")
    assert fields["write"]["enteredWildcard"] is True
    assert fields["read"]["leftWildcard"] is True
    assert fields["read"]["after"] == "^.*$"
    topic = pages["topic"].json()["items"]
    if topic_captured:
        (removed,) = topic
        assert removed["change"] == "removed"
        assert removed["vhost"] == "/billing" and removed["exchange"] == "billing.events"
        assert removed["afterStatus"] == "absent"
        assert all(
            field["after"] is None and not field["afterOmitted"] for field in removed["fields"]
        )
    else:
        assert topic == []
    assert pages["management_tags"].json()["items"] == [
        {"type": "tag", "change": "added", "name": "management"}
    ]

    repository = get_job_scheduler().result_repository
    with repository.open_report(
        report["comparisonId"], OwnerContext("anonymous", owner["X-Session-Token"])
    ) as (stored, _):
        retained = stored.read()
    for secret in (
        before_uri,
        after_uri,
        "fixture-service-account-hash",
        "password_hash",
        "hashing_algorithm",
    ):
        assert secret.encode() not in retained
        assert all(secret not in item.text for item in (response, principals, *pages.values()))
    assert "svc/billing+report" not in response.text
    details_path = f"{path}/principals/0"
    query = {"kind": "ordinary"}
    no_owner = test_app.get(details_path, params=query, headers=_headers())
    unknown = test_app.get(f"{path}/principals/100", params=query, headers=owner)
    assert no_owner.status_code == unknown.status_code == 404
    assert no_owner.json() == unknown.json()

    async def viewer() -> Principal:
        return Principal("anonymous", frozenset({AppRole.VIEWER}), AuthMode.NONE)

    monkeypatch.setitem(app.dependency_overrides, get_principal, viewer)
    assert test_app.get(details_path, params=query, headers=owner).status_code == 403
    assert test_app.post(_API, headers=owner, files=_files(before, after)).status_code == 403


def test_known_hashes_are_omitted_from_grant_edits_and_candidates(test_app: TestClient) -> None:
    before, after = (_definitions("service-accounts") for _ in range(2))
    before_hash = b64encode(b"\xff\xfe\xfb\xff" + bytes(range(32))).decode()
    after_hash = b64encode(b"salt" + bytes(range(32))).decode()
    before["users"][0]["password_hash"] = before_hash
    after["users"][0]["password_hash"] = after_hash
    escaped_before_hash = before_hash.replace("/", r"\/").replace("+", r"\+")
    before["permissions"][0]["write"] = after_hash
    after["permissions"][0].update(write=".*", configure=f"^prefix-{escaped_before_hash}$")
    after["topic_permissions"].append({**after["topic_permissions"][0], "write": before_hash})

    owner = _headers()
    creation = test_app.post(
        _API, headers=owner, files=_files(before, after), data={"confirm_same_cluster": "true"}
    )
    assert creation.status_code == 201
    report_id = creation.json()["comparisonId"]
    path = f"{_API}/{report_id}/principals/0"
    ordinary = test_app.get(path, params={"kind": "ordinary"}, headers=owner)
    topic = test_app.get(path, params={"kind": "topic"}, headers=owner)
    assert ordinary.status_code == topic.status_code == 200
    (edit,) = ordinary.json()["items"]
    assert edit["change"] == "changed"
    fields = {field["field"]: field for field in edit["fields"]}
    assert fields["write"]["before"] is None and fields["write"]["beforeOmitted"] is True
    assert fields["write"]["after"] == ".*" and fields["write"]["enteredWildcard"] is True
    assert fields["configure"]["after"] is None and fields["configure"]["afterOmitted"] is True
    ambiguous, *candidates = topic.json()["items"]
    assert ambiguous["change"] == "ambiguous" and ambiguous["afterStatus"] == "conflicting"
    assert any(
        pattern == {"field": "write", "text": None, "isWildcard": False}
        for candidate in candidates
        if candidate["side"] == "after"
        for pattern in candidate["patterns"]
    )

    repository = get_job_scheduler().result_repository
    with repository.open_report(report_id, OwnerContext("anonymous", owner["X-Session-Token"])) as (
        stored,
        _,
    ):
        retained = stored.read()
    for known_hash in (before_hash, after_hash, escaped_before_hash):
        encoded = json.dumps(known_hash)[1:-1]
        assert encoded.encode() not in retained
        assert all(encoded not in response.text for response in (creation, ordinary, topic))


def test_principals_and_conflict_candidates_page_independently_in_sdk_order(
    test_app: TestClient,
) -> None:
    names = [f"service-{index:02}" for index in range(20)]

    def grant(name: str, pattern: str) -> dict[str, str]:
        return {"user": name, "vhost": "/", "configure": "^$", "write": pattern, "read": ""}

    ambiguous = [grant("zz-conflict", f"^{index:02}$") for index in range(21)]
    ambiguous[0]["write"] = ".*"
    duplicate = grant("duplicate", ".*")
    before = {
        "vhosts": [{"name": "/"}],
        "users": [
            {
                "name": name,
                "tags": [],
                "password_hash": "fixture-only",
                "hashing_algorithm": "rabbit_password_hashing_sha256",
            }
            for name in [*names, "zz-conflict", "duplicate"]
        ],
        "permissions": [duplicate, duplicate, *ambiguous, ambiguous[0]],
        "topic_permissions": [],
    }
    after = {
        **before,
        "permissions": [duplicate, *ambiguous, *(grant(name, "^event$") for name in names)],
    }
    owner = _headers()
    response = test_app.post(
        _API, headers=owner, files=_files(before, after), data={"confirm_same_cluster": "true"}
    )
    assert response.status_code == 201, response.text
    report = response.json()
    assert report["permissionEvidence"]["ordinary"] == {
        "beforeGaps": ["ambiguous_declaration"],
        "afterGaps": ["ambiguous_declaration"],
    }
    path = f"{_API}/{report['comparisonId']}"
    first = test_app.get(f"{path}/changes", params={"category": "principals"}, headers=owner).json()
    last = test_app.get(
        f"{path}/changes", params={"category": "principals", "offset": 20}, headers=owner
    ).json()
    assert first["total"] == last["total"] == 21
    assert [item["name"] for item in first["items"]] == names
    (conflict,) = last["items"]
    assert conflict["name"] == "zz-conflict"
    assert conflict["before"]["ordinaryGrants"] == conflict["after"]["ordinaryGrants"] == 1
    assert conflict["before"]["ordinaryWildcards"] == conflict["after"]["ordinaryWildcards"] == 0
    assert conflict["ordinaryRowCount"] == 43
    query = {"kind": "ordinary", "limit": 20}
    detail = test_app.get(f"{path}/principals/20", params=query, headers=owner).json()
    assert detail["total"] == 43
    assert detail["items"][0]["change"] == "ambiguous"
    assert detail["items"][0]["fields"] == []
    assert detail["items"][1]["candidateNumber"] == 1
    assert detail["items"][1]["patterns"][1]["isWildcard"] is True
    next_detail = test_app.get(
        f"{path}/principals/20", params={**query, "offset": 20}, headers=owner
    ).json()
    assert next_detail["items"][0]["side"] == "before"
    assert next_detail["items"][2]["side"] == "after"
    assert next_detail["items"][2]["candidateNumber"] == 1
    first_principal = test_app.get(f"{path}/principals/0", params=query, headers=owner).json()
    (added,) = first_principal["items"]
    assert added["change"] == "added"
    assert added["vhost"] == "/"
    assert added["fields"][1]["after"] == "^event$"
    repository = get_job_scheduler().result_repository
    repository.reap_reports(datetime.now(UTC) + timedelta(hours=5))
    assert test_app.get(f"{path}/principals/20", params=query, headers=owner).status_code == 404


def test_independent_permission_gaps_survive_an_empty_principal_page(test_app: TestClient) -> None:
    before = {
        "vhosts": [{"name": "/"}],
        "users": [],
        "permissions": [
            {"user": "grant-only", "vhost": "/", "configure": "", "write": ".*", "read": ""}
        ],
        "topic_permissions": [],
    }
    after = {"vhosts": [{"name": "/"}], "permissions": [], "topic_permissions": []}
    del after["permissions"]
    owner = _headers()
    result = test_app.post(
        _API, files=_files(before, after), headers=owner, data={"confirm_same_cluster": "true"}
    )
    assert result.status_code == 201, result.text
    report = result.json()
    summary = next(item for item in report["categories"] if item["category"] == "principals")
    assert summary["count"] == 0 and summary["indeterminate"] is True
    assert report["permissionEvidence"] == {
        "ordinary": {"beforeGaps": [], "afterGaps": ["permissions_not_captured"]},
        "topic": {"beforeGaps": [], "afterGaps": []},
        "users": {"beforeGaps": [], "afterGaps": ["users_not_captured"]},
    }


def test_confirmed_identity_only_fills_missing_broker_ids(test_app: TestClient) -> None:
    before, after = _definitions(), _definitions()
    owner = _headers()
    for present in (True, False):
        after["global_parameters"] = []
        if not present:
            before["global_parameters"] = []
        denied = test_app.post(_API, headers=owner, files=_files(before, after))
        assert denied.status_code == 422
        assert denied.json()["error"]["code"] == "comparison_confirmation_required"
        accepted = test_app.post(
            _API,
            headers=owner,
            files=_files(before, after),
            data={"confirm_same_cluster": "true"},
        )
        assert accepted.status_code == 201, accepted.text
        assert accepted.json()["clusterIdentity"] == "confirmed"


@pytest.mark.parametrize("within_capture", [False, True])
def test_conflicting_captured_ids_are_rejected_even_with_confirmation(
    test_app: TestClient, staged_dirs: list[Path], within_capture: bool
) -> None:
    before, after = _definitions(), _definitions()
    if not within_capture:
        after["global_parameters"].clear()
    after["global_parameters"].append({"name": "internal_cluster_id", "value": "conflicting-id"})
    response = test_app.post(
        _API,
        headers=_headers(),
        files=_files(before, after),
        data={"confirm_same_cluster": "true"},
    )
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "comparison_cluster_conflict"
    assert "conflicting-id" not in response.text
    assert staged_dirs and not staged_dirs[0].exists()
    assert get_job_scheduler().result_repository.accounted_bytes == 0


def test_declaration_fields_and_observed_policy_changes_are_allowlisted(
    test_app: TestClient,
) -> None:
    before, after = _definitions("policy-inventory"), _definitions("policy-inventory")
    after["policies"][1]["definition"]["fixture-private"] = "after-private-marker"
    old_queues = json.loads((_FIXTURES / "policy-inventory.queues.json").read_text())
    new_queues = json.loads((_FIXTURES / "policy-inventory.queues.json").read_text())
    new_queues[0]["policy"] = None
    exchanges = json.loads((_FIXTURES / "policy-inventory.exchanges.json").read_text())
    files = _files(before, after)
    files.update(
        {
            "before_queues_file": _part(old_queues),
            "after_queues_file": _part(new_queues),
            "before_exchanges_file": _part(exchanges),
            "after_exchanges_file": _part(exchanges),
        }
    )
    owner = _headers()
    response = test_app.post(
        _API,
        headers=owner,
        files=files,
        data={
            "before_in_cluster_amqp_host": [" rabbitmq.internal ", "second.internal"],
            "after_in_cluster_amqp_host": "after.internal",
        },
    )
    assert response.status_code == 201, response.text
    base = f"{_API}/{response.json()['comparisonId']}/changes"
    declaration = test_app.get(f"{base}?category=regular_policies", headers=owner)
    assert declaration.json()["items"] == [
        {
            "type": "declaration",
            "change": "attributes",
            "vhost": "/east",
            "name": "shared",
            "changedFields": ["definition"],
            "indeterminateFields": [],
        }
    ]
    selection = test_app.get(f"{base}?category=policy_selections&limit=1", headers=owner)
    assert selection.json()["items"] == [
        {
            "type": "policy_selection",
            "change": "changed",
            "policyKind": "regular",
            "resource": {"vhost": "/east", "name": "events", "kind": "queue"},
            "before": {"status": "selected", "policyName": "shared"},
            "after": {"status": "no_selection", "policyName": None},
        }
    ]
    assert "after-private-marker" not in declaration.text
    assert "fixture-private" not in declaration.text
    assert "rabbitmq.internal" not in response.text


def test_effective_policy_settings_compare_values_under_the_same_selections(
    test_app: TestClient,
) -> None:
    before, after = _definitions("policy-inventory"), _definitions("policy-inventory")
    for capture, ttl, byte_limit in ((before, 3_600_000, 100_000), (after, 60_000, 80_000)):
        capture["policies"][1]["definition"].update(
            {"message-ttl": ttl, "max-length-bytes": byte_limit}
        )
        capture["parameters"][0]["value"]["definition"]["max-length-bytes"] = 50_000
    queues = json.loads((_FIXTURES / "policy-inventory.queues.json").read_text())
    exchanges = json.loads((_FIXTURES / "policy-inventory.exchanges.json").read_text())
    files = _files(before, after)
    for side in ("before", "after"):
        files[f"{side}_queues_file"] = _part(queues)
        files[f"{side}_exchanges_file"] = _part(exchanges)

    owner = _headers()
    response = test_app.post(_API, headers=owner, files=files)
    assert response.status_code == 201, response.text
    report = response.json()
    path = f"{_API}/{report['comparisonId']}/changes"
    selection = test_app.get(path, headers=owner, params={"category": "policy_selections"}).json()
    assert all(row["change"] == "unavailable" for row in selection["items"])
    policy = test_app.get(path, headers=owner, params={"category": "regular_policies"}).json()
    assert [(row["vhost"], row["name"], row["changedFields"]) for row in policy["items"]] == [
        ("/east", "shared", ["definition"])
    ]

    category = "effective_queue_settings"
    result = test_app.get(path, headers=owner, params={"category": category, "limit": 100})
    assert result.status_code == 200, result.text
    assert result.headers["Cache-Control"] == "no-store"
    rows = result.json()["items"]
    changed = [row for row in rows if row["change"] == "changed"]
    (ttl,) = changed
    assert ttl["type"] == "effective_queue_setting"
    assert ttl["queue"] == {"vhost": "/east", "name": "events"}
    assert ttl["setting"] == "message_ttl_ms"
    for side, value in (("before", "3600000"), ("after", "60000")):
        assert ttl[side] == {
            "status": "known",
            "value": value,
            "evidence": [
                {
                    "source": "regular_policy",
                    "policyName": "shared",
                    "value": value,
                    "valueOmitted": False,
                }
            ],
            "uncertainties": [],
        }
    assert not any(
        row["queue"] == ttl["queue"] and row["setting"] == "max_length_bytes" for row in rows
    )
    assert "opaque-policy-value" not in result.text
    first = test_app.get(path, headers=owner, params={"category": category, "limit": 1}).json()
    second = test_app.get(
        path, headers=owner, params={"category": category, "limit": 1, "offset": 1}
    ).json()
    assert first["items"] == rows[:1] == [ttl]
    assert second["items"] == rows[1:2] and second["items"][0]["change"] == "unavailable"
    assert first["total"] == second["total"] == len(rows)
    summary = next(item for item in report["categories"] if item["category"] == category)
    assert summary["indeterminate"] and summary["count"] == len(rows)
    assert test_app.get(path, headers=_headers(), params={"category": category}).status_code == 404


def test_effective_settings_preserve_precision_and_sdk_states(test_app: TestClient) -> None:
    before, after = _definitions("queue-limits"), _definitions("queue-limits")
    after["policies"][0]["definition"]["max-length"] = 200
    after["queues"][1]["arguments"].update({"x-expires": 45_000, "x-max-length-bytes": 0})
    after["queues"][1]["arguments"]["x-overflow"] = "drop-head"
    after["queues"][2]["arguments"].update(
        {"x-max-age": "1h", "x-max-length-bytes": 9_007_199_254_740_995}
    )
    after["queues"][3]["arguments"]["x-max-age"] = "3h"
    after["queues"][4]["arguments"] = {"x-queue-type": "classic", "x-dead-letter-exchange": ""}
    before_queues = json.loads((_FIXTURES / "queue-limits.queues.json").read_text())
    after_queues = json.loads((_FIXTURES / "queue-limits.queues.json").read_text())
    after_queues[0]["effective_policy_definition"]["max-length"] = 200
    after_queues[1]["arguments"]["x-overflow"] = "drop-head"
    after_queues[4].update({"type": "classic", "arguments": {"x-queue-type": "classic"}})
    files = _files(before, after)
    for side, queues in (("before", before_queues), ("after", after_queues)):
        files[f"{side}_queues_file"] = _part(queues)
        files[f"{side}_exchanges_file"] = _part([])

    owner = _headers()
    response = test_app.post(_API, headers=owner, files=files)
    assert response.status_code == 201, response.text
    result = test_app.get(
        f"{_API}/{response.json()['comparisonId']}/changes",
        headers=owner,
        params={"category": "effective_queue_settings", "limit": 100},
    )
    assert result.status_code == 200, result.text
    assert "opaque-invalid-duration" not in result.text
    rows = {
        (row["queue"]["vhost"], row["queue"]["name"], row["setting"]): row
        for row in result.json()["items"]
    }
    for setting, left, right in (
        ("queue_expiry_ms", "30000", "45000"),
        ("max_length_bytes", "8192", "0"),
        ("overflow", "reject-publish", "drop-head"),
    ):
        row = rows[("/ops", "events", setting)]
        assert row["change"] == "changed"
        assert (row["before"]["value"], row["after"]["value"]) == (left, right)
    assert rows[("/payments", "events", "max_length")]["after"]["value"] == "200"
    age = rows[("/payments", "events-archive", "stream_max_age_ms")]
    assert (age["before"]["value"], age["after"]["value"]) == ("7200000", "3600000")
    assert "1h" in [item["value"] for item in age["after"]["evidence"]]
    byte_limit = rows[("/payments", "events-archive", "stream_max_length_bytes")]
    assert (byte_limit["before"]["value"], byte_limit["after"]["value"]) == (
        "9007199254740993",
        "9007199254740995",
    )
    unresolved = rows[("/ops", "opaque-retention", "stream_max_age_ms")]
    assert unresolved["change"] == "unavailable"
    assert unresolved["before"]["status"] == "unknown"
    assert unresolved["before"]["evidence"][0]["valueOmitted"] is True
    assert unresolved["after"]["value"] == "10800000"
    dlx = rows[("/ops", "unbounded", "dead_letter_exchange")]
    assert dlx["change"] == "changed"
    assert dlx["before"]["status"] == "not_applicable"
    assert dlx["after"]["status"] == "known" and dlx["after"]["value"] == ""
    assert dlx["after"]["evidence"][0]["value"] == ""
    ttl = rows[("/ops", "unbounded", "message_ttl_ms")]
    assert (ttl["before"]["status"], ttl["after"]["status"]) == ("not_applicable", "unset")


def test_validation_and_aggregate_limit_share_upload_boundaries(
    test_app: TestClient, staged_dirs: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    owner = _headers()
    definitions = _definitions()
    files = _files(definitions, definitions)
    incomplete = test_app.post(_API, headers=owner, files={**files, "after_queues_file": _part([])})
    assert incomplete.status_code == 422
    assert incomplete.json()["error"]["code"] == "comparison_after_observations_incomplete"
    invalid = test_app.post(
        _API, headers=owner, files=_files(definitions, {"private": "capture-secret"})
    )
    assert invalid.status_code == 400
    assert invalid.json()["error"]["code"] == "comparison_after_invalid"
    assert "capture-secret" not in invalid.text
    assert staged_dirs and not staged_dirs[0].exists()
    with monkeypatch.context() as limited:
        limited.setenv("RABBITMQ_CAPTURE_MAX_UPLOAD_BYTES", str(2 * len(_part(definitions)[1]) - 1))
        configure_capture_uploads()
        try:
            assert test_app.post(_API, headers=owner, files=files).status_code == 413
            assert len(staged_dirs) == 1
        finally:
            limited.delenv("RABBITMQ_CAPTURE_MAX_UPLOAD_BYTES")
            configure_capture_uploads()


def test_comparison_respects_result_quota_and_removes_staged_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, staged_dirs: list[Path]
) -> None:
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_MAX_BYTES", "1")
    with TestClient(app) as client:
        response = client.post(
            _API, headers=_headers(), files=_files(_definitions(), _definitions())
        )
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "result_storage_full"
        scheduler = get_job_scheduler()
        assert scheduler.compute_slots.leased == 0
        assert scheduler.result_repository.accounted_bytes == 0
        assert list(scheduler.result_repository.root.iterdir()) == []
    assert staged_dirs and not staged_dirs[0].exists()


def _block_child(request: ComparisonRequest, _connection: Connection) -> None:
    assert request.before.definitions_path.exists()
    assert request.after.definitions_path.exists()
    (request.before.definitions_path.parent / "child-started").touch()
    while True:
        time.sleep(0.1)


def test_disconnected_request_reaps_child_and_removes_both_staged_captures(
    test_app: TestClient, monkeypatch: pytest.MonkeyPatch, staged_dirs: list[Path]
) -> None:
    monkeypatch.setattr(comparison_routes, "compare_capture_child", _block_child)
    sent: list[Message] = []
    request = test_app.build_request(
        "POST", _API, files=_files(_definitions(), _definitions()), headers=_headers()
    )
    body = request.read()
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": _API,
        "raw_path": _API.encode(),
        "query_string": b"",
        "headers": [(name.lower(), value) for name, value in request.headers.raw],
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 40000),
    }
    body_received = False

    async def receive() -> Message:
        nonlocal body_received
        if not body_received:
            body_received = True
            return {"type": "http.request", "body": body, "more_body": False}
        if staged_dirs and (staged_dirs[0] / "before/child-started").exists():
            return {"type": "http.disconnect"}
        await asyncio.Event().wait()
        raise AssertionError("the request probe should cancel this receive")

    async def send(message: Message) -> None:
        sent.append(message)

    async def run() -> None:
        await asyncio.wait_for(app(scope, receive, send), timeout=10)

    asyncio.run(run())
    assert (
        next(message["status"] for message in sent if message["type"] == "http.response.start")
        == 499
    )
    assert staged_dirs and not staged_dirs[0].exists()
    scheduler = get_job_scheduler()
    assert scheduler.compute_slots.leased == scheduler.active_process_count() == 0
    assert list(scheduler.result_repository.root.iterdir()) == []
