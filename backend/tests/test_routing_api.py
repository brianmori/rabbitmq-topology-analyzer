import time
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from rabbitmq_management_sdk import ClusterAuditor

import routing.router as routing_routes
from core.security import AppRole, AuthMode, Principal, get_principal
from jobs.models import OperationKind, ResultEnvelopeContext
from jobs.runtime import get_job_scheduler
from main import app
from routing.schemas import MAX_ROUTING_CHECKS, StoredRoutingBatchEnvelope
from routing.sdk_bridge import execute_routing_batch
from topology.wire_ids import node_wire_id

if TYPE_CHECKING:
    from collections.abc import Iterator

    from rabbitmq_management_sdk.topology import ClusterTopology, NodeId, RoutingContract

_CAPTURES = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
_RUNS = "/api/routing-runs"
_BATCH = f"{_RUNS}/batch"
_COVERAGE = f"{_RUNS}/coverage"
_DEAD_LETTER = f"{_RUNS}/dead-letter-coverage"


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


def _snapshot_request(graph: dict[str, Any]) -> dict[str, Any]:
    return {key: graph[key] for key in ("source", "analysisId", "snapshotRevision")}


def _coverage_request(graph: dict[str, Any], routing_key: str | None = None) -> dict[str, Any]:
    return {**_snapshot_request(graph), "routingKey": routing_key}


def _completed(
    client: TestClient,
    request: dict[str, Any],
    headers: dict[str, str] | None = None,
    *,
    start_path: str = _RUNS,
) -> dict[str, Any]:
    headers = headers or _headers()
    response = client.post(start_path, json=request, headers=headers)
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


def _batch_request(graph: dict[str, Any], *checks: dict[str, Any]) -> dict[str, Any]:
    fields = ("source", "analysisId", "snapshotRevision")
    return {
        **{key: graph[key] for key in fields},
        "checks": [
            {key: value for key, value in check.items() if key not in fields} for check in checks
        ],
    }


def test_batch_mixes_verdicts_in_input_order_and_uses_ordered_replay(client: TestClient) -> None:
    graph = _topology(client)
    a, b = (_node(graph, "queue", name) for name in ("A", "B"))
    request = _batch_request(
        graph,
        _request(graph, "direct-keys", name="Unspecified", queueNodeIds=[a, b]),
        _request(graph, "direct-keys", name=" Empty reaches A ", routingKey=""),
        _request(graph, "direct-keys", name="Empty reaches B", routingKey="", queueNodeIds=[b]),
    )
    headers = _headers()
    completed = _completed(client, request, headers, start_path=_BATCH)
    assert completed["operation"] == "routing_expectation_batch"
    checks = completed["result"]["checks"]
    assert [(c["name"], c["routingKey"], c["verdict"]) for c in checks] == [
        ("Unspecified", None, "undetermined"),
        ("Empty reaches A", "", "satisfied"),
        ("Empty reaches B", "", "violated"),
    ]
    assert [q["nodeId"] for q in checks[0]["conditionalDestinations"]] == [a, b]
    assert checks[1]["establishedDestinations"] == checks[2]["establishedDestinations"]
    assert [q["nodeId"] for q in checks[1]["establishedDestinations"]] == [a]
    assert "must-not-leak" not in str(checks)

    first, *others = request["checks"]
    replay = client.post(
        _BATCH,
        json={**request, "checks": [{**first, "queueNodeIds": [b, a, b]}, *others]},
        headers=headers,
    )
    assert replay.status_code == 200
    assert replay.json()["runId"] == completed["runId"]
    assert replay.json()["result"] == completed["result"]
    for changed in (
        [*others, first],
        [{**first, "name": "Renamed"}, *others],
        [{**first, "routingKey": ""}, *others],
    ):
        conflict = client.post(_BATCH, json={**request, "checks": changed}, headers=headers)
        assert conflict.status_code == 409
        assert conflict.json()["error"]["code"] == "idempotency_key_reused"
    single = _completed(client, _request(graph), headers)
    assert single["runId"] != completed["runId"]


def test_batch_worker_passes_repeated_publications_in_one_sdk_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from core.state import AnalysisSource

    auditor = ClusterAuditor.from_files(_CAPTURES / "routing-fanout.definitions.json")
    topology = auditor.topology
    origin = next(node for node in topology.all_node_ids if node.name == "direct-keys")
    calls: list[tuple[RoutingContract, ...]] = []
    evaluate = ClusterAuditor.evaluate_routing_contracts

    def record(self: ClusterAuditor, checks: list[RoutingContract]):
        calls.append(tuple(checks))
        return evaluate(self, checks)

    monkeypatch.setattr(ClusterAuditor, "evaluate_routing_contracts", record)
    params = {
        "originNodeId": node_wire_id(origin),
        "routingKey": "",
        "expectation": "avoids",
        "queueNodeIds": (),
    }
    context = ResultEnvelopeContext(
        operation=OperationKind.ROUTING_EXPECTATION_BATCH,
        source=AnalysisSource.STATIC,
        analysis_id="routing-fanout",
        snapshot_revision="sha256:" + "a" * 64,
        parameters={"checks": ({"name": "First", **params}, {"name": "Second", **params})},
    )
    envelope = StoredRoutingBatchEnvelope.model_validate_json(
        execute_routing_batch(topology, context)
    )
    assert [[(item.name, item.origin, item.routing_key) for item in call] for call in calls] == [
        [("First", origin, ""), ("Second", origin, "")],
    ]
    assert [check.name for check in envelope.result.checks] == ["First", "Second"]


def test_batch_validation_is_bounded_and_atomic(client: TestClient) -> None:
    graph = _topology(client)
    request = _batch_request(graph, _request(graph, name="Valid"))
    (check,) = request["checks"]
    missing_key = {key: value for key, value in check.items() if key != "routingKey"}
    for checks in (
        [],
        [check] * (MAX_ROUTING_CHECKS + 1),
        [check, {**check, "name": "  "}],
        [check, {**check, "name": "a" * 121}],
        [check, {**check, "queueNodeIds": []}],
        [check, {**check, "originNodeId": check["queueNodeIds"][0]}],
        [check, missing_key],
    ):
        response = client.post(_BATCH, json={**request, "checks": checks}, headers=_headers())
        assert response.status_code == 422, response.text
    assert get_job_scheduler().run_count() == 0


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


@pytest.mark.parametrize(
    ("section", "verdict", "status", "reasons"),
    [
        ("omitted", "undetermined", "undetermined", ["bindings_not_captured"]),
        ("empty", "violated", "no_destination", []),
    ],
)
def test_binding_section_presence_survives_worker_transfer(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    section: str,
    verdict: str,
    status: str,
    reasons: list[str],
) -> None:
    async def viewer() -> Principal:
        return Principal("routing-viewer", frozenset({AppRole.VIEWER}), AuthMode.BASIC)

    monkeypatch.setitem(app.dependency_overrides, get_principal, viewer)
    graph = _topology(client, f"routing-bindings-{section}")
    owner = _headers()
    result = _completed(client, _request(graph), owner)["result"]
    assert result["verdict"] == verdict
    assert result["establishedDestinations"] == result["conditionalDestinations"] == []
    assert result["openBranch"] is bool(reasons)
    assert result["issues"] == [{"resource": result["origin"], "reason": code} for code in reasons]

    owner["Idempotency-Key"] = str(uuid4())
    run = _completed(client, _coverage_request(graph, "A"), owner, start_path=_COVERAGE)
    path = f"{_RUNS}/{run['runId']}/exchanges"
    query = {"snapshot_revision": graph["snapshotRevision"]}
    response = client.get(path, params=query, headers=owner)
    assert response.status_code == 200, response.text
    rows = {row["exchange"]["name"]: row for row in response.json()["items"]}
    assert rows["publish"] == {
        "exchange": result["origin"],
        "status": status,
        "destinations": [],
        "issues": result["issues"],
    }
    assert rows[""]["status"] == "destination_possible"
    assert rows[""]["issues"] == []
    assert [row["nodeId"] for row in rows[""]["destinations"]] == [_node(graph, "queue", "A")]
    assert client.get(path, params=query, headers=_headers()).status_code == 404

    owner["Idempotency-Key"] = str(uuid4())
    default = _completed(client, _request(graph, "", routingKey="A"), owner)["result"]
    assert default["verdict"] == "satisfied"
    assert default["establishedDestinations"] == rows[""]["destinations"]
    assert default["issues"] == []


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


def test_viewer_pages_coverage_in_sdk_order_and_filters_the_completed_result(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def viewer_principal() -> Principal:
        return Principal("coverage-viewer", frozenset({AppRole.VIEWER}), AuthMode.BASIC)

    monkeypatch.setitem(app.dependency_overrides, get_principal, viewer_principal)
    graph = _topology(client)
    owner = _headers()
    request = _coverage_request(graph)
    unspecified = _completed(client, request, owner, start_path=_COVERAGE)
    assert unspecified["operation"] == "exchange_routing_coverage"
    replay = client.post(_COVERAGE, json=request, headers=owner)
    assert replay.status_code == 200
    assert replay.json()["runId"] == unspecified["runId"]
    conflict = client.post(_COVERAGE, json={**request, "routingKey": ""}, headers=owner)
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "idempotency_key_reused"

    def page(run: dict[str, Any], **filters: Any) -> dict[str, Any]:
        response = client.get(
            f"{_RUNS}/{run['runId']}/exchanges",
            params={"snapshot_revision": graph["snapshotRevision"], **filters},
            headers=owner,
        )
        assert response.status_code == 200, response.text
        return response.json()

    all_rows = page(unspecified)["items"]
    auditor = ClusterAuditor.from_files(_CAPTURES / "routing-fanout.definitions.json")
    expected = auditor.exchange_routing_coverage(routing_key=None)
    assert unspecified["result"] == {"routingKey": None, "exchangeCount": len(expected)}
    assert [row["exchange"]["nodeId"] for row in all_rows] == [
        node_wire_id(item.exchange.id) for item in expected
    ]
    assert [row["status"] for row in all_rows] == [item.status.value for item in expected]
    assert "must-not-leak" not in str(all_rows)

    duplicates = [page(unspecified, search="PUBL", limit=1, offset=offset) for offset in (0, 1, 2)]
    assert [part["total"] for part in duplicates] == [2, 2, 2]
    assert duplicates[2]["items"] == []
    for result, vhost in zip(duplicates[:2], ("/", "other"), strict=True):
        (row,) = result["items"]
        assert row["exchange"]["nodeId"] == _node(graph, "exchange", "publish", vhost)
        assert row["exchange"]["vhost"] == vhost
        assert row["destinations"][0]["nodeId"] == _node(graph, "queue", "A", vhost)
    filtered = page(unspecified, search="PUBL", vhost="other", status="destination_possible")
    assert filtered["items"] == duplicates[1]["items"]
    assert page(unspecified, search="PUBL", vhost="other", status="undetermined")["total"] == 0

    (direct,) = page(unspecified, search="direct-keys")["items"]
    assert direct["status"] == "undetermined"
    assert direct["destinations"] == []
    assert direct["issues"] == [
        {"resource": direct["exchange"], "reason": "routing_key_not_captured"}
    ]
    (alternate,) = page(unspecified, search="alternate-entry")["items"]
    assert alternate["status"] == "undetermined"
    assert alternate["destinations"] == []
    assert [issue["reason"] for issue in alternate["issues"]] == ["routing_key_not_captured"]

    owner["Idempotency-Key"] = str(uuid4())
    empty = _completed(client, _coverage_request(graph, ""), owner, start_path=_COVERAGE)
    assert empty["result"]["routingKey"] == ""
    for exchange in ("direct-keys", "alternate-entry"):
        (row,) = page(empty, search=exchange)["items"]
        assert row["status"] == "destination_possible"
        assert [queue["nodeId"] for queue in row["destinations"]] == [_node(graph, "queue", "A")]
        assert row["issues"] == []

    owner["Idempotency-Key"] = str(uuid4())
    unmatched = _completed(client, _coverage_request(graph, "unbound"), owner, start_path=_COVERAGE)
    (fallback,) = page(unmatched, search="alternate-entry")["items"]
    assert fallback["status"] == "destination_possible"
    assert [queue["nodeId"] for queue in fallback["destinations"]] == [_node(graph, "queue", "B")]
    (unrouted,) = page(unmatched, search="direct-keys", status="no_destination")["items"]
    assert unrouted["destinations"] == []


def test_dead_letter_key_conflict_keeps_exchange_and_independent_fanout_destination(
    client: TestClient,
) -> None:
    graph = _topology(client, "routing-dead-letter-key-conflict")
    owner = _headers()
    run = _completed(client, _snapshot_request(graph), owner, start_path=_DEAD_LETTER)
    response = client.get(
        f"{_RUNS}/{run['runId']}/queues",
        params={"snapshot_revision": graph["snapshotRevision"]},
        headers=owner,
    )
    assert response.status_code == 200, response.text
    rows = {row["queue"]["name"]: row for row in response.json()["items"]}
    for exchange_type, status, destinations in (
        ("direct", "undetermined", []),
        ("fanout", "destination_possible", [rows["dead-target"]["queue"]]),
    ):
        row = rows[f"{exchange_type}-source"]
        exchange = f"dead-{exchange_type}"
        assert row == {
            "queue": row["queue"],
            "status": status,
            "deadLetterExchange": {
                "nodeId": _node(graph, "exchange", exchange),
                "name": exchange,
                "vhost": "/",
                "kind": "exchange",
            },
            "routingKey": None,
            "destinations": destinations,
            "issues": [{"resource": row["queue"], "reason": "conflicting_routes"}],
        }
    assert "opaque-fixture-value" not in response.text
    assert "observed-key" not in response.text
    assert "declared-key" not in response.text
    assert {
        (edge["source"], edge["target"], edge["data"]["routingKey"])
        for edge in graph["edges"]
        if edge["type"] == "dead_letter"
    } == {
        (rows[name]["queue"]["nodeId"], rows[name]["deadLetterExchange"]["nodeId"], None)
        for name in ("direct-source", "fanout-source")
    }


def test_dead_letter_report_preserves_sdk_evidence_and_pages_by_queue(client: TestClient) -> None:
    def viewer() -> Principal:
        return Principal("dead-letter-viewer", frozenset({AppRole.VIEWER}), AuthMode.BASIC)

    app.dependency_overrides[get_principal] = viewer
    try:
        owner = _headers()
        graph = _topology(client, "routing-dead-letter")
        request = _snapshot_request(graph)
        run = _completed(client, request, owner, start_path=_DEAD_LETTER)
        assert run["operation"] == "dead_letter_coverage"
        assert run["result"] == {"queueCount": 7}
        page_path = f"{_RUNS}/{run['runId']}/queues"
        query = {"snapshot_revision": graph["snapshotRevision"]}

        def page(offset: int, limit: int = 3) -> list[dict[str, Any]]:
            response = client.get(
                page_path, params={**query, "offset": offset, "limit": limit}, headers=owner
            )
            assert response.status_code == 200, response.text
            data = response.json()
            assert data == {
                "runId": run["runId"],
                "snapshotRevision": graph["snapshotRevision"],
                "offset": offset,
                "limit": limit,
                "total": 7,
                "items": data["items"],
            }
            return data["items"]

        first, second, last = (page(offset) for offset in (0, 3, 6))
        rows = first + second + last
        assert [len(first), len(second), len(last)] == [3, 3, 1]
        assert page(1, 2) == rows[1:3]
        assert page(7) == []

        auditor = ClusterAuditor.from_files(
            _CAPTURES / "dead-letter.definitions.json",
            queues_path=_CAPTURES / "dead-letter.queues.json",
            exchanges_path=_CAPTURES / "dead-letter.exchanges.json",
        )

        def resource(node: NodeId) -> dict[str, str]:
            return {
                "nodeId": node_wire_id(node, is_missing=node not in auditor.topology.all_node_ids),
                "name": node.name,
                "vhost": node.vhost,
                "kind": node.kind.value,
            }

        expected = auditor.dead_letter_coverage()
        assert rows == [
            {
                "queue": resource(item.queue.id),
                "status": item.status.value,
                "deadLetterExchange": resource(item.dead_letter_exchange)
                if item.dead_letter_exchange is not None
                else None,
                "routingKey": item.routing_key,
                "destinations": [resource(node) for node in item.destinations],
                "issues": [
                    {"resource": resource(issue.resource), "reason": issue.reason.value}
                    for issue in item.issues
                ],
            }
            for item in expected
        ]
        by_queue = {row["queue"]["name"]: row for row in rows}
        assert {name: row["status"] for name, row in by_queue.items()} == {
            "dead-target": "no_dlx",
            "missing-source": "missing_exchange",
            "partial-source": "undetermined",
            "policy-source": "destination_possible",
            "stream-source": "not_applicable",
            "unknown-source": "undetermined",
            "unmatched-source": "no_destination",
        }
        policy = by_queue["policy-source"]
        assert policy["routingKey"] == ""
        assert policy["queue"]["nodeId"] == _node(graph, "queue", "policy-source")
        assert policy["deadLetterExchange"]["nodeId"] == _node(graph, "exchange", "dead")
        assert [item["nodeId"] for item in policy["destinations"]] == [
            _node(graph, "queue", "dead-target")
        ]
        assert by_queue["missing-source"]["deadLetterExchange"]["nodeId"] == _node(
            graph, "exchange", "missing-dead"
        )
        assert by_queue["unknown-source"]["routingKey"] is None
        assert by_queue["unknown-source"]["issues"][0]["reason"] == "routing_key_not_captured"
        partial = by_queue["partial-source"]
        assert partial["deadLetterExchange"]["name"] == "unverified-dead"
        assert partial["issues"][0]["reason"] == "dlx_route_not_captured"
        assert partial["deadLetterExchange"]["nodeId"] not in {
            node["id"] for node in graph["nodes"]
        }

        replay = client.post(_DEAD_LETTER, json=request, headers=owner)
        assert replay.status_code == 200
        assert replay.json()["runId"] == run["runId"]
        assert client.get(page_path, params=query, headers=_headers()).status_code == 404
        stale = client.get(
            page_path, params={"snapshot_revision": "sha256:" + "f" * 64}, headers=owner
        )
        assert stale.status_code == 409
        assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
        assert (
            client.get(page_path, params={**query, "limit": 101}, headers=owner).status_code == 422
        )
    finally:
        app.dependency_overrides.clear()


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


@pytest.mark.parametrize("start_path", [_RUNS, _BATCH, _COVERAGE])
def test_session_revision_and_owner_isolation(client: TestClient, start_path: str) -> None:
    owner, other = _headers(), _headers()
    _upload(client, owner, "routing-fanout.definitions.json")
    graph = _topology(client, "private-routing", source="session", headers=owner)
    request = _request(graph)
    if start_path == _BATCH:
        request = _batch_request(graph, {**request, "name": "Batch check"})
    elif start_path == _COVERAGE:
        request = _coverage_request(graph)
    assert client.post(start_path, json=request, headers=other).status_code == 404
    completed = _completed(client, request, owner, start_path=start_path)
    path = f"{_RUNS}/{completed['runId']}"
    query = {"snapshot_revision": graph["snapshotRevision"]}
    for method in ("GET", "DELETE"):
        assert client.request(method, path, params=query, headers=other).status_code == 404
        stale_running_revision = client.request(
            method, path, params={"snapshot_revision": "sha256:" + "c" * 64}, headers=owner
        )
        assert stale_running_revision.status_code == 409
        assert stale_running_revision.json()["error"]["code"] == "snapshot_revision_mismatch"

    if start_path == _COVERAGE:
        page_path = f"{path}/exchanges"
        assert client.get(page_path, params=query, headers=other).status_code == 404
        stale_page = client.get(
            page_path, params={"snapshot_revision": "sha256:" + "c" * 64}, headers=owner
        )
        assert stale_page.json()["error"]["code"] == "snapshot_revision_mismatch"

    _upload(client, owner, "routing-policy.definitions.json")
    assert client.get(path, params=query, headers=owner).status_code == 404
    stale = client.post(start_path, json=request, headers=owner)
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"


def _wait_in_worker(
    marker: Path, _topology: ClusterTopology, _context: ResultEnvelopeContext
) -> bytes:
    marker.touch()
    while True:
        time.sleep(0.1)


@pytest.mark.parametrize(
    ("start_path", "bridge"),
    [
        (_RUNS, "execute_routing_expectation"),
        (_BATCH, "execute_routing_batch"),
        (_COVERAGE, "execute_routing_coverage"),
        (_DEAD_LETTER, "execute_dead_letter_coverage"),
    ],
)
def test_cancel_reaps_running_worker_and_publishes_no_result(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    start_path: str,
    bridge: str,
) -> None:
    marker = tmp_path / "running"
    monkeypatch.setattr(
        routing_routes,
        bridge,
        partial(_wait_in_worker, marker),
    )
    graph = _topology(client)
    request = _request(graph)
    if start_path == _BATCH:
        request = _batch_request(graph, {**request, "name": "Batch check"})
    elif start_path == _COVERAGE:
        request = _coverage_request(graph)
    elif start_path == _DEAD_LETTER:
        request = _snapshot_request(graph)
    owner = _headers()
    started = client.post(start_path, json=request, headers=owner)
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
    if start_path == _DEAD_LETTER:
        page = client.get(f"{path}/queues", params=query, headers=owner)
        assert page.status_code == 409
        assert page.json()["error"]["code"] == "dead_letter_coverage_not_succeeded"
