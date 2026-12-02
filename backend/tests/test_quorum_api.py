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


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[TestClient]:
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(_CAPTURES))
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
    client: TestClient, snapshot: dict[str, str], headers: dict[str, str], nodes: list[str]
) -> str:
    response = client.post(_RUNS, json={**snapshot, "failedNodes": nodes}, headers=headers)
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
    assert response.json()["result"] == {
        "queueCount": 2,
        "brokerNodes": [*_BROKERS, "rabbit@broker-d"],
        "failedNodes": sorted(set(nodes)),
    }
    return path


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

    baseline = _completed(client, snapshot, headers, [])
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
    loss = _completed(client, snapshot, headers, [_BROKERS[1], _BROKERS[0]])
    assert queue_page(loss, 1) == {
        **known,
        "impact": {
            "leaderFailed": True,
            "failedMembers": _BROKERS[:2],
            "memberMajorityAfterFailure": False,
            "observedOnlineMajorityAfterFailure": False,
        },
    }
    assert queue_page(loss, 0) == {
        **incomplete,
        "impact": {
            "leaderFailed": None,
            "failedMembers": None,
            "memberMajorityAfterFailure": None,
            "observedOnlineMajorityAfterFailure": None,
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
