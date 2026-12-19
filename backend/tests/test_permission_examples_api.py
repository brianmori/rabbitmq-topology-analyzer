import json
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from core.security import AppRole, AuthMode, Principal, get_principal
from core.session import OwnerContext
from jobs.runtime import get_job_scheduler
from main import app

if TYPE_CHECKING:
    from collections.abc import Iterator

_STATIC = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
_FIXTURE = "permission-example.definitions.json"
_EXPLAIN = "/api/topology/principals/explain"
_COMPARE = "/api/capture-comparisons"
_PRINCIPAL = "svc/permission-check +"
_HASH = "fixture-only-hash-marker"
_SCOPE = {"principal": _PRINCIPAL, "vhost": "/events"}
_PUBLISH = {
    **_SCOPE,
    "operation": "basic.publish",
    "exchange": "events",
    "routingKey": "orders.cancelled",
}


def _capture() -> dict:
    return json.loads((_STATIC / _FIXTURE).read_text())


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    (tmp_path / _FIXTURE).write_bytes((_STATIC / _FIXTURE).read_bytes())
    (tmp_path / "manifest.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "analyses": [
                    {
                        "analysisId": "shared",
                        "label": "AMQP permissions",
                        "clusters": [{"definitionsPath": _FIXTURE}],
                    }
                ],
            }
        )
    )
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(tmp_path))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    monkeypatch.setenv("RABBITMQ_AUTH_MODE", "none")
    with TestClient(app) as session:
        yield session


def _owner() -> dict[str, str]:
    return {"X-Session-Token": str(uuid4())}


def _file(capture: dict) -> tuple[str, bytes, str]:
    return "definitions.json", json.dumps(capture).encode(), "application/json"


def _shared(client: TestClient) -> dict[str, str]:
    result = client.get("/api/topology", params={"source": "static", "analysis_id": "shared"})
    assert result.status_code == 200
    assert _PRINCIPAL not in result.text and _HASH not in result.text
    return {
        "source": "static",
        "analysisId": "shared",
        "snapshotRevision": result.json()["snapshotRevision"],
    }


def _upload(client: TestClient, owner: dict[str, str], capture: dict) -> dict[str, str]:
    response = client.post(
        "/api/definitions/upload",
        headers=owner,
        data={"analysis_id": "private"},
        files={"definitions_file": _file(capture)},
    )
    assert response.status_code == 201, response.text
    return {
        "source": "session",
        "analysisId": "private",
        "snapshotRevision": response.json()["analysis"]["snapshotRevision"],
    }


def _result(
    client: TestClient, snapshot: dict, example: dict, owner: dict[str, str] | None = None
) -> dict:
    response = client.post(_EXPLAIN, headers=owner, json={**snapshot, "example": example})
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json()["snapshotRevision"] == snapshot["snapshotRevision"]
    for private in (_PRINCIPAL, _HASH, "hidden-raw-record", "nodeId", '"candidates"'):
        assert private not in response.text
    return response.json()["explanation"]


async def _viewer() -> Principal:
    return Principal("anonymous", frozenset({AppRole.VIEWER}), AuthMode.NONE)


def test_viewer_explains_exact_snapshot_and_sees_ordered_commands(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    owner = _owner()
    private = _upload(client, owner, _capture())
    monkeypatch.setitem(app.dependency_overrides, get_principal, _viewer)
    shared = _shared(client)
    result = _result(client, shared, _PUBLISH)
    assert result["status"] == "fail" and result["applicability"] == "applicable"
    ordinary, topic = result["checks"]
    assert ordinary == {
        "resource": {"vhost": "/events", "name": "events", "kind": "exchange"},
        "grantKind": "ordinary",
        "field": "write",
        "subject": "events",
        "subjectOmitted": False,
        "pattern": ".*",
        "patternOmitted": False,
        "status": "match",
        "gaps": [],
    }
    assert topic["grantKind"] == "topic" and topic["field"] == "write"
    assert topic["status"] == "no_match" and topic["subject"] == "orders.cancelled"
    assert topic["pattern"] == r"^orders\.created$"
    consume = _result(
        client, private, {**_SCOPE, "operation": "basic.consume", "queue": "inbox"}, owner
    )
    assert consume["status"] == "pass" and consume["applicability"] == "applicable"
    (read,) = consume["checks"]
    assert (read["field"], read["subject"], read["resource"]["kind"]) == ("read", "inbox", "queue")
    bind = {**_PUBLISH, "operation": "queue.bind", "queue": "inbox", "routingKey": "orders.bound"}
    result = _result(client, shared, bind)
    assert result["status"] == "pass" and result["applicability"] == "applicable"
    assert [(row["grantKind"], row["field"], row["subject"]) for row in result["checks"]] == [
        ("ordinary", "write", "inbox"),
        ("ordinary", "read", "events"),
        ("topic", "read", "orders.bound"),
    ]
    default = _result(client, shared, {**_PUBLISH, "exchange": "", "routingKey": ""})
    assert default["status"] == "pass"
    assert (
        default["checks"][0]["resource"]["name"] == ""
        and default["checks"][0]["subject"] == "amq.default"
    )
    assert _result(client, shared, {**bind, "exchange": ""})["applicability"] == "inapplicable"
    unspecified = _result(client, shared, {**_PUBLISH, "routingKey": None})
    assert unspecified["checks"][1]["subject"] is None and "key_not_supplied" in unspecified["gaps"]
    empty = _result(client, shared, {**_PUBLISH, "routingKey": ""})
    assert empty["checks"][1]["subject"] == "" and "key_not_supplied" not in empty["gaps"]

    payload = {**private, "example": _PUBLISH}
    assert client.post(_EXPLAIN, json=payload, headers=_owner()).status_code == 404
    stale = client.post(
        _EXPLAIN, json={**payload, "snapshotRevision": "sha256:" + "0" * 64}, headers=owner
    )
    assert (
        stale.status_code == 409 and stale.json()["error"]["code"] == "snapshot_revision_mismatch"
    )
    unknown = client.post(
        _EXPLAIN, json={**shared, "example": {**_PUBLISH, "principal": _PRINCIPAL.lower() + " "}}
    )
    assert (
        unknown.status_code == 404
        and unknown.json()["error"]["code"] == "captured_principal_not_found"
    )
    export = client.get(
        "/api/topology/export",
        params={
            "source": "static",
            "analysis_id": "shared",
            "snapshot_revision": shared["snapshotRevision"],
        },
    )
    assert export.status_code == 200 and _PRINCIPAL not in export.text and _HASH not in export.text


@pytest.mark.parametrize(
    ("condition", "status", "applicability", "gap"),
    [
        ("internal", "undetermined", "inapplicable", "internal_exchange"),
        ("internal_missing", "undetermined", "undetermined", "exchange_internal_not_captured"),
        ("version", "undetermined", "undetermined", "unsupported_broker_version"),
        ("pattern", "undetermined", "applicable", "unsupported_pattern"),
        ("conflict", "undetermined", "applicable", "conflicting_grants"),
        ("redacted", "undetermined", "applicable", "opaque_pattern"),
        ("known_hash", "pass", "applicable", None),
    ],
)
def test_permission_evidence_survives_spawned_topology_transfer(
    client: TestClient,
    condition: str,
    status: str,
    applicability: str,
    gap: str | None,
) -> None:
    owner = _owner()
    capture = _capture()
    grant = capture["topic_permissions"][0]
    example = dict(_PUBLISH)
    match condition:
        case "internal":
            capture["exchanges"][0]["internal"] = True
        case "internal_missing":
            del capture["exchanges"][0]["internal"]
        case "version":
            capture["rabbitmq_version"] = "3.13.0"
        case "pattern":
            grant["write"] = "^orders.*$"
        case "conflict":
            capture["topic_permissions"].append({**grant, "write": ".*"})
        case "redacted":
            grant["write"] = "^amqps://private:secret@example.invalid$"
        case "known_hash":
            grant["write"] = f"^{_HASH}$"
            example["routingKey"] = _HASH
    snapshot = _upload(client, owner, capture)
    result = _result(client, snapshot, example, owner)
    assert (result["status"], result["applicability"]) == (status, applicability)
    if gap:
        assert gap in result["gaps"]
    if condition in {"redacted", "known_hash"}:
        topic = result["checks"][1]
        assert topic["pattern"] is None and topic["patternOmitted"]
        assert "example.invalid" not in json.dumps(result)
        if condition == "known_hash":
            assert topic["subject"] is None and topic["subjectOmitted"]
    if condition == "conflict":
        assert result["checks"][1]["pattern"] is None and not result["checks"][1]["patternOmitted"]


@pytest.mark.parametrize(
    ("after_section", "expected_status", "changed"),
    [
        ("removed", "pass", True),
        ("omitted", "undetermined", None),
        ("same", "fail", False),
    ],
)
def test_comparison_models_the_same_permission_example_and_retains_only_safe_evidence(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    after_section: str,
    expected_status: str,
    changed: bool | None,
) -> None:
    before, after = _capture(), _capture()
    if after_section == "removed":
        after["topic_permissions"] = []
    if after_section == "omitted":
        del after["topic_permissions"]
    owner = _owner()
    files = {"before_definitions_file": _file(before), "after_definitions_file": _file(after)}
    data = {"permission_operation": json.dumps(_PUBLISH)}
    response = client.post(_COMPARE, headers=owner, files=files, data=data)
    assert response.status_code == 201, response.text
    assert response.headers["Cache-Control"] == "no-store"
    summary = response.json()
    explanation = summary["permissionOperation"]
    assert explanation["changed"] is changed
    assert (explanation["before"]["status"], explanation["after"]["status"]) == (
        "fail",
        expected_status,
    )
    if after_section == "omitted":
        assert "topic_permissions_not_captured" in explanation["after"]["gaps"]
    if after_section == "removed":
        assert explanation["after"]["checks"][1]["status"] == "no_additional_topic_grant"
    report_id = summary["comparisonId"]
    with get_job_scheduler().result_repository.open_report(
        report_id,
        OwnerContext("anonymous", owner["X-Session-Token"]),
    ) as (file, _):
        retained = file.read()
    for private in (_HASH, "hidden-raw-record", '"candidates"', '"question"', '"nodeId"'):
        assert private.encode() not in retained and private not in response.text
    page = f"{_COMPARE}/{report_id}/changes?category=queues"
    assert client.get(page, headers=owner).status_code == 200
    assert client.get(page, headers=_owner()).status_code == 404
    monkeypatch.setitem(app.dependency_overrides, get_principal, _viewer)
    assert client.post(_COMPARE, headers=owner, files=files, data=data).status_code == 403
    assert client.get(page, headers=owner).status_code == 403


def test_permission_example_validation_is_safe_and_optional(client: TestClient) -> None:
    snapshot = _shared(client)
    unexpected = {
        **_PUBLISH,
        "operation": "basic.consume",
        "queue": "inbox",
        "exchange": "amqps://private",
    }
    invalid = client.post(_EXPLAIN, json={**snapshot, "example": unexpected})
    assert invalid.status_code == 422 and "amqps://private" not in invalid.text
    query = client.post(f"{_EXPLAIN}?principal=private", json={**snapshot, "example": _PUBLISH})
    assert query.status_code == 422
    capture = _capture()
    owner = _owner()
    files = {"before_definitions_file": _file(capture), "after_definitions_file": _file(capture)}
    malformed = client.post(
        _COMPARE, headers=owner, files=files, data={"permission_operation": json.dumps(unexpected)}
    )
    assert malformed.status_code == 422
    assert malformed.json()["error"]["code"] == "comparison_permission_operation_invalid"
    assert "amqps://private" not in malformed.text
    omitted = client.post(_COMPARE, headers=owner, files=files)
    assert omitted.status_code == 201 and omitted.json()["permissionOperation"] is None
