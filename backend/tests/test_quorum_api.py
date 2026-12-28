import json
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from core.security import AppRole, AuthMode, Principal, get_principal
from main import app

if TYPE_CHECKING:
    from collections.abc import Iterator

_CAPTURES = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
_RUNS = "/api/quorum-runs"
_BROKERS = ["rabbit@broker-a", "rabbit@broker-b", "rabbit@broker-c"]
_ASSIGNMENTS = [
    {"broker": broker, "domain": domain}
    for broker, domain in zip(_BROKERS, ("zone 1", "zone 1", "zone 2"), strict=True)
]


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[TestClient]:
    manifest = json.loads((_CAPTURES / "manifest.json").read_text())
    manifest["analyses"] = [
        entry for entry in manifest["analyses"] if entry["analysisId"] == "quorum-resilience"
    ]
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    definitions = json.loads((_CAPTURES / "quorum-resilience.definitions.json").read_text())
    definitions["rabbitmq_version"] = "4.4.2"
    (tmp_path / "quorum-resilience.definitions.json").write_text(json.dumps(definitions))
    for role in ("queues", "exchanges"):
        name = f"quorum-resilience.{role}.json"
        (tmp_path / name).write_bytes((_CAPTURES / name).read_bytes())
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(tmp_path))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("quorum-viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    with TestClient(app) as test_client:
        yield test_client


def _completed(
    client: TestClient,
    snapshot: dict[str, str],
    headers: dict[str, str],
    parameters: dict[str, Any],
) -> tuple[str, dict[str, Any]]:
    response = client.post(_RUNS, json={**snapshot, **parameters}, headers=headers)
    assert response.status_code == 202, response.text
    path = f"{_RUNS}/{response.json()['runId']}"
    deadline = time.monotonic() + 8
    while response.json()["status"] in {"queued", "running"}:
        assert time.monotonic() < deadline
        time.sleep(0.02)
        response = client.get(
            path, params={"snapshot_revision": snapshot["snapshotRevision"]}, headers=headers
        )
        assert response.status_code == 200, response.text
    assert response.json()["status"] == "succeeded", response.text
    return path, response.json()["result"]


def test_quorum_worker_reports_placement_and_hypothetical_majorities(client: TestClient) -> None:
    graph_response = client.get(
        "/api/topology", params={"source": "static", "analysis_id": "quorum-resilience"}
    )
    assert graph_response.status_code == 200, graph_response.text
    graph = graph_response.json()
    snapshot = {key: graph[key] for key in ("source", "analysisId", "snapshotRevision")}
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    graph_ids = {
        node["data"]["vhost"]: node["id"]
        for node in graph["nodes"]
        if node["data"]["name"] == "orders"
    }
    query = {"snapshot_revision": snapshot["snapshotRevision"]}

    def queue_page(path: str, offset: int) -> dict[str, Any]:
        response = client.get(
            f"{path}/queues", params={**query, "limit": 1, "offset": offset}, headers=headers
        )
        assert response.status_code == 200, response.text
        assert "opaque-placement-fixture" not in response.text
        page = response.json()
        assert page["total"] == 2
        assert page["offset"] == offset
        assert page["runId"] == path.rsplit("/", 1)[1]
        assert page["snapshotRevision"] == snapshot["snapshotRevision"]
        return page["items"][0]

    baseline, summary = _completed(client, snapshot, headers, {})
    assert summary == {
        "queueCount": 2,
        "brokerNodes": [*_BROKERS, "rabbit@broker-d"],
        "failedNodes": [],
        "failedDomains": [],
        "failureDomains": [],
    }
    known = queue_page(baseline, 1)
    assert known == {
        "nodeId": graph_ids["/payments"],
        "name": "orders",
        "vhost": "/payments",
        "members": _BROKERS,
        "leader": _BROKERS[0],
        "onlineMembers": _BROKERS,
        "requiredMajority": 2,
        "observedOnlineMajority": True,
        "observedFailureMargin": 1,
        "impact": None,
    }
    incomplete = queue_page(baseline, 0)
    assert incomplete == {
        "nodeId": graph_ids["/ops"],
        "name": "orders",
        "vhost": "/ops",
        "members": None,
        "leader": None,
        "onlineMembers": ["rabbit@broker-d"],
        "requiredMajority": None,
        "observedOnlineMajority": None,
        "observedFailureMargin": None,
        "impact": None,
    }

    headers["Idempotency-Key"] = str(uuid4())
    loss, summary = _completed(
        client, snapshot, headers, {"failedNodes": [_BROKERS[1], _BROKERS[0]]}
    )
    assert summary["failedNodes"] == _BROKERS[:2]
    assert queue_page(loss, 1) == {
        **known,
        "impact": {
            "leaderFailed": True,
            "failedMembers": _BROKERS[:2],
            "unmappedMembers": [],
            "memberMajorityAfterFailure": False,
            "observedOnlineMajorityAfterFailure": False,
            "observedFailureMarginAfterFailure": -1,
        },
    }
    assert queue_page(loss, 0) == {
        **incomplete,
        "impact": {
            "leaderFailed": None,
            "failedMembers": None,
            "unmappedMembers": None,
            "memberMajorityAfterFailure": None,
            "observedOnlineMajorityAfterFailure": None,
            "observedFailureMarginAfterFailure": None,
        },
    }

    replay = client.post(
        _RUNS, json={**snapshot, "failedNodes": [*_BROKERS[:2], _BROKERS[0]]}, headers=headers
    )
    assert replay.status_code == 200, replay.text
    assert loss.endswith(replay.json()["runId"])
    conflict = client.post(_RUNS, json={**snapshot, "failedNodes": _BROKERS[:1]}, headers=headers)
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "idempotency_key_reused"
    headers["Idempotency-Key"] = str(uuid4())
    invalid = client.post(
        _RUNS, json={**snapshot, "failedNodes": ["rabbit@classic-only"]}, headers=headers
    )
    assert invalid.status_code == 422
    assert invalid.json()["error"]["code"] == "quorum_broker_invalid"
    stale = client.get(
        f"{loss}/queues", params={"snapshot_revision": f"sha256:{'0' * 64}"}, headers=headers
    )
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
    other_owner = {**headers, "X-Session-Token": str(uuid4())}
    for path in (loss, f"{loss}/queues"):
        assert client.get(path, params=query, headers=other_owner).status_code == 404
    assert client.delete(loss, params=query, headers=other_owner).status_code == 404


def _snapshot(client: TestClient) -> dict[str, str]:
    graph = client.get(
        "/api/topology", params={"source": "static", "analysis_id": "quorum-resilience"}
    )
    assert graph.status_code == 200
    return {key: graph.json()[key] for key in ("source", "analysisId", "snapshotRevision")}


def _query(snapshot: dict[str, str]) -> dict[str, str]:
    return {"snapshot_revision": snapshot["snapshotRevision"]}


def test_domain_and_broker_loss_share_the_sdk_scenario_and_canonical_key(
    client: TestClient,
) -> None:
    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    parameters = {
        "failureDomains": _ASSIGNMENTS[::-1],
        "failedDomains": ["zone 1"],
        "failedNodes": [_BROKERS[0]],
    }
    path, summary = _completed(client, snapshot, headers, parameters)
    assert summary["failureDomains"] == _ASSIGNMENTS
    assert summary["failedDomains"] == ["zone 1"] and summary["failedNodes"] == _BROKERS[:1]
    query = {**_query(snapshot), "offset": "1", "limit": "1"}
    page = client.get(f"{path}/queues", params=query, headers=headers)
    assert page.status_code == 200
    assert page.headers["Cache-Control"] == "no-store"
    (payments,) = page.json()["items"]
    assert payments["vhost"] == "/payments"
    assert payments["requiredMajority"] == 2 and payments["observedFailureMargin"] == 1
    assert payments["impact"] == {
        "leaderFailed": True,
        "failedMembers": _BROKERS[:2],
        "unmappedMembers": [],
        "memberMajorityAfterFailure": False,
        "observedOnlineMajorityAfterFailure": False,
        "observedFailureMarginAfterFailure": -1,
    }
    replay = client.post(
        _RUNS,
        headers=headers,
        json={
            **snapshot,
            "failureDomains": _ASSIGNMENTS,
            "failedNodes": [_BROKERS[0], _BROKERS[0]],
            "failedDomains": ["zone 1", "zone 1"],
        },
    )
    assert replay.status_code == 200 and path.endswith(replay.json()["runId"])
    for change in (
        {"failedDomains": ["zone 2"]},
        {"failureDomains": [_ASSIGNMENTS[0], _ASSIGNMENTS[2]]},
    ):
        rejected = client.post(_RUNS, headers=headers, json={**snapshot, **parameters, **change})
        assert rejected.status_code == 409
        assert rejected.json()["error"]["code"] == "idempotency_key_reused"
    other_owner = {**headers, "X-Session-Token": str(uuid4())}
    assert client.get(path, headers=other_owner, params=_query(snapshot)).status_code == 404
    assert client.get(f"{path}/queues", headers=other_owner, params=query).status_code == 404


@pytest.mark.parametrize("known_loss_count", [1, 2])
def test_partial_mapping_preserves_known_losses_and_majority_bounds(
    client: TestClient, known_loss_count: int
) -> None:
    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    assignments = [
        {"broker": _BROKERS[0], "domain": "west"},
        {"broker": _BROKERS[1], "domain": "west" if known_loss_count == 2 else "east"},
    ]
    path, _ = _completed(
        client, snapshot, headers, {"failureDomains": assignments, "failedDomains": ["west"]}
    )
    page = client.get(f"{path}/queues", params=_query(snapshot), headers=headers)
    assert page.status_code == 200, page.text
    ops, payments = page.json()["items"]
    assert (payments["vhost"], payments["name"]) == ("/payments", "orders")
    assert payments["members"] == payments["onlineMembers"] == _BROKERS
    assert payments["requiredMajority"] == 2
    majority = False if known_loss_count == 2 else None
    assert payments["impact"] == {
        "leaderFailed": True,
        "failedMembers": _BROKERS[:known_loss_count],
        "unmappedMembers": [_BROKERS[2]],
        "memberMajorityAfterFailure": majority,
        "observedOnlineMajorityAfterFailure": majority,
        "observedFailureMarginAfterFailure": None,
    }
    assert ops["impact"]["unmappedMembers"] is None
    assert ops["impact"]["leaderFailed"] is None

    headers["Idempotency-Key"] = str(uuid4())
    baseline, summary = _completed(client, snapshot, headers, {"failureDomains": assignments})
    assert summary["failureDomains"] == assignments and summary["failedDomains"] == []
    page = client.get(f"{baseline}/queues", params=_query(snapshot), headers=headers).json()
    assert all(row["impact"] is None for row in page["items"])


def test_viewer_can_model_domains_on_an_owned_capture_with_safe_broker_evidence(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    unsafe_broker = "amqps://synthetic:private-broker-marker@example.invalid"
    fixtures = {
        role: (_CAPTURES / f"quorum-resilience.{role}.json").read_bytes()
        for role in ("definitions", "queues", "exchanges")
    }
    observed_queues = json.loads(fixtures["queues"])
    observed_queues[1]["online"] = [unsafe_broker]
    fixtures["queues"] = json.dumps(observed_queues).encode()
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    with monkeypatch.context() as analyst:
        analyst.setitem(
            app.dependency_overrides,
            get_principal,
            lambda: Principal("quorum-viewer", frozenset({AppRole.ANALYST}), AuthMode.NONE),
        )
        upload = client.post(
            "/api/definitions/upload",
            headers=headers,
            data={"analysis_id": "private-quorum"},
            files={
                f"{role}_file": (f"{role}.json", data, "application/json")
                for role, data in fixtures.items()
            },
        )
    assert upload.status_code == 201, upload.text
    snapshot = {
        key: upload.json()["analysis"][key] for key in ("source", "analysisId", "snapshotRevision")
    }
    parameters = {"failureDomains": _ASSIGNMENTS, "failedDomains": ["zone 1"]}
    path, summary = _completed(client, snapshot, headers, parameters)
    assert summary["brokerNodes"] == _BROKERS
    page = client.get(f"{path}/queues", params=_query(snapshot), headers=headers)
    assert page.status_code == 200 and "private-broker-marker" not in page.text
    assert page.json()["items"][0]["onlineMembers"] == [None]
    owner_denied = client.post(
        _RUNS, json={**snapshot, **parameters}, headers={**headers, "X-Session-Token": str(uuid4())}
    )
    assert owner_denied.status_code == 404


@pytest.mark.parametrize(
    ("parameters", "code"),
    [
        (
            {"failureDomains": [_ASSIGNMENTS[0], _ASSIGNMENTS[0]]},
            "quorum_domain_assignment_duplicate",
        ),
        (
            {"failureDomains": [_ASSIGNMENTS[0], {**_ASSIGNMENTS[0], "domain": "zone 2"}]},
            "quorum_domain_assignment_duplicate",
        ),
        (
            {"failureDomains": [{"broker": "rabbit@classic-only", "domain": "zone 1"}]},
            "quorum_broker_invalid",
        ),
        ({"failureDomains": _ASSIGNMENTS, "failedDomains": ["Zone 1"]}, "quorum_domain_invalid"),
        (
            {
                "failureDomains": [
                    {"broker": _BROKERS[0], "domain": "amqps://user:secret@example.invalid"}
                ]
            },
            "quorum_domain_invalid",
        ),
    ],
)
def test_invalid_domain_inputs_are_rejected_before_admission(
    client: TestClient, parameters: dict[str, Any], code: str
) -> None:
    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    response = client.post(_RUNS, json={**snapshot, **parameters}, headers=headers)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == code
    assert "example.invalid" not in response.text
    retry = client.post(_RUNS, json=snapshot, headers=headers)
    assert retry.status_code == 202
