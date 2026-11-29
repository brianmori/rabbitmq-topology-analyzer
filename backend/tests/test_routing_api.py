import time
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

import routing.router as routing_routes
from jobs.runtime import get_job_scheduler
from main import app

if TYPE_CHECKING:
    from collections.abc import Iterator

    from rabbitmq_management_sdk.topology import ClusterTopology

    from jobs.models import ResultEnvelopeContext

_CAPTURES = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
_RUNS = "/api/routing-runs"


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[TestClient]:
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(_CAPTURES))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    with TestClient(app) as test_client:
        yield test_client


def _headers() -> dict[str, str]:
    return {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}


def _topology(
    client: TestClient,
    analysis: str = "routing-fanout",
    *,
    source: str = "static",
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    response = client.get(
        "/api/topology", params={"source": source, "analysis_id": analysis}, headers=headers
    )
    assert response.status_code == 200, response.text
    return response.json()


def _node(graph: dict[str, Any], kind: str, name: str, vhost: str = "/") -> str:
    return next(
        node["id"]
        for node in graph["nodes"]
        if (node["type"], node["data"]["name"], node["data"]["vhost"]) == (kind, name, vhost)
    )


def _request(graph: dict[str, Any], origin: str = "publish", **kwargs: Any) -> dict[str, Any]:
    return {
        **{key: graph[key] for key in ("source", "analysisId", "snapshotRevision")},
        "originNodeId": _node(graph, "exchange", origin),
        "routingKey": None,
        "expectation": "reaches_all",
        "queueNodeIds": [_node(graph, "queue", "A")],
        **kwargs,
    }


def _completed(
    client: TestClient, request: dict[str, Any], headers: dict[str, str] | None = None
) -> dict[str, Any]:
    headers = headers or _headers()
    response = client.post(_RUNS, json=request, headers=headers)
    assert response.status_code == 202, response.text
    path = f"{_RUNS}/{response.json()['runId']}"
    deadline = time.monotonic() + 8
    while response.json()["status"] in {"queued", "running"}:
        assert time.monotonic() < deadline
        time.sleep(0.02)
        response = client.get(
            path, params={"snapshot_revision": request["snapshotRevision"]}, headers=headers
        )
        assert response.status_code == 200, response.text
    assert response.json()["status"] == "succeeded", response.text
    return response.json()


def test_fanout_verdicts_and_wire_ids_survive_worker_transfer(client: TestClient) -> None:
    graph = _topology(client)
    request = _request(graph)
    result = _completed(client, request)["result"]
    assert result["verdict"] == "satisfied"
    assert result["originStatus"] == "evaluated"
    assert result["conditionalDestinations"] == []
    assert result["establishedDestinations"] == [
        {"nodeId": _node(graph, "queue", name), "name": name, "vhost": "/", "kind": "queue"}
        for name in ("A", "B")
    ]
    assert set(result) == {
        "origin",
        "routingKey",
        "expectation",
        "queues",
        "verdict",
        "originStatus",
        "establishedDestinations",
        "conditionalDestinations",
        "openBranch",
        "issues",
    }
    assert "must-not-leak" not in str(result)

    exact = _completed(client, {**request, "expectation": "exactly"})["result"]
    assert exact["verdict"] == "violated"
    assert exact["establishedDestinations"] == result["establishedDestinations"]
    other_queue = _node(graph, "queue", "A", "other")
    other = _completed(client, {**request, "queueNodeIds": [other_queue]})["result"]
    assert other["verdict"] == "violated"
    assert other["queues"][0]["nodeId"] == other_queue
    assert other["queues"][0]["vhost"] == "other"


def test_unspecified_and_concrete_empty_key_are_distinct_and_idempotent(client: TestClient) -> None:
    graph = _topology(client)
    a, b = (_node(graph, "queue", name) for name in ("A", "B"))
    request = _request(graph, "direct-keys", expectation="reaches_any", queueNodeIds=[a, b])
    headers = _headers()
    unspecified = _completed(client, request, headers)
    result = unspecified["result"]
    assert result["routingKey"] is None
    assert result["verdict"] == "undetermined"
    assert [destination["nodeId"] for destination in result["conditionalDestinations"]] == [a, b]
    assert result["establishedDestinations"] == []
    assert result["issues"][0]["reason"] == "routing_key_not_captured"
    replay = client.post(_RUNS, json={**request, "queueNodeIds": [b, a, b]}, headers=headers)
    assert replay.status_code == 200, replay.text
    assert replay.json()["runId"] == unspecified["runId"]
    assert replay.json()["result"] == result

    empty = {**request, "routingKey": ""}
    conflict = client.post(_RUNS, json=empty, headers=headers)
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "idempotency_key_reused"
    concrete = _completed(client, empty)["result"]
    assert concrete["routingKey"] == ""
    assert concrete["verdict"] == "satisfied"
    assert [destination["nodeId"] for destination in concrete["establishedDestinations"]] == [a]
    assert concrete["conditionalDestinations"] == []


@pytest.mark.parametrize(
    ("expectation", "verdict"),
    [
        ("reaches_all", None),
        ("reaches_any", None),
        ("avoids", "satisfied"),
        ("only_within", "violated"),
        ("exactly", "violated"),
    ],
)
def test_empty_queue_set_follows_sdk(
    client: TestClient, expectation: str, verdict: str | None
) -> None:
    request = _request(_topology(client), expectation=expectation, queueNodeIds=[])
    if verdict is None:
        response = client.post(_RUNS, json=request, headers=_headers())
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "routing_queues_required"
    else:
        assert _completed(client, request)["result"]["verdict"] == verdict


def test_missing_policy_and_internal_origin_use_sdk_evidence(client: TestClient) -> None:
    graph = _topology(client, "routing-policy")
    request = _request(graph, routingKey="unbound", expectation="exactly", queueNodeIds=[])
    result = _completed(client, request)["result"]
    assert result["verdict"] == "undetermined"
    assert result["openBranch"] is True
    assert result["establishedDestinations"] == result["conditionalDestinations"] == []
    assert result["issues"] == [
        {"reason": "policy_selection_not_captured", "resource": result["origin"]}
    ]

    internal = _request(_topology(client), "internal-origin", expectation="avoids", queueNodeIds=[])
    result = _completed(client, internal)["result"]
    assert result["originStatus"] == "internal"
    assert result["verdict"] == "violated"


def test_only_within_allows_a_subset_and_zero_destinations(client: TestClient) -> None:
    graph = _topology(client)
    queues = [_node(graph, "queue", name) for name in ("A", "B")]
    request = _request(graph, "direct-keys", routingKey="", queueNodeIds=queues)
    assert (
        _completed(client, {**request, "expectation": "only_within"})["result"]["verdict"]
        == "satisfied"
    )
    assert (
        _completed(client, {**request, "expectation": "exactly"})["result"]["verdict"] == "violated"
    )
    request.update(routingKey="unbound", queueNodeIds=[])
    for expectation in ("only_within", "exactly"):
        result = _completed(client, {**request, "expectation": expectation})["result"]
        assert result["verdict"] == "satisfied"
        assert result["establishedDestinations"] == result["conditionalDestinations"] == []


def test_invalid_routing_identities_and_missing_key_never_create_a_run(client: TestClient) -> None:
    graph = _topology(client)
    request = _request(graph)
    foreign_queue = _node(_topology(client, "routing-policy"), "queue", "A")
    for update, code in (
        ({"originNodeId": request["queueNodeIds"][0]}, "routing_origin_invalid"),
        ({"originNodeId": "m1." + request["originNodeId"][3:]}, "routing_origin_invalid"),
        ({"queueNodeIds": [foreign_queue]}, "routing_queue_invalid"),
    ):
        response = client.post(_RUNS, json={**request, **update}, headers=_headers())
        assert response.status_code == 422
        assert response.json()["error"]["code"] == code
    del request["routingKey"]
    assert client.post(_RUNS, json=request, headers=_headers()).status_code == 422
    assert get_job_scheduler().run_count() == 0


def _upload(client: TestClient, headers: dict[str, str], fixture: str) -> None:
    response = client.post(
        "/api/definitions/upload",
        data={"analysis_id": "private-routing"},
        files={
            "definitions_file": (
                "capture.json",
                (_CAPTURES / fixture).read_bytes(),
                "application/json",
            )
        },
        headers=headers,
    )
    assert response.status_code in {200, 201}, response.text


def test_session_revision_and_owner_isolation(client: TestClient) -> None:
    owner, other = _headers(), _headers()
    _upload(client, owner, "routing-fanout.definitions.json")
    graph = _topology(client, "private-routing", source="session", headers=owner)
    request = _request(graph)
    assert client.post(_RUNS, json=request, headers=other).status_code == 404
    completed = _completed(client, request, owner)
    path = f"{_RUNS}/{completed['runId']}"
    query = {"snapshot_revision": graph["snapshotRevision"]}
    for method in ("GET", "DELETE"):
        assert client.request(method, path, params=query, headers=other).status_code == 404
        stale_running_revision = client.request(
            method, path, params={"snapshot_revision": "sha256:" + "c" * 64}, headers=owner
        )
        assert stale_running_revision.status_code == 409
        assert stale_running_revision.json()["error"]["code"] == "snapshot_revision_mismatch"

    _upload(client, owner, "routing-policy.definitions.json")
    assert client.get(path, params=query, headers=owner).status_code == 404
    stale = client.post(_RUNS, json=request, headers=owner)
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"


def _wait_in_worker(
    marker: Path, _topology: ClusterTopology, _context: ResultEnvelopeContext
) -> bytes:
    marker.touch()
    while True:
        time.sleep(0.1)


def test_cancel_reaps_running_worker_and_publishes_no_result(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    marker = tmp_path / "running"
    monkeypatch.setattr(
        routing_routes, "execute_routing_expectation", partial(_wait_in_worker, marker)
    )
    request = _request(_topology(client))
    owner = _headers()
    started = client.post(_RUNS, json=request, headers=owner)
    assert started.status_code == 202
    deadline = time.monotonic() + 8
    while not marker.exists():
        assert time.monotonic() < deadline
        time.sleep(0.02)
    path = f"{_RUNS}/{started.json()['runId']}"
    query = {"snapshot_revision": request["snapshotRevision"]}
    assert client.delete(path, params=query, headers=_headers()).status_code == 404
    assert get_job_scheduler().active_process_count() == 1
    cancelled = client.delete(path, params=query, headers=owner)
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["status"] == "cancelled"
    assert cancelled.json()["result"] is None
    assert get_job_scheduler().active_process_count() == 0
    assert list((tmp_path / "results").iterdir()) == []
