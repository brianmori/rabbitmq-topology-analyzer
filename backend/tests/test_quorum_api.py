import json
import time
from io import BytesIO
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import QuorumNodeTag, QuorumPlacementDefault

from core import state
from core.security import AppRole, AuthMode, Principal, get_principal
from core.state import AnalysisSource
from jobs.indexed_rows import read_indexed_rows
from jobs.models import OperationKind, ResultEnvelopeContext
from main import app
from quorum.schemas import QuorumQueueRow
from quorum.sdk_bridge import execute_quorum_resilience

if TYPE_CHECKING:
    from collections.abc import Iterator

    from rabbitmq_management_sdk.topology import ClusterTopology

_CAPTURES = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
_RUNS = "/api/quorum-runs"
_BROKERS = ["rabbit@broker-a", "rabbit@broker-b", "rabbit@broker-c"]
_ASSIGNMENTS = [
    {"broker": broker, "domain": domain}
    for broker, domain in zip(_BROKERS, ("zone 1", "zone 1", "zone 2"), strict=True)
]
_SYNTHETIC_HASH = "synthetic-opaque-placement-hash"
_SYNTHETIC_URI = "amqps://fixture:private-placement-marker@example.invalid"
_TAGS = [
    {"broker": broker, "key": "az", "value": value}
    for broker, value in zip(_BROKERS, ("west", "west", "east"), strict=True)
]


@pytest.fixture(autouse=True)
def isolate_quorum_session_store(monkeypatch: pytest.MonkeyPatch) -> None:
    # TestClient lifespans share the module-level session store in one pytest process.
    monkeypatch.setattr(state, "_session_store", {})


@pytest.fixture
def placement_variant() -> str:
    return "argument"


@pytest.fixture
def placement_default() -> dict[str, str | None] | None:
    return None


def _select_fixture_placement_policies(
    definitions: dict[str, Any], orders: dict[str, Any], variant: str
) -> None:
    if variant in {"operator", "regular", "null_operator", "captured_hash"}:
        orders["policy"] = "regular-placement"
        definitions["policies"].append(
            {
                "vhost": "/payments",
                "name": "regular-placement",
                "pattern": "^orders$",
                "apply-to": "quorum_queues",
                "priority": 1,
                "definition": {"member-placement-tag": "rack"},
            }
        )
    if variant in {"operator", "null_operator", "captured_hash"}:
        orders["operator_policy"] = "operator-placement"
        definitions["parameters"].append(
            {
                "component": "operator_policy",
                "vhost": "/payments",
                "name": "operator-placement",
                "value": {
                    "pattern": "^orders$",
                    "apply-to": "quorum_queues",
                    "priority": 1,
                    "definition": {"member-placement-tag": "region"},
                },
            }
        )


@pytest.fixture
def client(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    placement_variant: str,
    placement_default: dict[str, str | None] | None,
) -> Iterator[TestClient]:
    manifest = json.loads((_CAPTURES / "manifest.json").read_text())
    manifest["analyses"] = [
        entry for entry in manifest["analyses"] if entry["analysisId"] == "quorum-resilience"
    ]
    capture = manifest["analyses"][0]["clusters"][0]
    if placement_default is None:
        del capture["quorumPlacementDefault"]
    else:
        capture["quorumPlacementDefault"] = placement_default
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    definitions = json.loads((_CAPTURES / "quorum-resilience.definitions.json").read_text())
    observations = json.loads((_CAPTURES / "quorum-resilience.queues.json").read_text())
    orders = observations[0]
    argument = "x-member-placement-tag"
    setting = "member-placement-tag"
    _select_fixture_placement_policies(definitions, orders, placement_variant)
    if placement_variant not in {"no_argument", "older_default"}:
        default_argument = "rack" if placement_variant == "rack_default" else "az"
        definitions["queues"][0]["arguments"][argument] = orders["arguments"][argument] = (
            default_argument
        )
    match placement_variant:
        case "null_operator":
            definitions["parameters"][0]["value"]["definition"][setting] = None
            orders["effective_policy_definition"] = {setting: "az"}
        case "contradictory":
            orders["arguments"][argument] = "rack"
        case "sdk_redacted":
            definitions["queues"][0]["arguments"][argument] = orders["arguments"][argument] = (
                _SYNTHETIC_URI
            )
        case "captured_hash" | "unsafe_inputs":
            if placement_variant == "captured_hash":
                operator = definitions["parameters"][0]
                operator["name"] = orders["operator_policy"] = f"operator-{_SYNTHETIC_HASH}"
                operator["value"]["definition"][setting] = f"tag-{_SYNTHETIC_HASH}"
            else:
                orders["leader"] = f"rabbit@{_SYNTHETIC_HASH}"
                orders["members"] = [orders["leader"], *_BROKERS[1:]]
                orders["online"] = orders["members"]
            definitions["users"] = [
                {
                    "name": "fixture-user",
                    "password_hash": _SYNTHETIC_HASH,
                    "hashing_algorithm": "rabbit_password_hashing_sha256",
                    "tags": [],
                }
            ]
        case "older_broker" | "older_default":
            definitions["rabbitmq_version"] = "4.3.9"
        case "missing_online":
            del orders["online"]
        case "zero_online":
            orders["online"] = []
    (tmp_path / "quorum-resilience.definitions.json").write_text(json.dumps(definitions))
    (tmp_path / "quorum-resilience.queues.json").write_text(json.dumps(observations))
    (tmp_path / "quorum-resilience.exchanges.json").write_bytes(
        (_CAPTURES / "quorum-resilience.exchanges.json").read_bytes()
    )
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
    assert all(
        field not in graph_response.text for field in ("memberPlacementTag", "placementDomains")
    )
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
        "nodeTags": [],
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
        "memberPlacementTag": {
            "status": "known",
            "value": "az",
            "evidence": [
                {
                    "source": "observed_queue_argument",
                    "policyName": None,
                    "value": "az",
                    "valueOmitted": False,
                },
                {
                    "source": "queue_argument",
                    "policyName": None,
                    "value": "az",
                    "valueOmitted": False,
                },
            ],
            "uncertainties": [],
        },
        "placementDomains": {
            "groups": [],
            "unmappedMembers": _BROKERS,
            "conflictingMembers": [],
            "evidence": [],
        },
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
        "memberPlacementTag": {
            "status": "unknown",
            "value": None,
            "evidence": [],
            "uncertainties": ["broker_default_not_captured"],
        },
        "placementDomains": {
            "groups": [],
            "unmappedMembers": None,
            "conflictingMembers": [],
            "evidence": [],
        },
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


def _quorum_files(root: Path) -> dict[str, tuple[str, bytes, str]]:
    return {
        f"{role}_file": (
            f"{role}.json",
            (root / f"quorum-resilience.{role}.json").read_bytes(),
            "application/json",
        )
        for role in ("definitions", "queues", "exchanges")
    }


@pytest.mark.parametrize(
    ("placement_variant", "placement_default", "status", "key", "evidence"),
    [
        ("no_argument", None, "unknown", None, []),
        ("no_argument", {"tagKey": None}, "unset", None, [("broker_default", None)]),
        ("no_argument", {"tagKey": "az"}, "known", "az", [("broker_default", "az")]),
        ("no_argument", {"tagKey": " ÅZ "}, "known", " ÅZ ", [("broker_default", " ÅZ ")]),
        (
            "rack_default",
            {"tagKey": "az"},
            "known",
            "rack",
            [
                ("broker_default", "az"),
                ("observed_queue_argument", "rack"),
                ("queue_argument", "rack"),
            ],
        ),
        ("older_default", {"tagKey": "az"}, "not_applicable", None, [("broker_default", "az")]),
    ],
)
def test_captured_placement_default_has_static_upload_and_spawned_sdk_parity(
    client: TestClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    placement_default: dict[str, str | None] | None,
    status: str,
    key: str | None,
    evidence: list[tuple[str, str | None]],
) -> None:
    static = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    fields = {"analysis_id": "same-inputs", "label": "Different label"}
    if placement_default is not None:
        fields["quorum_placement_default"] = json.dumps(placement_default, ensure_ascii=False)
    files = _quorum_files(tmp_path)
    assert (
        client.post(
            "/api/definitions/upload", headers=headers, data=fields, files=files
        ).status_code
        == 403
    )
    with monkeypatch.context() as analyst:
        analyst.setitem(
            app.dependency_overrides,
            get_principal,
            lambda: Principal("quorum-viewer", frozenset({AppRole.ANALYST}), AuthMode.NONE),
        )
        upload = client.post("/api/definitions/upload", headers=headers, data=fields, files=files)
        definitions_only = client.post(
            "/api/definitions/upload",
            headers=headers,
            data={**fields, "analysis_id": "definitions-only"},
            files={"definitions_file": files["definitions_file"]},
        )
    assert upload.status_code == definitions_only.status_code == 201
    analysis = upload.json()["analysis"]
    assert analysis["captureCompleteness"] == "complete"
    assert definitions_only.json()["analysis"]["captureCompleteness"] == "definitions_only"
    assert analysis["snapshotRevision"] == static["snapshotRevision"]
    session = {field: analysis[field] for field in static}
    expected = {
        "status": status,
        "value": key,
        "evidence": [
            {"source": source, "policyName": None, "value": value, "valueOmitted": False}
            for source, value in evidence
        ],
        "uncertainties": ["broker_default_not_captured"] if status == "unknown" else [],
    }
    for snapshot in (static, session):
        headers["Idempotency-Key"] = str(uuid4())
        path, _ = _completed(client, snapshot, headers, {})
        page = client.get(f"{path}/queues", params=_query(snapshot), headers=headers)
        assert page.status_code == 200
        assert page.json()["items"][1]["memberPlacementTag"] == expected


@pytest.mark.parametrize("placement_variant", ["no_argument"])
def test_default_only_replacement_invalidates_run_and_rejects_unsafe_input_atomically(
    client: TestClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("quorum-viewer", frozenset({AppRole.ANALYST}), AuthMode.NONE),
    )
    files = _quorum_files(tmp_path)
    definitions = json.loads(files["definitions_file"][1])
    definitions["users"] = [
        {
            "name": "fixture-user",
            "password_hash": _SYNTHETIC_HASH,
            "hashing_algorithm": "rabbit_password_hashing_sha256",
            "tags": [],
        }
    ]
    files["definitions_file"] = (
        "definitions.json",
        json.dumps(definitions).encode(),
        "application/json",
    )
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    field = "quorum_placement_default"
    endpoint = "/api/definitions/upload"
    fields = {"analysis_id": "one-capture", "upload_intent": "create"}
    initial = client.post(endpoint, data=fields, files=files, headers=headers)
    assert initial.status_code == 201
    analysis = initial.json()["analysis"]
    snapshot = {key: analysis[key] for key in ("source", "analysisId", "snapshotRevision")}
    path, _ = _completed(client, snapshot, headers, {})
    query = _query(snapshot)
    result_file = tmp_path / "results" / f"{path.rsplit('/', 1)[1]}.json"
    assert result_file.is_file()
    fields["upload_intent"] = "replace"
    identical = client.post(
        endpoint, data={**fields, "label": "Renamed"}, files=files, headers=headers
    )
    assert identical.status_code == 200
    assert identical.json()["analysis"]["snapshotRevision"] == snapshot["snapshotRevision"]

    for malformed in (
        "",
        "null",
        "{",
        "{}",
        '{"tagKey":true}',
        '{"tagKey":" "}',
        '{"tagKey":"az\\u0000"}',
        '{"tagKey":"az\\u202e"}',
        '{"tagKey":"az","tagKey":null}',
        '{"tagKey":"az","private-extra-field":"private-extra-value"}',
        json.dumps({"tagKey": _SYNTHETIC_URI}),
        json.dumps({"tagKey": f"prefix-{_SYNTHETIC_HASH}"}),
        json.dumps({"tagKey": "a" * 121}),
        " " * 2048 + '{"tagKey":"az"}',
    ):
        failed = client.post(
            endpoint, data={**fields, field: malformed}, files=files, headers=headers
        )
        assert failed.status_code == 422, failed.text
        for marker in (_SYNTHETIC_HASH, _SYNTHETIC_URI, "private-extra"):
            assert marker not in failed.text
    duplicate = client.post(
        endpoint,
        data={**fields, field: ['{"tagKey":null}', '{"tagKey":"az"}']},
        files=files,
        headers=headers,
    )
    assert duplicate.status_code == 422
    for filename, value in (("setting.json", b'{"tagKey":"az"}'), (None, b'{"tagKey":"\xff"}')):
        rejected_part = client.post(
            endpoint,
            data=fields,
            files={**files, field: (filename, value, "application/json")},
            headers=headers,
        )
        assert rejected_part.status_code == 422
    assert client.get(f"{path}/queues", params=query, headers=headers).status_code == 200
    assert result_file.is_file()

    unset = client.post(
        endpoint, data={**fields, field: '{"tagKey":null}'}, files=files, headers=headers
    )
    known = client.post(
        endpoint, data={**fields, field: '{"tagKey":"az"}'}, files=files, headers=headers
    )
    assert unset.status_code == known.status_code == 200
    unset_revision = unset.json()["analysis"]["snapshotRevision"]
    known_revision = known.json()["analysis"]["snapshotRevision"]
    assert len({snapshot["snapshotRevision"], unset_revision, known_revision}) == 3
    assert not result_file.exists()
    assert client.get(f"{path}/queues", params=query, headers=headers).status_code == 404
    stale = client.post(_RUNS, json=snapshot, headers={**headers, "Idempotency-Key": str(uuid4())})
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"

    selection = {"source": "session", "analysis_id": fields["analysis_id"]}
    for endpoint, params in (
        ("/api/topology", selection),
        ("/api/topology/export", {**selection, "snapshot_revision": known_revision}),
    ):
        response = client.get(
            endpoint,
            params=params,
            headers=headers,
        )
        assert response.status_code == 200
        assert "memberPlacementTag" not in response.text
        assert "quorumPlacementDefault" not in response.text
        assert _SYNTHETIC_HASH not in response.text
    captured_output = "".join(capfd.readouterr())
    assert _SYNTHETIC_URI not in captured_output and _SYNTHETIC_HASH not in captured_output


def _fail_quorum_worker(topology: ClusterTopology, context: ResultEnvelopeContext) -> bytes:
    raise RuntimeError("Synthetic worker failure")


def _wait_for_quorum_cancellation(
    topology: ClusterTopology, context: ResultEnvelopeContext
) -> bytes:
    time.sleep(30)
    raise RuntimeError("Cancellation test exceeded its wait")


@pytest.mark.parametrize("terminal_status", ["failed", "cancelled"])
def test_quorum_keeps_canonical_inputs_without_a_result_file(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    terminal_status: str,
) -> None:
    worker = _fail_quorum_worker if terminal_status == "failed" else _wait_for_quorum_cancellation
    monkeypatch.setattr("quorum.router.execute_quorum_resilience", worker)
    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    unknown = {**_TAGS[0], "value": None}
    exact = {**_TAGS[2], "key": " Rack ", "value": " East "}
    expected = {
        "failedNodes": _BROKERS[:2],
        "failedDomains": ["zone 1"],
        "failureDomains": _ASSIGNMENTS,
        "nodeTags": [unknown, _TAGS[0], exact],
    }
    started = client.post(
        _RUNS,
        headers=headers,
        json={
            **snapshot,
            **expected,
            "failedNodes": [_BROKERS[1], _BROKERS[0], _BROKERS[1]],
            "failureDomains": _ASSIGNMENTS[::-1],
            "nodeTags": [exact, _TAGS[0], unknown, _TAGS[0]],
        },
    )
    assert started.status_code == 202, started.text
    assert started.json()["parameters"] == expected
    run_id = started.json()["runId"]
    path = f"{_RUNS}/{run_id}"
    query = _query(snapshot)
    if terminal_status == "cancelled":
        stopped = client.delete(path, params=query, headers=headers)
        assert stopped.status_code == 200 and stopped.json()["status"] == terminal_status
        assert stopped.json()["parameters"] == expected
    else:
        deadline = time.monotonic() + 8
        while client.get(path, params=query, headers=headers).json()["status"] != terminal_status:
            assert time.monotonic() < deadline
            time.sleep(0.02)
    assert not list((tmp_path / "results").iterdir())

    by_id = client.get(path, params=query, headers=headers)
    by_key = client.get(f"{_RUNS}/by-key", params=query, headers=headers)
    for recovered in (by_id, by_key):
        assert recovered.status_code == 200
        row = recovered.json()
        assert row["status"] == terminal_status and row["runId"] == run_id
        assert row["parameters"] == expected and row["result"] is None
        assert row["brokerNodes"] == [*_BROKERS, "rabbit@broker-d"]
        assert recovered.headers["cache-control"] == "no-store"
    denied = client.get(
        f"{_RUNS}/by-key", params=query, headers={**headers, "X-Session-Token": str(uuid4())}
    )
    assert denied.status_code == 404 and "parameters" not in denied.json()


@pytest.mark.parametrize(
    ("placement_variant", "tags", "expected", "unmapped", "conflicts"),
    [
        (
            "argument",
            _TAGS,
            {"east": (2, 2, True, True, 0), "west": (1, 1, False, False, -1)},
            [],
            [],
        ),
        ("argument", _TAGS[:2], {"west": (None, None, False, False, None)}, _BROKERS[2:], []),
        (
            "argument",
            _TAGS[::2],
            {"east": (None, None, None, None, None), "west": (None, None, None, None, None)},
            _BROKERS[1:2],
            [],
        ),
        (
            "argument",
            [*_TAGS, {**_TAGS[0], "value": "east"}, {**_TAGS[1], "value": None}],
            {"east": (None, None, None, None, None)},
            _BROKERS[:2],
            _BROKERS[:2],
        ),
        (
            "argument",
            [*_TAGS[:2], {**_TAGS[2], "value": None}],
            {"west": (None, None, False, False, None)},
            _BROKERS[2:],
            [],
        ),
        (
            "missing_online",
            _TAGS,
            {"east": (2, None, True, None, None), "west": (1, None, False, None, None)},
            [],
            [],
        ),
        (
            "zero_online",
            _TAGS,
            {"east": (2, 0, True, False, -2), "west": (1, 0, False, False, -2)},
            [],
            [],
        ),
    ],
)
def test_placement_domain_losses_preserve_sdk_outcomes_after_spawn(
    client: TestClient,
    tmp_path: Path,
    placement_variant: str,
    tags: list[dict[str, str | None]],
    expected: dict[str, tuple[int | bool | None, ...]],
    unmapped: list[str],
    conflicts: list[str],
) -> None:
    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    other_key = {"broker": _BROKERS[0], "key": "rack", "value": "r1"}
    submitted = [*tags, other_key]
    # The manual scenario loses A and C. The tag group west still loses A and B.
    manual = [
        {"broker": broker, "domain": domain}
        for broker, domain in zip(_BROKERS, ("manual", "other", "manual"), strict=True)
    ]
    parameters = {"failureDomains": manual, "failedDomains": ["manual"], "nodeTags": submitted}
    path, summary = _completed(client, snapshot, headers, parameters)
    assert summary["nodeTags"] == sorted(
        submitted, key=lambda tag: (tag["broker"], tag["key"], tag["value"] or "")
    )
    response = client.get(f"{path}/queues", params=_query(snapshot), headers=headers)
    assert response.status_code == 200
    ops, payments = response.json()["items"]
    assert ops["vhost"] == "/ops"
    assert ops["placementDomains"]["unmappedMembers"] is None
    assert payments["memberPlacementTag"]["value"] == "az"
    assert payments["requiredMajority"] == 2
    assert payments["impact"]["failedMembers"] == [_BROKERS[0], _BROKERS[2]]
    report = payments["placementDomains"]
    assert report["unmappedMembers"] == unmapped
    assert report["conflictingMembers"] == conflicts
    assert {
        group["domain"]: (
            group["remainingMemberCount"],
            group["remainingOnlineCount"],
            group["loss"]["memberMajorityAfterFailure"],
            group["loss"]["observedOnlineMajorityAfterFailure"],
            group["loss"]["observedFailureMarginAfterFailure"],
        )
        for group in report["groups"]
    } == expected

    base = tmp_path / "quorum-resilience"
    auditor = ClusterAuditor.from_files(
        base.with_suffix(".definitions.json"),
        queues_path=base.with_suffix(".queues.json"),
        exchanges_path=base.with_suffix(".exchanges.json"),
    )
    direct = (
        auditor.quorum_resilience(node_tags=tuple(QuorumNodeTag(**tag) for tag in submitted))
        .queues[1]
        .placement_domains
    )
    assert direct is not None
    assert report["evidence"] == [
        {"broker": tag.broker, "key": tag.key, "value": tag.value, "valueOmitted": False}
        for tag in direct.evidence
    ]
    for group, sdk in zip(report["groups"], direct.groups, strict=True):
        assert group["members"] == list(sdk.members)
        assert group["leader"] == sdk.leader
        assert group["onlineMembers"] == (
            None if sdk.online_members is None else list(sdk.online_members)
        )
        if placement_variant == "missing_online":
            assert group["onlineMembers"] is None
        if placement_variant == "zero_online":
            assert group["onlineMembers"] == []


def test_node_tag_replay_recovery_and_clearing_are_owner_and_revision_scoped(
    client: TestClient,
) -> None:
    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    conflict = {**_TAGS[0], "value": None}
    submitted = [*_TAGS, conflict]
    path, summary = _completed(client, snapshot, headers, {"nodeTags": submitted})
    assert len(summary["nodeTags"]) == 4
    replay = client.post(
        _RUNS, json={**snapshot, "nodeTags": [*reversed(submitted), _TAGS[0]]}, headers=headers
    )
    assert replay.status_code == 200
    assert path.endswith(replay.json()["runId"])
    other_values = client.post(_RUNS, json={**snapshot, "nodeTags": _TAGS}, headers=headers)
    assert other_values.status_code == 409
    assert other_values.json()["error"]["code"] == "idempotency_key_reused"

    recovery_path = f"{_RUNS}/by-key"
    recovered = client.get(recovery_path, params=_query(snapshot), headers=headers)
    assert recovered.status_code == 200
    assert recovered.headers["cache-control"] == "no-store"
    assert recovered.json()["result"] == summary
    other_owner = client.get(
        recovery_path,
        params=_query(snapshot),
        headers={**headers, "X-Session-Token": str(uuid4())},
    )
    assert other_owner.status_code == 404
    assert other_owner.headers["cache-control"] == "no-store"
    stale = client.get(
        recovery_path, params={"snapshot_revision": f"sha256:{'0' * 64}"}, headers=headers
    )
    assert stale.status_code == 409
    assert stale.headers["cache-control"] == "no-store"
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"

    headers["Idempotency-Key"] = str(uuid4())
    cleared, summary = _completed(client, snapshot, headers, {"nodeTags": []})
    assert summary["nodeTags"] == []
    page = client.get(f"{cleared}/queues", params=_query(snapshot), headers=headers).json()
    assert page["items"][1]["placementDomains"]["groups"] == []
    assert page["items"][1]["placementDomains"]["evidence"] == []


@pytest.mark.parametrize("placement_variant", ["unsafe_inputs"])
def test_unsafe_tags_and_manual_labels_never_reach_admission_or_retention(
    client: TestClient,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    good = _TAGS[1]
    header_marker = "fixture-header-proof"
    for parameters in (
        {"nodeTags": [{**good, "value": _SYNTHETIC_URI}]},
        {"nodeTags": [{**good, "key": f"Authorization: Bearer {header_marker}"}]},
        {"nodeTags": [{**good, "value": f"Proxy-Authorization: Basic {header_marker}"}]},
        {"nodeTags": [{**good, "key": f"az-{_SYNTHETIC_HASH}"}]},
        {"nodeTags": [{**good, "value": f"west-{_SYNTHETIC_HASH}"}]},
        {"nodeTags": [{**good, "value": "[redacted]"}]},
        {"nodeTags": [{**good, "value": ""}]},
        {"nodeTags": [{**good, "key": " "}]},
        {"nodeTags": [{**good, "broker": "rabbit@classic-only"}]},
        {"nodeTags": [{**good, "broker": f"rabbit@{_SYNTHETIC_HASH}"}]},
        {"nodeTags": [{**good, _SYNTHETIC_URI: "extra"}]},
        {"nodeTags": [good] * 201},
        {"failureDomains": [{"broker": _BROKERS[1], "domain": f"manual-{_SYNTHETIC_HASH}"}]},
    ):
        response = client.post(_RUNS, json={**snapshot, **parameters}, headers=headers)
        assert response.status_code == 422
        assert all(
            marker not in response.text
            for marker in (_SYNTHETIC_HASH, _SYNTHETIC_URI, header_marker)
        )
    unadmitted = client.get(f"{_RUNS}/by-key", params=_query(snapshot), headers=headers)
    assert unadmitted.status_code == 404
    assert unadmitted.headers["cache-control"] == "no-store"
    assert not list((tmp_path / "results").iterdir())

    path, summary = _completed(client, snapshot, headers, {"nodeTags": [good]})
    assert _BROKERS[0] not in summary["brokerNodes"]
    response = client.get(f"{path}/queues", params=_query(snapshot), headers=headers)
    assert response.status_code == 200
    assert response.json()["items"][1]["placementDomains"]["unmappedMembers"] == [_BROKERS[2], None]
    result_file = tmp_path / "results" / f"{path.rsplit('/', 1)[1]}.json"
    for output in (
        response.content,
        result_file.read_bytes(),
        caplog.text.encode(),
        "".join(capfd.readouterr()).encode(),
    ):
        assert _SYNTHETIC_HASH.encode() not in output
        assert _SYNTHETIC_URI.encode() not in output
        assert header_marker.encode() not in output


@pytest.mark.parametrize(
    ("placement_variant", "status", "sdk_value", "uncertainties"),
    [
        ("operator", "known", "region", []),
        ("regular", "known", "rack", []),
        ("argument", "known", "az", []),
        ("null_operator", "unknown", None, ["broker_default_not_captured", "captured_null"]),
        ("contradictory", "unknown", None, ["broker_default_not_captured", "conflicting_evidence"]),
        ("sdk_redacted", "unknown", None, ["broker_default_not_captured", "invalid_value"]),
        ("captured_hash", "known", f"tag-{_SYNTHETIC_HASH}", []),
        ("older_broker", "not_applicable", None, []),
    ],
)
def test_placement_tag_matches_public_sdk_after_spawn_and_is_safe_before_retention(
    client: TestClient,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    placement_variant: str,
    status: str,
    sdk_value: str | None,
    uncertainties: list[str],
) -> None:
    files = [
        (tmp_path / f"quorum-resilience.{role}.json")
        for role in ("definitions", "queues", "exchanges")
    ]
    auditor = ClusterAuditor.from_files(files[0], queues_path=files[1], exchanges_path=files[2])
    sdk_rows = auditor.quorum_resilience().queues
    assert [row.queue.id.vhost for row in sdk_rows] == ["/ops", "/payments"]
    tag = sdk_rows[1].member_placement_tag
    assert (tag.status, tag.value, list(tag.uncertainties)) == (status, sdk_value, uncertainties)

    snapshot = _snapshot(client)
    headers = {"X-Session-Token": str(uuid4()), "Idempotency-Key": str(uuid4())}
    path, _ = _completed(client, snapshot, headers, {})
    response = client.get(f"{path}/queues", params=_query(snapshot), headers=headers)
    assert response.status_code == 200
    page = response.json()
    for row, sdk in zip(page["items"], sdk_rows, strict=True):
        assert row["vhost"] == sdk.queue.id.vhost
        setting = sdk.member_placement_tag
        expected_evidence = []
        for item in setting.evidence:
            value = item.value
            policy_name = item.policy_name
            if value == "[redacted]" or (isinstance(value, str) and _SYNTHETIC_HASH in value):
                value = None
            if policy_name is not None and _SYNTHETIC_HASH in policy_name:
                policy_name = None
            expected_evidence.append(
                {
                    "source": item.source,
                    "policyName": policy_name,
                    "value": value,
                    "valueOmitted": item.value is not None and value is None,
                }
            )
        assert row["memberPlacementTag"] == {
            "status": setting.status,
            "value": None if placement_variant == "captured_hash" else setting.value,
            "evidence": expected_evidence,
            "uncertainties": list(setting.uncertainties),
        }
    if placement_variant == "null_operator":
        assert [
            (item.source, item.value)
            for item in tag.evidence
            if item.source
            in {
                "effective_policy",
                "operator_policy",
            }
        ] == [("effective_policy", "az"), ("operator_policy", None)]
    if placement_variant == "sdk_redacted":
        assert [item.value for item in tag.evidence] == ["[redacted]", "[redacted]"]

    result_file = tmp_path / "results" / f"{page['runId']}.json"
    for output in (
        response.content,
        result_file.read_bytes(),
        "".join(capfd.readouterr()).encode(),
    ):
        for marker in (
            _SYNTHETIC_HASH,
            _SYNTHETIC_URI,
            "password_hash",
            "[redacted]",
            "opaque-placement-fixture",
        ):
            assert marker.encode() not in output


def test_quorum_projection_retains_an_sdk_explicitly_unset_default() -> None:
    auditor = ClusterAuditor.from_files(
        _CAPTURES / "quorum-resilience.definitions.json",
        queues_path=_CAPTURES / "quorum-resilience.queues.json",
        exchanges_path=_CAPTURES / "quorum-resilience.exchanges.json",
        quorum_placement_default=QuorumPlacementDefault(tag_key=None),
    )
    context = ResultEnvelopeContext(
        operation=OperationKind.QUORUM_RESILIENCE,
        source=AnalysisSource.STATIC,
        analysis_id="quorum-resilience",
        snapshot_revision="fixture-revision",
        parameters={},
    )
    result = BytesIO(execute_quorum_resilience(auditor.topology, context))
    result.readline()
    (row,) = read_indexed_rows(result, QuorumQueueRow, 2, 0, 1)
    assert row.vhost == "/ops"
    assert row.member_placement_tag.model_dump(mode="json", by_alias=True) == {
        "status": "unset",
        "value": None,
        "evidence": [
            {"source": "broker_default", "policyName": None, "value": None, "valueOmitted": False}
        ],
        "uncertainties": [],
    }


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
