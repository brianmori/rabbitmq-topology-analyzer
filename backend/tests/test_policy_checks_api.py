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
_RUNS = "/api/policy-check-runs"
_MISSING_DLX = {"kind": "dead_letter_exchange_is", "exchangeName": "missing-dead"}
_OPERATOR = {"kind": "selects_policy", "policyKind": "operator", "policyName": "shared"}
_QUORUM_CONDITIONS = [
    {"kind": "dead_letter_strategy_is", "strategy": "at-most-once"},
    {"kind": "delivery_limit_at_most", "maxDeliveries": "5"},
    {"kind": "consumer_timeout_at_most", "timeoutMs": "120000"},
    {"kind": "delayed_retry_type_is", "retryType": "disabled"},
]


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[TestClient]:
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(_CAPTURES))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("policy-viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    with TestClient(app) as test_client:
        yield test_client


def _headers() -> dict[str, str]:
    return {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}


def _request(client: TestClient, analysis: str, queue: str, vhost: str = "/") -> dict[str, Any]:
    graph = client.get("/api/topology", params={"source": "static", "analysis_id": analysis})
    assert graph.status_code == 200, graph.text
    data = graph.json()
    queue_id = next(
        node["id"]
        for node in data["nodes"]
        if (node["type"], node["data"]["name"], node["data"]["vhost"]) == ("queue", queue, vhost)
    )
    return {
        **{key: data[key] for key in ("source", "analysisId", "snapshotRevision")},
        "queueNodeId": queue_id,
    }


def _complete(client: TestClient, body: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
    response = client.post(_RUNS, json=body, headers=headers)
    assert response.status_code == 202, response.text
    path = f"{_RUNS}/{response.json()['runId']}"
    deadline = time.monotonic() + 8
    while response.json()["status"] in {"queued", "running"}:
        assert time.monotonic() < deadline
        time.sleep(0.02)
        response = client.get(
            path, params={"snapshot_revision": body["snapshotRevision"]}, headers=headers
        )
        assert response.status_code == 200, response.text
    assert response.json()["status"] == "succeeded", response.text
    assert response.headers["Cache-Control"] == "no-store"
    return response.json()


@pytest.mark.parametrize(
    ("conditions", "verdict", "outcomes"),
    [
        ([_MISSING_DLX], "satisfied", ["satisfied"]),
        ([_MISSING_DLX, _OPERATOR], "undetermined", ["satisfied", "undetermined"]),
        (
            [_OPERATOR, {**_MISSING_DLX, "exchangeName": "dead"}],
            "violated",
            ["undetermined", "violated"],
        ),
    ],
)
def test_policy_check_preserves_omitted_selectors_and_configured_missing_exchange(
    client: TestClient, conditions: list[dict[str, str]], verdict: str, outcomes: list[str]
) -> None:
    body = {**_request(client, "routing-dead-letter", "missing-source"), "conditions": conditions}
    headers = _headers()
    run = _complete(client, body, headers)
    assert run["operation"] == "policy_check"
    result = run["result"]
    assert result["queueNodeId"] == body["queueNodeId"]
    assert result["verdict"] == verdict
    assert [row["condition"] for row in result["conditions"]] == conditions
    assert [row["verdict"] for row in result["conditions"]] == outcomes
    for row in result["conditions"]:
        if row["condition"]["kind"] == "selects_policy":
            assert row["selection"] == {"status": "not_captured", "policyName": None}
            assert row["setting"] is None
        else:
            assert row["targetInGraph"] is False
            assert row["setting"]["status"] == "known"
            assert row["setting"]["value"] == "missing-dead"
            assert row["setting"]["evidence"][0]["value"] == "missing-dead"

    replay = client.post(_RUNS, json=body, headers=headers)
    assert replay.status_code == 200 and replay.json()["runId"] == run["runId"]
    changed = {**body, "conditions": [{**_MISSING_DLX, "exchangeName": "other"}]}
    assert client.post(_RUNS, json=changed, headers=headers).status_code == 409
    path = f"{_RUNS}/{run['runId']}"
    query = {"snapshot_revision": body["snapshotRevision"]}
    assert client.get(path, params=query, headers=_headers()).status_code == 404
    assert client.delete(path, params=query, headers=_headers()).status_code == 404
    assert (
        client.get(
            path, params={"snapshot_revision": "sha256:" + "f" * 64}, headers=headers
        ).status_code
        == 409
    )


def test_policy_check_evaluates_both_namespaces_and_exact_byte_ceilings(client: TestClient) -> None:
    headers = _headers()
    selectors = [
        {"kind": "selects_policy", "policyKind": "regular", "policyName": "shared"},
        _OPERATOR,
    ]
    body = {**_request(client, "policy-inventory", "events", "/east"), "conditions": selectors}
    result = _complete(client, body, headers)["result"]
    assert result["verdict"] == "satisfied"
    assert [row["selection"] for row in result["conditions"]] == [
        {"status": "selected", "policyName": "shared"},
        {"status": "selected", "policyName": "shared"},
    ]

    headers["Idempotency-Key"] = str(uuid4())
    limits = [
        {"kind": "byte_limit_at_most", "maxBytes": value}
        for value in ("9007199254740993", "9007199254740992")
    ]
    body = {**_request(client, "queue-limits", "events-archive", "/payments"), "conditions": limits}
    result = _complete(client, body, headers)["result"]
    assert result["verdict"] == "violated"
    assert [row["verdict"] for row in result["conditions"]] == ["satisfied", "violated"]
    assert all(row["setting"]["value"] == "9007199254740993" for row in result["conditions"])


def test_policy_check_rejects_invalid_queue_and_conditions_before_admission(
    client: TestClient,
) -> None:
    body = {
        **_request(client, "routing-dead-letter", "missing-source"),
        "conditions": [_MISSING_DLX],
    }
    headers = _headers()
    missing = client.post(_RUNS, json={**body, "queueNodeId": "invalid"}, headers=headers)
    assert (
        missing.status_code == 422
        and missing.json()["error"]["code"] == "policy_check_queue_invalid"
    )
    for conditions in ([], [_MISSING_DLX] * 5, [{"kind": "byte_limit_at_most", "maxBytes": -1}]):
        assert (
            client.post(_RUNS, json={**body, "conditions": conditions}, headers=headers).status_code
            == 422
        )
    assert _complete(client, body, headers)["result"]["verdict"] == "satisfied"


def test_policy_check_uses_effective_quorum_values_in_submission_order(client: TestClient) -> None:
    body = {
        **_request(client, "quorum-policy", "orders", "/payments"),
        "conditions": _QUORUM_CONDITIONS,
    }
    owner = _headers()
    run = _complete(client, body, owner)
    result = run["result"]
    assert result["verdict"] == "satisfied"
    rows = result["conditions"]
    assert [row["condition"] for row in rows] == _QUORUM_CONDITIONS
    assert [row["verdict"] for row in rows] == ["satisfied"] * 4
    assert [row["setting"]["value"] for row in rows] == ["at-most-once", "5", "120000", "disabled"]
    assert all(row["targetInGraph"] is None for row in rows)
    assert [e["value"] for e in rows[0]["setting"]["evidence"]] == [
        "at-most-once",
        "at-least-once",
        "drop-head",
    ]
    assert rows[1]["setting"]["evidence"][0]["policyName"] == "budget"
    assert [e["value"] for e in rows[3]["setting"]["evidence"]] == ["disabled", "failed"]
    assert client.post(_RUNS, json=body, headers=owner).json()["runId"] == run["runId"]
    reordered = {**body, "conditions": list(reversed(_QUORUM_CONDITIONS))}
    assert client.post(_RUNS, json=reordered, headers=owner).status_code == 409
    assert (
        client.get(
            f"{_RUNS}/{run['runId']}",
            params={"snapshot_revision": body["snapshotRevision"]},
            headers=_headers(),
        ).status_code
        == 404
    )


@pytest.mark.parametrize(
    ("analysis", "queue", "vhost"),
    [
        ("quorum-resilience", "classic-orders", "/ops"),
        ("queue-limits", "events-archive", "/payments"),
    ],
)
def test_quorum_policy_conditions_violate_on_classic_and_stream(
    client: TestClient, analysis: str, queue: str, vhost: str
) -> None:
    body = {**_request(client, analysis, queue, vhost), "conditions": _QUORUM_CONDITIONS}
    result = _complete(client, body, _headers())["result"]
    assert result["verdict"] == "violated"
    assert all(row["verdict"] == "violated" for row in result["conditions"])
    assert all(row["setting"]["status"] == "not_applicable" for row in result["conditions"])


def test_quorum_policy_preserves_missing_timeout_and_exact_ceilings(client: TestClient) -> None:
    body = {
        **_request(client, "quorum-resilience", "orders", "/ops"),
        "conditions": [
            {"kind": "consumer_timeout_at_most", "timeoutMs": "0"},
            {"kind": "delivery_limit_at_most", "maxDeliveries": "9007199254740993"},
        ],
    }
    result = _complete(client, body, _headers())["result"]
    assert result["verdict"] == "undetermined"
    timeout, limit = result["conditions"]
    assert timeout["condition"]["timeoutMs"] == "0"
    assert timeout["setting"]["uncertainties"] == ["broker_default_not_captured"]
    assert limit["verdict"] == "satisfied"
    assert limit["condition"]["maxDeliveries"] == "9007199254740993"


@pytest.mark.parametrize(
    "condition",
    [
        {"kind": "delivery_limit_at_most", "maxDeliveries": "-1"},
        {"kind": "delivery_limit_at_most", "maxDeliveries": True},
        {"kind": "consumer_timeout_at_most", "timeoutMs": 120000.0},
        {"kind": "consumer_timeout_at_most", "timeoutMs": "01"},
        {"kind": "dead_letter_strategy_is", "strategy": "unsafe-fixture-token"},
        {"kind": "delayed_retry_type_is", "retryType": "unsafe-fixture-token"},
        {**_QUORUM_CONDITIONS[0], "extra": "unsafe-fixture-token"},
    ],
)
def test_quorum_policy_rejects_invalid_conditions(client: TestClient, condition: dict) -> None:
    body = {**_request(client, "quorum-policy", "orders", "/payments"), "conditions": [condition]}
    response = client.post(_RUNS, json=body, headers=_headers())
    assert response.status_code == 422
    assert "unsafe-fixture-token" not in response.text


def test_quorum_policy_redacts_capture_text_before_retention(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    definitions = json.loads((_CAPTURES / "quorum-policy.definitions.json").read_text())
    observations = json.loads((_CAPTURES / "quorum-policy.queues.json").read_text())
    private = "opaque-fixture-hash"
    definitions["users"] = [
        {
            "name": "fixture",
            "password_hash": private,
            "hashing_algorithm": "rabbit_password_hashing_sha256",
            "tags": [],
        }
    ]
    definitions["policies"][0]["name"] = observations[0]["policy"] = private
    definitions["queues"][0]["arguments"]["x-consumer-timeout"] = observations[0]["arguments"][
        "x-consumer-timeout"
    ] = 0
    owner = _headers()
    roles = frozenset({AppRole.ANALYST})
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("policy-viewer", roles, AuthMode.NONE),
    )
    files = {
        "definitions_file": ("definitions.json", json.dumps(definitions), "application/json"),
        "queues_file": ("queues.json", json.dumps(observations), "application/json"),
        "exchanges_file": ("exchanges.json", "[]", "application/json"),
    }
    upload = client.post(
        "/api/definitions/upload",
        data={"analysis_id": "quorum-private"},
        files=files,
        headers=owner,
    )
    assert upload.status_code == 201, upload.text
    roles = frozenset({AppRole.VIEWER})
    graph = client.get(
        "/api/topology",
        params={"source": "session", "analysis_id": "quorum-private"},
        headers=owner,
    ).json()
    body = {
        **{key: graph[key] for key in ("source", "analysisId", "snapshotRevision")},
        "queueNodeId": next(node["id"] for node in graph["nodes"] if node["type"] == "queue"),
        "conditions": [
            _QUORUM_CONDITIONS[1],
            {"kind": "consumer_timeout_at_most", "timeoutMs": "0"},
        ],
    }
    run = _complete(client, body, owner)
    assert run["result"]["verdict"] == "satisfied"
    assert run["result"]["conditions"][0]["setting"]["evidence"][0]["policyName"] is None
    assert run["result"]["conditions"][1]["setting"]["value"] == "0"
    assert private not in json.dumps(run)
    assert all(
        private.encode() not in path.read_bytes()
        for path in (tmp_path / "results").rglob("*")
        if path.is_file()
    )
    response = client.post(
        _RUNS,
        json={
            **body,
            "conditions": [
                {
                    "kind": "selects_policy",
                    "policyKind": "regular",
                    "policyName": private,
                }
            ],
        },
        headers=owner,
    )
    assert response.status_code == 422 and private not in response.text
    roles = frozenset()
    assert client.post(_RUNS, json=body, headers=owner).status_code == 403
