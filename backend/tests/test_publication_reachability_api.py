import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from core.security import AppRole, AuthMode, Principal, get_principal
from core.session import OwnerContext
from core.state import delete_owner_session_analyses
from jobs.runtime import get_job_scheduler
from main import app

if TYPE_CHECKING:
    from collections.abc import Iterator

    from httpx import Response

_FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "frontend/e2e/fixtures/static/publication-reachability.definitions.json"
)
_PATH = "/api/topology/principals/publication-reachability"
_COMPARE = "/api/capture-comparisons"
_EXAMPLE = {
    "operation": "basic.publish",
    "principal": "svc/publication +",
    "vhost": "/events",
    "exchange": "events",
    "routingKey": "orders",
}


def _capture() -> dict:
    return json.loads(_FIXTURE.read_text())


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    (tmp_path / "capture.json").write_bytes(_FIXTURE.read_bytes())
    (tmp_path / "manifest.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "analyses": [
                    {
                        "analysisId": "publication",
                        "label": "Publication",
                        "clusters": [{"definitionsPath": "capture.json"}],
                    },
                ],
            }
        )
    )
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(tmp_path))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    monkeypatch.setenv("RABBITMQ_AUTH_MODE", "none")
    with TestClient(app) as test_client:
        yield test_client


def _owner() -> dict[str, str]:
    return {"X-Session-Token": str(uuid4())}


@pytest.fixture
def session_owner() -> Iterator[dict[str, str]]:
    headers = _owner()
    try:
        yield headers
    finally:
        delete_owner_session_analyses(OwnerContext("anonymous", headers["X-Session-Token"]))


def _file(value: object) -> tuple[str, bytes, str]:
    return "capture.json", json.dumps(value).encode(), "application/json"


def _upload(
    client: TestClient, owner: dict, capture: dict, exchanges: list[dict] | None = None
) -> dict:
    files = {"definitions_file": _file(capture)}
    if exchanges is not None:
        files.update(queues_file=_file([]), exchanges_file=_file(exchanges))
    upload = client.post(
        "/api/definitions/upload", headers=owner, data={"analysis_id": "private"}, files=files
    )
    assert upload.status_code == 201, upload.text
    return {
        "source": "session",
        "analysisId": "private",
        "snapshotRevision": upload.json()["analysis"]["snapshotRevision"],
    }


async def _viewer() -> Principal:
    return Principal("anonymous", frozenset({AppRole.VIEWER}), AuthMode.NONE)


def test_viewer_publication_pages_real_sdk_verdicts_and_exact_graph_ids(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, session_owner: dict[str, str]
) -> None:
    owner = session_owner
    private = _upload(client, owner, _capture())
    monkeypatch.setitem(app.dependency_overrides, get_principal, _viewer)
    graph = client.get("/api/topology?source=static&analysis_id=publication")
    revision = graph.json()["snapshotRevision"]
    query = {
        "source": "static",
        "analysisId": "publication",
        "snapshotRevision": revision,
        "example": _EXAMPLE,
        "limit": 1,
    }
    first = client.post(_PATH, json=query)
    last = client.post(_PATH, json={**query, "offset": 1})
    assert first.status_code == last.status_code == 200
    assert first.headers["Cache-Control"] == "no-store"
    result = first.json()
    assert result["snapshotRevision"] == revision
    assert result["publication"]["reachableCount"] == result["publication"]["establishedCount"] == 1
    assert (
        not result["publication"]["openBranch"] and result["publication"]["conditionalCount"] == 0
    )
    assert result["publication"]["permission"]["status"] == "pass"
    assert result["publication"]["permission"]["applicability"] == "applicable"
    (a,), (b,) = result["page"]["items"], last.json()["page"]["items"]
    assert (a["queue"]["name"], a["status"], a["structural"]) == ("A", "reachable", "established")
    assert (b["queue"]["name"], b["status"], b["structural"]) == ("B", "unreachable", None)
    graph_a = next(node for node in graph.json()["nodes"] if node["data"]["name"] == "A")
    assert a["nodeId"] == graph_a["id"]
    assert _EXAMPLE["principal"] not in first.text and _EXAMPLE["principal"] not in graph.text
    filesafe = client.get(
        "/api/topology/export",
        params={"source": "static", "analysis_id": "publication", "snapshot_revision": revision},
    )
    assert filesafe.status_code == 200 and _EXAMPLE["principal"] not in filesafe.text
    assert (
        client.post(_PATH, headers=owner, json={**private, "example": _EXAMPLE}).status_code == 200
    )
    assert (
        client.post(_PATH, headers=_owner(), json={**private, "example": _EXAMPLE}).status_code
        == 404
    )
    assert (
        client.post(_PATH, json={**query, "snapshotRevision": "sha256:" + "0" * 64}).status_code
        == 409
    )
    assert (
        client.post(
            _PATH, json={**query, "example": {**_EXAMPLE, "principal": "unknown"}}
        ).status_code
        == 404
    )


@pytest.mark.parametrize("broker_version", ["4.3.9", "4.4.0", "4.4.1", "4.4.2", "4.4.3"])
def test_viewer_publication_preserves_the_sdk_broker_version_boundary(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    session_owner: dict[str, str],
    broker_version: str,
) -> None:
    capture = {**_capture(), "rabbitmq_version": broker_version}
    snapshot = _upload(client, session_owner, capture)
    monkeypatch.setitem(app.dependency_overrides, get_principal, _viewer)
    query = {**snapshot, "example": _EXAMPLE, "limit": 1}
    response = client.post(_PATH, json=query, headers=session_owner)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["snapshotRevision"] == snapshot["snapshotRevision"]
    publication = result["publication"]
    (row,) = result["page"]["items"]
    assert (row["queue"]["name"], row["structural"]) == ("A", "established")
    assert publication["establishedCount"] == 1
    if broker_version == "4.4.3":
        assert row["status"] == publication["permission"]["status"] == "undetermined"
        assert publication["permission"]["gaps"] == ["unsupported_broker_version"]
        assert publication["reachableCount"] == 0
    else:
        assert row["status"] == "reachable"
        assert publication["permission"]["status"] == "pass"
        assert publication["permission"]["gaps"] == []
        assert publication["reachableCount"] == 1
    if broker_version == "4.4.2":
        # The v3 revision of the same bytes when the SDK left permission undetermined.
        old_revision = "sha256:a4c7df4dd8ed918dc3f7a9ab1f55e3ca1ccbe13615abd8dcb7a9737264eb2ef2"
        stale = client.post(
            _PATH, json={**query, "snapshotRevision": old_revision}, headers=session_owner
        )
        assert stale.status_code == 409
        assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
    assert "fixture-publication-hash" not in response.text
    assert "hashing_algorithm" not in response.text


@pytest.mark.parametrize(
    ("variant", "status", "structural", "issue"),
    [
        ("missing_bindings", "undetermined", None, "bindings_not_captured"),
        ("denied", "unreachable", "established", None),
        ("missing_grants", "undetermined", "established", None),
        ("unspecified_key", "undetermined", "conditional", "routing_key_not_captured"),
        ("empty_key", "reachable", "established", None),
        ("default_exchange", "reachable", "established", None),
        ("conflicting_type", "undetermined", None, "conflicting_exchange_types"),
    ],
)
def test_publication_keeps_structural_and_permission_evidence_independent(
    client: TestClient,
    variant: str,
    status: str,
    structural: str | None,
    issue: str | None,
    session_owner: dict[str, str],
) -> None:
    capture, example, owner = _capture(), dict(_EXAMPLE), session_owner
    observations = None
    match variant:
        case "missing_bindings":
            del capture["bindings"]
        case "denied":
            capture["permissions"][0]["write"] = "^other$"
        case "missing_grants":
            del capture["permissions"]
        case "unspecified_key":
            example["routingKey"] = None
        case "empty_key":
            capture["bindings"][0]["routing_key"] = example["routingKey"] = ""
        case "default_exchange":
            example.update(exchange="", routingKey="A")
            capture["permissions"][0]["write"] = ".*"
        case "conflicting_type":
            observations = [{**capture["exchanges"][0], "type": "fanout", "policy": None}]
    query = {**_upload(client, owner, capture, observations), "example": example}
    response = client.post(_PATH, json=query, headers=owner)
    assert response.status_code == 200, response.text
    result = response.json()
    a, _ = result["page"]["items"]
    assert (a["queue"]["name"], a["status"], a["structural"]) == ("A", status, structural)
    if issue:
        issues = client.post(_PATH, json={**query, "kind": "issues", "limit": 1}, headers=owner)
        assert issues.status_code == 200 and issues.json()["page"]["items"][0]["reason"] == issue
    if variant == "denied":
        assert result["publication"]["permission"]["status"] == "fail"
        assert (
            result["publication"]["establishedCount"] == 1
            and result["publication"]["reachableCount"] == 0
        )
    if variant == "missing_bindings":
        assert result["publication"]["openBranch"] and result["publication"]["reachableCount"] == 0
    if variant == "missing_grants":
        assert "permissions_not_captured" in result["publication"]["permission"]["gaps"]


def test_observed_origin_and_sensitive_fields_are_safe_without_graph_association(
    client: TestClient, session_owner: dict[str, str]
) -> None:
    capture, owner = _capture(), session_owner
    origin = {**capture["exchanges"].pop(), "name": "observed-only", "policy": None}
    capture["bindings"] = []
    capture["permissions"][0]["write"] = ".*"
    private = _upload(client, owner, capture, [origin])
    params = {"source": "session", "analysis_id": "private"}
    graph = client.get("/api/topology", headers=owner, params=params)
    assert graph.status_code == 200 and "observed-only" not in graph.text
    query = {**private, "example": {**_EXAMPLE, "exchange": "observed-only"}}
    page = client.post(_PATH, headers=owner, json=query)
    assert page.status_code == 200
    summary = page.json()["publication"]
    assert summary["origin"] == {"vhost": "/events", "name": "observed-only", "kind": "exchange"}
    assert summary["permission"]["resources"][0]["captured"]
    assert "nodeId" not in summary["origin"]
    unsafe = "amqps://example.invalid/private"
    example = {**_EXAMPLE, "exchange": unsafe, "routingKey": "fixture-publication-hash"}
    hidden = client.post(_PATH, headers=owner, json={**query, "example": example})
    assert hidden.status_code == 200
    assert unsafe not in hidden.text and "fixture-publication-hash" not in hidden.text
    invalid = client.post(
        _PATH, headers=owner, json={**query, "example": {**example, "operation": "basic.consume"}}
    )
    assert invalid.status_code == 422 and unsafe not in invalid.text


def _compare(
    client: TestClient, owner: dict, before: dict, after: dict, example: dict | None = _EXAMPLE
) -> Response:
    return client.post(
        _COMPARE,
        headers=owner,
        files={"before_definitions_file": _file(before), "after_definitions_file": _file(after)},
        data={} if example is None else {"publication_reachability": json.dumps(example)},
    )


@pytest.mark.parametrize(
    ("variant", "classification", "before_status", "after_status"),
    [
        ("same", None, "reachable", "reachable"),
        ("gain", "gained", "unreachable", "reachable"),
        ("loss", "lost", "reachable", "unreachable"),
        ("missing_bindings", "undetermined", "undetermined", "reachable"),
        ("denied", "lost", "reachable", "unreachable"),
    ],
)
def test_comparison_uses_sdk_changes_and_keeps_each_side_structural_evidence(
    client: TestClient,
    variant: str,
    classification: str | None,
    before_status: str,
    after_status: str,
) -> None:
    before, after, owner = _capture(), _capture(), _owner()
    if variant != "same":
        after["bindings"].append({**after["bindings"][0], "destination": "B"})
    if variant == "loss":
        before, after = after, before
    if variant == "missing_bindings":
        del before["bindings"]
    if variant == "denied":
        before["bindings"] = after["bindings"]
        after["permissions"][0]["write"] = "^other$"
    response = _compare(client, owner, before, after)
    assert response.status_code == 201, response.text
    report = response.json()
    summary = report["publicationReachability"]
    path = f"{_COMPARE}/{report['comparisonId']}/changes"
    offset = 0 if variant == "same" else 1
    page = client.get(
        path, params={"category": "publication_queues", "offset": offset, "limit": 1}, headers=owner
    )
    assert page.status_code == 200
    assert page.json()["total"] == offset + 1
    (row,) = page.json()["items"]
    assert row["queue"]["name"] == ("A" if variant == "same" else "B")
    assert (row["before"], row["after"], row["change"]) == (
        before_status,
        after_status,
        classification,
    )
    assert "nodeId" not in page.text and "nodeId" not in response.text
    assert summary["gainedCount"] == (1 if variant == "gain" else 0)
    if variant == "missing_bindings":
        assert summary["before"]["openBranch"] and summary["undeterminedCount"] == 2
        first_issues = client.get(
            path, params={"category": "publication_before_issues"}, headers=owner
        )
        last_issues = client.get(
            path, params={"category": "publication_after_issues"}, headers=owner
        )
        assert first_issues.json()["items"][0]["reason"] == "bindings_not_captured"
        assert last_issues.json()["items"] == []
    if variant == "denied":
        assert row["beforeStructural"] == row["afterStructural"] == "established"
        assert summary["after"]["permission"]["status"] == "fail"
        assert summary["after"]["establishedCount"] == 2 and summary["after"]["reachableCount"] == 0
        assert summary["lostCount"] == 2
    if variant == "loss":
        assert summary["lostCount"] == 1


def test_publication_comparison_keeps_version_uncertainty_out_of_confirmed_gains(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = {**_capture(), "rabbitmq_version": "4.4.3"}
    after = {**before, "rabbitmq_version": "4.4.2"}
    owner = _owner()
    response = _compare(client, owner, before, after)
    assert response.status_code == 201, response.text
    report = response.json()
    assert report["clusterIdentity"] == "captured"
    summary = report["publicationReachability"]
    assert summary["gainedCount"] == summary["lostCount"] == 0
    assert summary["before"]["permission"]["gaps"] == ["unsupported_broker_version"]
    assert summary["before"]["permission"]["status"] == "undetermined"
    assert summary["after"]["permission"]["status"] == "pass"
    path = f"{_COMPARE}/{report['comparisonId']}/changes"
    params = {"category": "publication_queues", "limit": 1}
    page = client.get(path, params=params, headers=owner)
    assert page.status_code == 200, page.text
    (row,) = page.json()["items"]
    assert row == {
        "type": "publication_change",
        "queue": {"vhost": "/events", "name": "A", "kind": "queue"},
        "before": "undetermined",
        "after": "reachable",
        "beforeStructural": "established",
        "afterStructural": "established",
        "change": "undetermined",
    }
    for output in (response.text, page.text):
        assert "fixture-publication-hash" not in output and "nodeId" not in output
    assert client.get(path, params=params, headers=_owner()).status_code == 404
    monkeypatch.setitem(app.dependency_overrides, get_principal, _viewer)
    assert client.get(path, params=params, headers=owner).status_code == 403
    assert _compare(client, owner, before, after).status_code == 403


def test_publication_comparison_pages_remain_owned_and_expire(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    before, after, owner = _capture(), _capture(), _owner()
    for index in range(21):
        name = f"queue-{index:02}"
        after["queues"].append({**after["queues"][0], "name": name})
        after["bindings"].append({**after["bindings"][0], "destination": name})
    response = _compare(client, owner, before, after)
    assert response.status_code == 201, response.text
    report = response.json()
    path = f"{_COMPARE}/{report['comparisonId']}/changes?category=publication_queues"
    page = client.get(path, headers=owner).json()
    assert page["total"] == 22 and len(page["items"]) == 20
    rest = client.get(f"{path}&offset=20", headers=owner).json()
    assert [row["queue"]["name"] for row in rest["items"]] == ["queue-19", "queue-20"]
    assert "queue-20" not in json.dumps(report["publicationReachability"])
    assert client.get(path, headers=_owner()).status_code == 404
    with monkeypatch.context() as patch:
        patch.setitem(app.dependency_overrides, get_principal, _viewer)
        assert _compare(client, owner, before, after).status_code == 403
        assert client.get(path, headers=owner).status_code == 403
    repository = get_job_scheduler().result_repository
    repository.reap_reports(datetime.now(UTC) + timedelta(hours=5))
    assert client.get(path, headers=owner).status_code == 404
    assert repository.accounted_bytes == 0


def test_publication_comparison_is_opt_in_and_retains_only_safe_new_evidence(
    client: TestClient,
) -> None:
    capture, owner = _capture(), _owner()
    no_option = _compare(client, owner, capture, capture, example=None)
    assert no_option.status_code == 201 and no_option.json()["publicationReachability"] is None
    example = {**_EXAMPLE, "exchange": "amqps://example.invalid/private"}
    rejected = _compare(client, owner, capture, capture, {**example, "operation": "basic.consume"})
    assert (
        rejected.status_code == 422
        and rejected.json()["error"]["code"] == "comparison_publication_invalid"
    )
    assert example["exchange"] not in rejected.text
    response = _compare(client, owner, capture, capture, example)
    assert response.status_code == 201, response.text
    report = response.json()
    assert report["publicationReachability"]["before"]["origin"]["name"] is None
    repository = get_job_scheduler().result_repository
    with repository.open_report(
        report["comparisonId"], OwnerContext("anonymous", owner["X-Session-Token"])
    ) as (file, _):
        retained = file.read()
    assert example["exchange"].encode() not in retained and example["exchange"] not in response.text
    assert b"fixture-publication-hash" not in retained
