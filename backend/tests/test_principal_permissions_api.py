import json
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from core.security import AppRole, AuthMode, Principal, get_principal
from main import app

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path


_LIST = "/api/topology/principals"
_DETAIL = "/api/topology/principals/detail"
_EXPOSURE = "/api/topology/principals/exposure"
_VHOSTS = "/api/topology/vhost-permissions"
_VHOST_DETAIL = "/api/topology/vhost-permissions/detail"
_USER = "BrokerAdmin / +"
_HASH = "capture-test-private-hash-marker"
_PATTERN = r"^<b>orders</b>\..*$"


def _user(name: str, *tags: str) -> dict[str, object]:
    return {
        "name": name,
        "tags": list(tags),
        "password_hash": _HASH,
        "hashing_algorithm": "rabbit_password_hashing_sha256",
    }


def _ordinary(name: str, vhost: str, write: str = _PATTERN) -> dict[str, str]:
    return {"user": name, "vhost": vhost, "configure": "^$", "write": write, "read": ""}


def _definitions(**sections: object) -> dict[str, object]:
    return {"vhosts": [{"name": "/a"}, {"name": "/z"}], **sections}


def _full_capture() -> dict[str, object]:
    return _definitions(
        vhosts=[{"name": name} for name in ("/z", "/a", "/cleared", "/no-routes / +")],
        users=[
            _user(_USER, "management", "administrator"),
            _user("conflicting", "management"),
            _user("conflicting", "monitoring"),
            _user("no-grants"),
        ],
        permissions=[
            _ordinary(_USER, "/z", ".*"),
            _ordinary("grant-only", "/a"),
            _ordinary(_USER, "/a"),
            _ordinary(_USER, "/a", "^other$"),
        ],
        topic_permissions=[
            {"user": _USER, "vhost": "/a", "exchange": "events", "write": "^event", "read": ".*"},
            {"user": "topic-only", "vhost": "/z", "exchange": "topic", "write": "", "read": "^$"},
        ],
        parameters=[
            _limits("/a", {"max-queues": 0, "max-connections": "invalid"}),
            _limits("/z", {"max-queues": 9_007_199_254_740_993, "max-connections": -7}),
            _limits("/cleared", []),
        ],
    )


def _limits(vhost: str, value: object) -> dict[str, object]:
    return {"vhost": vhost, "component": "vhost-limits", "name": "limits", "value": value}


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    (tmp_path / "definitions.json").write_text(json.dumps(_full_capture()), encoding="utf-8")
    (tmp_path / "manifest.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "analyses": [
                    {
                        "analysisId": "shared",
                        "label": "Shared capture with principal evidence",
                        "clusters": [{"definitionsPath": "definitions.json"}],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(tmp_path))
    monkeypatch.setenv("RABBITMQ_AUTH_MODE", "none")
    monkeypatch.setenv("RABBITMQ_ANALYSIS_RESULTS_DIR", str(tmp_path / "results"))
    app.dependency_overrides.clear()
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def _upload(
    client: TestClient, owner: dict[str, str], definitions: dict[str, object], status: int = 201
) -> dict[str, str]:
    response = client.post(
        "/api/definitions/upload",
        data={"analysis_id": "private"},
        files={
            "definitions_file": ("definitions.json", json.dumps(definitions), "application/json")
        },
        headers=owner,
    )
    assert response.status_code == status, response.text
    return {
        "source": "session",
        "analysis_id": "private",
        "snapshot_revision": response.json()["analysis"]["snapshotRevision"],
    }


def test_principal_list_and_exact_detail_use_the_normalized_upload(client: TestClient) -> None:
    owner = {"X-Session-Token": str(uuid4())}
    snapshot = _upload(client, owner, _full_capture())
    page = client.post(_LIST, json={**snapshot, "search": "GRANTS", "limit": 1}, headers=owner)
    assert page.status_code == 200
    assert page.headers["Cache-Control"] == "no-store"
    assert page.json() == {
        "snapshotRevision": snapshot["snapshot_revision"],
        "usersCaptured": True,
        "permissionCount": 4,
        "topicPermissionCount": 2,
        "offset": 0,
        "limit": 1,
        "total": 1,
        "items": ["no-grants"],
    }
    next_page = client.post(_LIST, json={**snapshot, "offset": 1, "limit": 3}, headers=owner)
    assert next_page.json()["items"] == ["conflicting", "grant-only", "no-grants"]
    assert next_page.json()["total"] == 5
    assert client.post(_LIST, json={**snapshot, "limit": 101}, headers=owner).status_code == 422

    detail = client.post(_DETAIL, json={**snapshot, "name": _USER}, headers=owner)
    assert detail.status_code == 200
    assert detail.headers["Cache-Control"] == "no-store"
    row = detail.json()
    assert set(row) == {
        "snapshotRevision",
        "name",
        "usersCaptured",
        "managementTags",
        "exposure",
        "permissionTotal",
        "topicPermissionTotal",
        "permissionOffset",
        "topicPermissionOffset",
        "limit",
        "permissions",
        "topicPermissions",
    }
    assert row["snapshotRevision"] == snapshot["snapshot_revision"]
    assert row["name"] == _USER
    assert row["managementTags"] == ["administrator", "management"]
    assert row["exposure"] == {
        "ordinaryGrantCount": 2,
        "topicGrantCount": 1,
        "ordinaryWildcardCount": 1,
        "topicWildcardCount": 1,
        "conflictCount": 1,
    }
    assert [group["vhost"] for group in row["permissions"]] == ["/a", "/z"]
    assert row["permissions"][0]["grants"] == [
        {
            "configure": {"text": "^$", "isWildcard": False},
            "write": {"text": pattern, "isWildcard": False},
            "read": {"text": "", "isWildcard": False},
        }
        for pattern in (_PATTERN, "^other$")
    ]
    assert row["permissions"][1]["grants"][0]["write"] == {"text": ".*", "isWildcard": True}
    assert row["topicPermissions"] == [
        {
            "vhost": "/a",
            "exchange": "events",
            "write": {"text": "^event", "isWildcard": False},
            "read": {"text": ".*", "isWildcard": True},
        }
    ]

    for name in ("grant-only", "topic-only", "conflicting", "no-grants"):
        response = client.post(_DETAIL, json={**snapshot, "name": name}, headers=owner)
        assert response.status_code == 200
        assert _HASH not in response.text
        principal = response.json()
        assert principal["managementTags"] == ([] if name == "no-grants" else None)
        if name in {"no-grants", "conflicting"}:
            assert principal["permissions"] == principal["topicPermissions"] == []

    unmatched = client.post(_DETAIL, json={**snapshot, "name": _USER.lower()}, headers=owner)
    assert unmatched.status_code == 404
    assert unmatched.json()["error"]["code"] == "captured_principal_not_found"
    graph = client.get(
        "/api/topology",
        params={
            "source": snapshot["source"],
            "analysis_id": snapshot["analysis_id"],
        },
        headers=owner,
    )
    export = client.get("/api/topology/export", params=snapshot, headers=owner)
    for response in (graph, export):
        assert response.status_code == 200
        assert response.json()["nodes"] == response.json()["edges"] == []
        for field in (_USER, "grant-only", "managementTags", "topicPermissions", "^event"):
            assert field not in response.text
    for response in (page, next_page, detail, graph, export):
        for secret in (_HASH, "password_hash", "passwordHash", "hashing_algorithm"):
            assert secret not in response.text


@pytest.mark.parametrize(
    ("sections", "name", "counts", "evidence"),
    [
        ({}, None, (False, None, None), None),
        ({"users": [], "permissions": [], "topic_permissions": []}, None, (True, 0, 0), None),
        (
            {"permissions": [_ordinary("only-grant", "/a")], "topic_permissions": []},
            "only-grant",
            (False, 1, 0),
            (None, True, []),
        ),
        (
            {"users": [_user("declared")], "topic_permissions": []},
            "declared",
            (True, None, 0),
            ([], None, []),
        ),
        (
            {"users": [_user("declared")], "permissions": []},
            "declared",
            (True, 0, None),
            ([], [], None),
        ),
    ],
)
def test_capture_sections_preserve_missing_and_empty_evidence(
    client: TestClient,
    sections: dict[str, object],
    name: str | None,
    counts: tuple[bool, int | None, int | None],
    evidence: tuple[object, object, object] | None,
) -> None:
    owner = {"X-Session-Token": str(uuid4())}
    snapshot = _upload(client, owner, _definitions(**sections))
    response = client.post(_LIST, json=snapshot, headers=owner)
    assert response.status_code == 200
    page = response.json()
    assert (page["usersCaptured"], page["permissionCount"], page["topicPermissionCount"]) == counts
    if name is None:
        assert page["items"] == []
        return
    assert page["items"] == [name]
    detail = client.post(_DETAIL, json={**snapshot, "name": name}, headers=owner)
    assert detail.status_code == 200
    row = detail.json()
    assert row["usersCaptured"] == counts[0]
    assert evidence is not None
    assert row["managementTags"] == evidence[0]
    assert (bool(row["permissions"]) if evidence[1] is True else row["permissions"]) == evidence[1]
    assert row["topicPermissions"] == evidence[2]
    assert row["exposure"] == {
        "ordinaryGrantCount": counts[1],
        "topicGrantCount": counts[2],
        "ordinaryWildcardCount": None if counts[1] is None else 0,
        "topicWildcardCount": None if counts[2] is None else 0,
        "conflictCount": 0,
    }


def test_exposure_filters_apply_before_paging_and_count_distinct_sdk_evidence(
    client: TestClient,
) -> None:
    owner = {"X-Session-Token": str(uuid4())}
    repeated = _ordinary("svc/duplicate", "/a", ".*")
    conflicted = _ordinary("svc/conflict", "/a", ".*")
    capture = _definitions(
        permissions=[
            _ordinary("svc/anchored", "/a", "^.*$"),
            conflicted,
            conflicted,
            _ordinary("svc/conflict", "/a", "^.*$"),
            repeated,
            repeated,
            _ordinary("svc/both", "/z", ".*"),
            _ordinary("svc/both", "/a", "^order$"),
            _ordinary("svc/both", "/a", "^report$"),
            _ordinary("other", "/a", ".*"),
        ],
        topic_permissions=[],
    )
    snapshot = _upload(client, owner, capture)

    def names(**filters: object) -> dict[str, object]:
        response = client.post(
            _LIST, json={**snapshot, "search": "SvC/", "limit": 1, **filters}, headers=owner
        )
        assert response.status_code == 200, response.text
        assert _HASH not in response.text
        return response.json()

    first = names(wildcardsOnly=True)
    assert first["items"] == ["svc/both"]
    assert first["total"] == 2
    assert names(wildcardsOnly=True, offset=1)["items"] == ["svc/duplicate"]
    assert names(wildcardsOnly=True, offset=2)["items"] == []
    assert names(conflictsOnly=True, offset=1)["items"] == ["svc/conflict"]
    assert names(wildcardsOnly=True, conflictsOnly=True)["total"] == 1
    assert names(wildcardsOnly=True, conflictsOnly=True)["items"] == ["svc/both"]

    for name, wildcard_count, conflict_count in (
        ("svc/anchored", 0, 0),
        ("svc/conflict", 0, 1),
        ("svc/duplicate", 1, 0),
    ):
        detail = client.post(_DETAIL, json={**snapshot, "name": name}, headers=owner)
        assert detail.status_code == 200, detail.text
        assert detail.json()["exposure"] == {
            "ordinaryGrantCount": 1,
            "topicGrantCount": 0,
            "ordinaryWildcardCount": wildcard_count,
            "topicWildcardCount": 0,
            "conflictCount": conflict_count,
        }
        assert detail.json()["usersCaptured"] is False
        assert detail.json()["managementTags"] is None


def test_exposure_pages_preserve_sdk_order_exact_scope_and_safe_patterns(
    client: TestClient,
) -> None:
    owner = {"X-Session-Token": str(uuid4())}
    marker_uri = "amqps://fixture-user:fixture-secret@example.invalid"
    marker_hash = "$argon2id$fixture-pattern-hash"
    capture = _full_capture()
    capture["permissions"] = [
        _ordinary(_USER, "/a", "^.*$"),
        _ordinary(_USER, "/a", ".*"),
        _ordinary(_USER, "/a", ".*"),
        _ordinary(_USER, "/a", marker_hash),
        _ordinary(_USER, "/z", marker_uri),
    ]
    capture["topic_permissions"] = [
        {"user": _USER, "vhost": "/a", "exchange": "", "write": "^.*$", "read": ".*"},
    ]
    snapshot = _upload(client, owner, capture)

    def read(kind: str, **paging: int) -> dict[str, object]:
        response = client.post(
            _EXPOSURE, json={**snapshot, "name": _USER, "kind": kind, **paging}, headers=owner
        )
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-store"
        for secret in (_HASH, "password_hash", "hashing_algorithm", marker_uri, marker_hash):
            assert secret not in response.text
        return response.json()["page"]

    ordinary = read("ordinary_grants", limit=1, offset=1)
    assert ordinary == {
        "offset": 1,
        "limit": 1,
        "total": 2,
        "items": [{"vhost": "/z", "exchange": None}],
    }
    assert read("topic_grants")["items"] == [{"vhost": "/a", "exchange": ""}]
    assert read("ordinary_wildcards")["items"] == []
    assert read("topic_wildcards")["items"] == [
        {
            "vhost": "/a",
            "exchange": "",
            "field": "read",
            "grant": {
                "exchange": "",
                "write": {"text": "^.*$", "isWildcard": False},
                "read": {"text": ".*", "isWildcard": True},
            },
        }
    ]
    for offset, (pattern, wildcard) in enumerate(((None, False), (".*", True), ("^.*$", False))):
        page = read("conflicts", limit=1, offset=offset)
        assert page["total"] == 3
        (row,) = page["items"]
        assert set(row) == {"vhost", "exchange", "candidateNumber", "candidateCount", "grant"}
        assert row["vhost"] == "/a" and row["exchange"] is None
        assert row["candidateNumber"] == offset + 1 and row["candidateCount"] == 3
        assert row["grant"]["write"] == {"text": pattern, "isWildcard": wildcard}
    assert read("conflicts", offset=10**30)["items"] == []

    detail = client.post(_DETAIL, json={**snapshot, "name": _USER}, headers=owner)
    assert marker_uri not in detail.text and marker_hash not in detail.text
    assert detail.json()["exposure"]["ordinaryWildcardCount"] == 0
    assert detail.json()["exposure"]["topicWildcardCount"] == 1
    paged_detail = client.post(
        _DETAIL,
        json={
            **snapshot,
            "name": _USER,
            "permissionOffset": 1,
            "topicPermissionOffset": 0,
            "limit": 1,
        },
        headers=owner,
    ).json()
    assert paged_detail["exposure"] == detail.json()["exposure"]
    assert (paged_detail["permissionOffset"], paged_detail["topicPermissionOffset"]) == (1, 0)
    assert paged_detail["permissions"] == [
        {"vhost": "/a", "grants": detail.json()["permissions"][0]["grants"][1:2]}
    ]
    assert paged_detail["topicPermissions"] == detail.json()["topicPermissions"]
    assert paged_detail["permissionTotal"] == sum(
        len(group["grants"]) for group in detail.json()["permissions"]
    )
    exact = client.post(
        _EXPOSURE, json={**snapshot, "name": _USER.lower(), "kind": "conflicts"}, headers=owner
    )
    assert exact.status_code == 404
    assert exact.json()["error"]["code"] == "captured_principal_not_found"


@pytest.mark.parametrize(("section", "total"), [({}, None), ({"topic_permissions": []}, 0)])
def test_topic_exposure_distinguishes_omitted_and_empty_sections(
    client: TestClient, section: dict[str, object], total: int | None
) -> None:
    owner = {"X-Session-Token": str(uuid4())}
    snapshot = _upload(client, owner, _definitions(users=[_user(_USER)], **section))
    for kind in ("topic_grants", "topic_wildcards"):
        response = client.post(
            _EXPOSURE, json={**snapshot, "name": _USER, "kind": kind}, headers=owner
        )
        assert response.status_code == 200
        assert _HASH not in response.text
        page = response.json()["page"]
        assert (None if page is None else page["total"]) == total


def test_shared_report_is_readable_without_browser_session_in_none_mode(client: TestClient) -> None:
    shared = next(
        row for row in client.get("/api/analyses").json()["static"] if row["analysisId"] == "shared"
    )
    snapshot = {
        "source": "static",
        "analysis_id": "shared",
        "snapshot_revision": shared["snapshotRevision"],
    }
    body = {
        "source": "static",
        "analysisId": snapshot["analysis_id"],
        "snapshotRevision": snapshot["snapshot_revision"],
    }
    page = client.post(_LIST, json=body)
    detail = client.post(_DETAIL, json={**body, "name": _USER})
    assert _USER in page.json()["items"]
    assert detail.json()["managementTags"] == ["administrator", "management"]
    assert detail.json()["permissions"][0]["grants"][0]["write"]["text"] == _PATTERN
    for response in (page, detail):
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        assert _HASH not in response.text

    export = client.get("/api/topology/export", params=snapshot)
    assert export.status_code == 200
    for field in (_USER, json.dumps(_PATTERN), _HASH, "managementTags", "topicPermissions"):
        assert field not in export.text


@pytest.mark.parametrize(
    ("path", "field"),
    [
        (_LIST, "search"),
        (_DETAIL, "name"),
        (_EXPOSURE, "name"),
        (_VHOSTS, "search"),
        (_VHOST_DETAIL, "name"),
    ],
)
def test_permission_reads_reject_query_strings(client: TestClient, path: str, field: str) -> None:
    body = {
        "source": "static",
        "analysisId": "shared",
        "snapshotRevision": "sha256:" + "a" * 64,
        field: _USER,
    }
    if path == _EXPOSURE:
        body["kind"] = "topic_wildcards"
    assert client.get(path).status_code == 405
    response = client.post(path, json=body, params={field: _USER})
    assert response.status_code == 422
    assert response.json()["error"]["issues"] == [
        {"field": "query", "code": "extra_forbidden", "message": "Unknown field."}
    ]
    assert _USER not in response.text


def test_report_requires_viewer_owner_and_current_session_revision(client: TestClient) -> None:
    owner = {"X-Session-Token": str(uuid4())}
    another_owner = {"X-Session-Token": str(uuid4())}
    initial = _upload(client, owner, _full_capture())
    replacement = _upload(client, owner, _definitions(users=[_user(_USER)]), status=200)
    assert replacement["snapshot_revision"] != initial["snapshot_revision"]

    async def viewer() -> Principal:
        return Principal(
            principal_id="anonymous", roles=frozenset({AppRole.VIEWER}), auth_mode=AuthMode.NONE
        )

    app.dependency_overrides[get_principal] = viewer
    reads = (
        (_LIST, {}),
        (_DETAIL, {"name": _USER}),
        (_EXPOSURE, {"name": _USER, "kind": "topic_wildcards"}),
        (_VHOSTS, {}),
        (_VHOST_DETAIL, {"name": "/a"}),
    )
    for path, selection in reads:
        inaccessible = client.post(path, json={**replacement, **selection}, headers=another_owner)
        missing = client.post(
            path, json={**replacement, **selection, "analysis_id": "missing"}, headers=owner
        )
        assert inaccessible.status_code == missing.status_code == 404
        assert inaccessible.json() == missing.json()
        assert inaccessible.headers["Cache-Control"] == "no-store"
        assert client.post(path, json={**replacement, **selection}).status_code == 400
        stale = client.post(path, json={**initial, **selection}, headers=owner)
        assert stale.status_code == 409
        assert stale.headers["Cache-Control"] == "no-store"
        assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
        assert (
            client.post(path, json={**replacement, **selection}, headers=owner).status_code == 200
        )

    async def no_role() -> Principal:
        return Principal(principal_id="anonymous", roles=frozenset(), auth_mode=AuthMode.NONE)

    app.dependency_overrides[get_principal] = no_role
    for path, selection in reads:
        response = client.post(path, json={**replacement, **selection}, headers=owner)
        assert response.status_code == 403
        assert response.json()["error"]["code"] == "forbidden"


def test_vhost_inventory_search_paging_grants_and_caps(client: TestClient) -> None:
    shared = next(
        row for row in client.get("/api/analyses").json()["static"] if row["analysisId"] == "shared"
    )
    snapshot = {
        "source": "static",
        "analysisId": "shared",
        "snapshotRevision": shared["snapshotRevision"],
    }
    first = client.post(_VHOSTS, json={**snapshot, "limit": 2})
    assert first.status_code == 200
    assert first.headers["Cache-Control"] == "no-store"
    assert first.json() == {
        "snapshotRevision": shared["snapshotRevision"],
        "permissionsCaptured": True,
        "topicPermissionsCaptured": True,
        "offset": 0,
        "limit": 2,
        "total": 4,
        "items": ["/a", "/cleared"],
    }
    next_page = client.post(_VHOSTS, json={**snapshot, "limit": 2, "offset": 2})
    assert next_page.json()["items"] == ["/no-routes / +", "/z"]
    search = client.post(_VHOSTS, json={**snapshot, "search": "ROUTES"})
    assert search.json()["items"] == ["/no-routes / +"]
    assert search.json()["total"] == 1
    assert client.post(_VHOSTS, json={**snapshot, "limit": 101}).status_code == 422

    detail = client.post(_VHOST_DETAIL, json={**snapshot, "name": "/a", "limit": 1})
    assert detail.status_code == 200
    assert detail.headers["Cache-Control"] == "no-store"
    assert detail.json() == {
        "snapshotRevision": shared["snapshotRevision"],
        "name": "/a",
        "maxQueues": {"status": "blocked", "value": "0"},
        "maxConnections": {"status": "unavailable", "value": None},
        "permissions": {
            "offset": 0,
            "limit": 1,
            "total": 3,
            "items": [
                {
                    "principal": _USER,
                    "grant": {
                        "configure": {"text": "^$", "isWildcard": False},
                        "write": {"text": _PATTERN, "isWildcard": False},
                        "read": {"text": "", "isWildcard": False},
                    },
                }
            ],
        },
        "topicPermissions": {
            "offset": 0,
            "limit": 1,
            "total": 1,
            "items": [
                {
                    "principal": _USER,
                    "grant": {
                        "exchange": "events",
                        "write": {"text": "^event", "isWildcard": False},
                        "read": {"text": ".*", "isWildcard": True},
                    },
                }
            ],
        },
    }
    later = client.post(
        _VHOST_DETAIL, json={**snapshot, "name": "/a", "limit": 1, "permissionOffset": 2}
    )
    assert later.json()["permissions"]["items"][0]["principal"] == "grant-only"
    assert later.json()["topicPermissions"] == detail.json()["topicPermissions"]
    topic_offset = client.post(
        _VHOST_DETAIL, json={**snapshot, "name": "/a", "limit": 1, "topicPermissionOffset": 1}
    )
    assert topic_offset.json()["permissions"] == detail.json()["permissions"]
    assert topic_offset.json()["topicPermissions"] == {
        "offset": 1,
        "limit": 1,
        "total": 1,
        "items": [],
    }
    unknown = client.post(_VHOST_DETAIL, json={**snapshot, "name": "/A"})
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "captured_vhost_not_found"
    for invalid in ({"limit": 101}, {"permissionOffset": -1}, {"topicPermissionOffset": -1}):
        assert (
            client.post(_VHOST_DETAIL, json={**snapshot, "name": "/a", **invalid}).status_code
            == 422
        )

    for name, caps in (
        ("/z", (("capped", "9007199254740993"), ("unlimited", "-7"))),
        ("/cleared", (("cleared", None), ("cleared", None))),
        ("/no-routes / +", (("unset", None), ("unset", None))),
    ):
        response = client.post(_VHOST_DETAIL, json={**snapshot, "name": name})
        assert response.status_code == 200
        row = response.json()
        assert row["name"] == name
        for cap, (status, value) in zip(("maxQueues", "maxConnections"), caps, strict=True):
            assert row[cap] == {"status": status, "value": value}
        if name == "/z":
            assert row["permissions"]["items"][0]["grant"]["write"] == {
                "text": ".*",
                "isWildcard": True,
            }
        else:
            assert row["permissions"]["total"] == row["topicPermissions"]["total"] == 0
    assert _HASH not in detail.text


@pytest.mark.parametrize("topics_captured", [False, True])
def test_vhost_grant_sections_preserve_independent_presence(
    client: TestClient, topics_captured: bool
) -> None:
    owner = {"X-Session-Token": str(uuid4())}
    sections = {"topic_permissions": []} if topics_captured else {"permissions": []}
    snapshot = _upload(client, owner, _definitions(**sections))
    page = client.post(_VHOSTS, json=snapshot, headers=owner).json()
    assert page["permissionsCaptured"] is not topics_captured
    assert page["topicPermissionsCaptured"] is topics_captured
    detail = client.post(_VHOST_DETAIL, json={**snapshot, "name": "/a"}, headers=owner).json()
    empty = {"offset": 0, "limit": 20, "total": 0, "items": []}
    assert detail["permissions"] == (None if topics_captured else empty)
    assert detail["topicPermissions"] == (empty if topics_captured else None)
    assert (
        detail["maxQueues"] == detail["maxConnections"] == {"status": "unavailable", "value": None}
    )
