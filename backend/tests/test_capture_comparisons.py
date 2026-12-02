import asyncio
import json
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

import comparisons.router as comparison_routes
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
