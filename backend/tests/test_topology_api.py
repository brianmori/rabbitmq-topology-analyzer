import json
from dataclasses import replace
from pathlib import Path
from time import perf_counter
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from rabbitmq_management_sdk import ClusterAuditor
from rabbitmq_management_sdk.topology import NodeId, NodeKind

from analyses.snapshots import SnapshotMetadata, create_analysis_snapshot
from core import state
from core.security import AppRole, AuthMode, Principal, get_principal
from core.session import OwnerContext
from core.state import (
    AnalysisSource,
    CaptureCompleteness,
    configure_analysis_store,
    publish_session_analysis,
    replace_static_analyses,
)
from jobs.runtime import get_job_scheduler
from main import app
from topology.schemas import QueueLimitsQuery
from topology.sdk_bridge import serialize_queue_limits
from topology.wire_ids import TopologyWireIds, decode_node_wire_id, node_wire_id

if TYPE_CHECKING:
    from collections.abc import Iterator
    from multiprocessing.process import BaseProcess

    from httpx import Response

    from jobs.scheduler import ComputeSlotLease


@pytest.fixture(autouse=True)
def isolated_application_state() -> Iterator[None]:
    """Keep graph endpoint state and dependency overrides local to each test."""
    app.dependency_overrides.clear()
    state._session_store.clear()
    replace_static_analyses({})
    configure_analysis_store()
    yield
    app.dependency_overrides.clear()
    state._session_store.clear()
    replace_static_analyses({})


def _definitions_fixture() -> dict[str, object]:
    return {
        "users": [],
        "vhosts": [
            {
                "name": "orders",
                "description": "",
                "tags": [],
                "metadata": {
                    "description": "",
                    "tags": [],
                    "default_queue_type": "classic",
                },
            },
        ],
        "permissions": [],
        "topic_permissions": [],
        "global_parameters": [
            {"name": "internal_cluster_id", "value": "cluster-orders"},
            {"name": "cluster_name", "value": "Orders broker"},
            {"name": "cluster_tags", "value": {"environment": "test"}},
        ],
        "parameters": [
            {
                "vhost": "orders",
                "component": "shovel",
                "name": "ship-orders",
                "value": {
                    "src-protocol": "amqp091",
                    "src-uri": "amqp://user:super-secret@secret.internal/orders",
                    "src-queue": "orders-q",
                    "dest-protocol": "amqp091",
                    "dest-uri": "amqp://user:super-secret@secret.internal/orders",
                    "dest-queue": "orders-q",
                },
            },
        ],
        "policies": [],
        "queues": [
            {
                "name": "orders-q",
                "vhost": "orders",
                "durable": True,
                "auto_delete": False,
                "arguments": {
                    "x-queue-type": "classic",
                    "x-dead-letter-exchange": "missing-target",
                },
            },
            {
                "name": "default-q",
                "vhost": "orders",
                "durable": True,
                "auto_delete": False,
                "arguments": {
                    "x-queue-type": "classic",
                    "x-dead-letter-exchange": "",
                    "x-dead-letter-routing-key": "default-q",
                },
            },
        ],
        "exchanges": [
            {
                "name": "orders-x",
                "vhost": "orders",
                "type": "topic",
                "durable": True,
                "auto_delete": False,
                "internal": False,
                "arguments": {"alternate-exchange": "missing-target"},
            },
        ],
        "bindings": [
            {
                "source": "orders-x",
                "vhost": "orders",
                "destination": "orders-q",
                "destination_type": "queue",
                "routing_key": "orders.*",
                "arguments": {"credential": "binding-secret-a"},
            },
            {
                "source": "orders-x",
                "vhost": "orders",
                "destination": "orders-q",
                "destination_type": "queue",
                "routing_key": "orders.*",
                "arguments": {"credential": "binding-secret-b"},
            },
        ],
    }


def _sdk_loaded_snapshot(
    tmp_path: Path, definitions: dict[str, object] | None = None
) -> state.AnalysisSnapshot:
    definitions_path = tmp_path / "definitions.json"
    definitions_path.write_text(
        json.dumps(_definitions_fixture() if definitions is None else definitions), encoding="utf-8"
    )
    auditor = ClusterAuditor.from_files(
        definitions_path=definitions_path,
        in_cluster_amqp_hosts=("secret.internal",),
        cluster_label="Orders fixture",
    )
    return create_analysis_snapshot(
        auditor.topology,
        SnapshotMetadata(
            analysis_id="orders-fixture",
            source=AnalysisSource.STATIC,
            label="Orders fixture",
            capture_completeness=CaptureCompleteness.DEFINITIONS_ONLY,
            snapshot_revision="sha256:" + "a" * 64,
            cluster_tags=dict(auditor.definitions.cluster_tags or {}),
            in_cluster_amqp_hosts=("secret.internal",),
            vhost_count=len(auditor.definitions.vhosts),
        ),
    )


def test_node_wire_ids_are_versioned_reversible_and_missing_safe() -> None:
    sdk_id = NodeId(
        cluster_id=None,
        vhost="租户/東京",
        name="orders queue",
        kind=NodeKind.QUEUE,
    )

    captured = node_wire_id(sdk_id)
    missing = node_wire_id(sdk_id, is_missing=True)

    assert captured.startswith("n1.")
    assert missing.startswith("m1.")
    assert captured != missing
    assert decode_node_wire_id(captured).node_id == sdk_id
    assert decode_node_wire_id(captured).is_missing is False
    assert decode_node_wire_id(missing).node_id == sdk_id
    assert decode_node_wire_id(missing).is_missing is True


def test_topology_endpoint_serializes_complete_safe_sdk_graph(tmp_path: Path) -> None:
    snapshot = _sdk_loaded_snapshot(tmp_path)

    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        started_at = perf_counter()
        response = client.get(
            "/api/topology",
            params={"source": "static", "analysis_id": snapshot.analysis_id},
        )
        elapsed = perf_counter() - started_at
        repeated_response = client.get(
            "/api/topology",
            params={"source": "static", "analysis_id": snapshot.analysis_id},
        )

    assert response.status_code == 200
    assert repeated_response.status_code == 200
    assert elapsed < 2
    body = response.json()
    assert repeated_response.json() == body
    assert body["source"] == "static"
    assert body["analysisId"] == snapshot.analysis_id
    assert body["snapshotRevision"] == snapshot.snapshot_revision
    assert body["cluster"] == {
        "clusterId": "cluster-orders",
        "clusterName": "Orders broker",
        "clusterTags": {"environment": "test"},
        "vhostCount": 1,
        "nodeCount": len(snapshot.topology.nodes),
        "edgeCount": len(snapshot.topology.edges),
    }

    assert len(body["edges"]) == len(snapshot.topology.edges)
    assert len({edge["id"] for edge in body["edges"]}) == len(body["edges"])
    assert {edge["id"] for edge in body["edges"]} == {
        f"e1.{index}" for index in range(len(body["edges"]))
    }
    binding_edges = [edge for edge in body["edges"] if edge["type"] == "binding"]
    assert len(binding_edges) == 2
    assert binding_edges[0]["source"] == binding_edges[1]["source"]
    assert binding_edges[0]["target"] == binding_edges[1]["target"]
    assert binding_edges[0]["id"] != binding_edges[1]["id"]

    missing_nodes = [node for node in body["nodes"] if node["data"]["isMissing"]]
    assert len(missing_nodes) == 1
    assert len(body["nodes"]) == len(snapshot.topology.nodes) + 1
    assert missing_nodes[0]["id"].startswith("m1.")
    assert missing_nodes[0]["data"] == {
        "kind": "exchange",
        "name": "missing-target",
        "vhost": "orders",
        "clusterId": "cluster-orders",
        "isMissing": True,
        "exchangeType": None,
        "durable": None,
        "internal": None,
        "isDefault": None,
    }
    assert (
        sum(missing_nodes[0]["id"] in {edge["source"], edge["target"]} for edge in body["edges"])
        == 2
    )

    default_exchange = next(
        node for node in body["nodes"] if node["type"] == "exchange" and node["data"]["name"] == ""
    )
    assert default_exchange["data"]["isDefault"] is True
    assert all(node["position"] == {"x": 0.0, "y": 0.0} for node in body["nodes"])

    shovel = next(node for node in body["nodes"] if node["type"] == "shovel")
    assert shovel["data"]["source"] == {
        "vhost": "orders",
        "resourceName": "orders-q",
        "resourceKind": "queue",
        "routingKey": None,
        "isConfirmedLocal": True,
    }
    serialized = json.dumps(body)
    assert "binding-secret" not in serialized
    assert "super-secret" not in serialized
    assert "secret.internal" not in serialized
    assert "amqp091" not in serialized


def test_topology_endpoint_enforces_source_ownership_and_viewer_role(tmp_path: Path) -> None:
    snapshot = _sdk_loaded_snapshot(tmp_path)

    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        missing_session = client.get(
            "/api/topology",
            params={"source": "session", "analysis_id": snapshot.analysis_id},
        )
        unknown = client.get(
            "/api/topology",
            params={"source": "static", "analysis_id": "unknown"},
        )

        async def principal_without_role() -> Principal:
            return Principal(
                principal_id="no-role",
                roles=frozenset(),
                auth_mode=AuthMode.OIDC,
            )

        app.dependency_overrides[get_principal] = principal_without_role
        forbidden = client.get(
            "/api/topology",
            params={"source": "static", "analysis_id": snapshot.analysis_id},
        )

    assert missing_session.status_code == 400
    assert unknown.status_code == 404
    assert forbidden.status_code == 403


def test_topology_rejects_unknown_query_fields_for_a_real_sdk_snapshot(tmp_path: Path) -> None:
    snapshot = _sdk_loaded_snapshot(tmp_path)
    query = {"source": "static", "analysis_id": snapshot.analysis_id}
    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        valid = client.get("/api/topology", params=query)
        malformed = client.get("/api/topology", params={**query, "unexpected": "private-value"})
        repeated = client.get("/api/topology", params=query)

    assert valid.status_code == repeated.status_code == 200
    assert valid.json() == repeated.json()
    assert malformed.status_code == 422
    assert malformed.json()["error"]["issues"] == [
        {"field": "query", "code": "extra_forbidden", "message": "Unknown field."},
    ]


def test_topology_trace_uses_exact_snapshot_and_graph_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    snapshot = _sdk_loaded_snapshot(tmp_path)
    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        source = {"source": "static", "analysis_id": snapshot.analysis_id}
        graph = client.get("/api/topology", params=source).json()
        edge = next(edge for edge in graph["edges"] if edge["type"] == "binding")
        query = {
            **source,
            "snapshot_revision": graph["snapshotRevision"],
            "node_id": edge["source"],
            "direction": "downstream",
            "max_hops": "1",
        }
        scheduler = get_job_scheduler()
        occupied = scheduler.try_acquire_immediate()
        assert occupied is not None
        try:
            busy = client.get("/api/topology/trace", params=query)
        finally:
            scheduler.release_immediate(occupied)

        start_process = scheduler.start_immediate_process
        started_processes: list[str] = []

        def record_start(lease: ComputeSlotLease, process: BaseProcess) -> bool:
            started_processes.append(process.name)
            return start_process(lease, process)

        monkeypatch.setattr(scheduler, "start_immediate_process", record_start)
        result = client.get("/api/topology/trace", params=query)
        assert started_processes == ["analysis-topology-trace"]
        assert scheduler.compute_slots.leased == 0
        assert scheduler.run_count() == 0
        stale = client.get(
            "/api/topology/trace", params={**query, "snapshot_revision": "sha256:" + "b" * 64}
        )
        invalid_depth = client.get("/api/topology/trace", params={**query, "max_hops": "0"})
        invalid_root = client.get("/api/topology/trace", params={**query, "node_id": "invalid"})

    assert busy.status_code == 503
    assert busy.headers["Retry-After"] == "1"
    assert busy.json()["error"]["code"] == "analysis_capacity_unavailable"
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
    assert invalid_depth.status_code == 422
    assert graph["traceSupported"] is True
    assert invalid_root.status_code == 422
    assert result.status_code == 200
    assert result.headers["Cache-Control"] == "no-store"
    trace = result.json()
    assert trace["rootNodeId"] == edge["source"]
    assert trace["snapshotRevision"] == graph["snapshotRevision"]
    direct_edges = [
        candidate for candidate in graph["edges"] if candidate["source"] == edge["source"]
    ]
    assert trace["edgeIds"] == [candidate["id"] for candidate in direct_edges]
    assert set(trace["nodeIds"]) == {
        edge["source"],
        *(candidate["target"] for candidate in direct_edges),
    }
    missing_target = next(
        node for node in graph["nodes"] if node["data"]["name"] == "missing-target"
    )
    assert decode_node_wire_id(missing_target["id"]).is_missing
    assert missing_target["id"] in trace["nodeIds"]
    assert trace["downstreamEnds"] == []
    assert trace["downstreamCutoffs"] == [edge["target"]]


def test_direct_references_preserve_sdk_roles_parallel_bindings_and_missing_nodes(
    tmp_path: Path,
) -> None:
    definitions = _definitions_fixture()
    vhosts, queues, bindings, parameters = (
        definitions[key] for key in ("vhosts", "queues", "bindings", "parameters")
    )
    assert isinstance(vhosts, list) and isinstance(queues, list)
    assert isinstance(bindings, list) and isinstance(parameters, list)
    vhosts.append({"name": "archive"})
    queues.append({**queues[0], "vhost": "archive", "arguments": {"x-queue-type": "classic"}})
    bindings.append({**bindings[0], "destination": "missing-queue", "routing_key": ""})
    parameters.append(
        {
            **parameters[0],
            "name": "unconfirmed-shovel",
            "value": {
                **parameters[0]["value"],
                "src-uri": "amqp://user:secret@outside.invalid/orders",
                "dest-uri": "amqp://user:secret@outside.invalid/orders",
            },
        },
    )
    snapshot = _sdk_loaded_snapshot(tmp_path, definitions)
    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        source = {"source": "static", "analysis_id": snapshot.analysis_id}
        graph = client.get("/api/topology", params=source).json()
        nodes = {
            (node["data"]["vhost"], node["data"]["name"]): node["id"] for node in graph["nodes"]
        }
        queue = nodes["orders", "orders-q"]
        exchange = nodes["orders", "orders-x"]
        shovel = nodes["orders", "ship-orders"]
        missing_exchange = nodes["orders", "missing-target"]
        missing_queue = nodes["orders", "missing-queue"]
        unreferenced = nodes["archive", "orders-q"]
        query = {**source, "snapshot_revision": graph["snapshotRevision"]}

        def get_references(node_id: str) -> dict[str, object]:
            response = client.get(
                "/api/topology/direct-references",
                params={**query, "node_id": node_id},
            )
            assert response.status_code == 200, response.text
            assert response.headers["Cache-Control"] == "no-store"
            return response.json()

        assert get_references(queue) == {
            "snapshotRevision": graph["snapshotRevision"],
            "resourceNodeId": queue,
            "isPresent": True,
            "references": [
                {"role": "binding_target", "relatedNodeId": exchange, "routingKey": "orders.*"},
                {"role": "binding_target", "relatedNodeId": exchange, "routingKey": "orders.*"},
                {"role": "shovel_destination", "relatedNodeId": shovel, "routingKey": None},
                {"role": "shovel_source", "relatedNodeId": shovel, "routingKey": None},
            ],
        }
        assert get_references(exchange)["references"] == [
            {"role": "binding_source", "relatedNodeId": missing_queue, "routingKey": ""},
            {"role": "binding_source", "relatedNodeId": queue, "routingKey": "orders.*"},
            {"role": "binding_source", "relatedNodeId": queue, "routingKey": "orders.*"},
        ]
        assert get_references(missing_exchange) == {
            "snapshotRevision": graph["snapshotRevision"],
            "resourceNodeId": missing_exchange,
            "isPresent": False,
            "references": [
                {"role": "alternate_exchange", "relatedNodeId": exchange, "routingKey": None},
                {"role": "dead_letter_exchange", "relatedNodeId": queue, "routingKey": None},
            ],
        }
        assert get_references(unreferenced) == {
            "snapshotRevision": graph["snapshotRevision"],
            "resourceNodeId": unreferenced,
            "isPresent": True,
            "references": [],
        }


def test_direct_references_enforce_viewer_ownership_and_exact_revision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    snapshot = replace(_sdk_loaded_snapshot(tmp_path), source=AnalysisSource.SESSION)
    owner = OwnerContext(principal_id="references-viewer", session_id=str(uuid4()))
    headers = {"X-Session-Token": owner.session_id}
    resource = next(queue.id for queue in snapshot.topology.queues if queue.id.name == "orders-q")
    query = {
        "source": "session",
        "analysis_id": snapshot.analysis_id,
        "snapshot_revision": snapshot.snapshot_revision,
        "node_id": node_wire_id(resource),
    }
    path = "/api/topology/direct-references"

    async def viewer() -> Principal:
        return Principal(owner.principal_id, frozenset({AppRole.VIEWER}), AuthMode.NONE)

    async def no_role() -> Principal:
        return Principal(owner.principal_id, frozenset(), AuthMode.NONE)

    with TestClient(app) as client:
        publish_session_analysis(owner, snapshot)
        app.dependency_overrides[get_principal] = viewer
        valid = client.get(path, params=query, headers=headers)
        unknown_id = node_wire_id(replace(resource, name="unknown"))
        unknown = client.get(path, params={**query, "node_id": unknown_id}, headers=headers)
        wrong_prefix_query = {**query, "node_id": node_wire_id(resource, is_missing=True)}
        wrong_prefix = client.get(path, params=wrong_prefix_query, headers=headers)
        other_owner = client.get(path, params=query, headers={"X-Session-Token": str(uuid4())})
        missing_session = client.get(path, params=query)

        scheduler = get_job_scheduler()
        occupied = scheduler.try_acquire_immediate()
        assert occupied is not None
        try:
            busy = client.get(path, params=query, headers=headers)
            replacement = replace(snapshot, snapshot_revision="sha256:" + "b" * 64)
            publish_session_analysis(owner, replacement)
            stale = client.get(path, params=query, headers=headers)
        finally:
            scheduler.release_immediate(occupied)
        assert scheduler.compute_slots.leased == scheduler.run_count() == 0

        app.dependency_overrides[get_principal] = no_role
        forbidden = client.get(path, params=query, headers=headers)

    assert valid.status_code == 200
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "direct_reference_resource_not_found"
    assert wrong_prefix.status_code == 422
    assert wrong_prefix.json()["error"]["code"] == "direct_reference_resource_invalid"
    assert other_owner.status_code == 404
    assert other_owner.json()["error"]["code"] == "not_found"
    assert missing_session.status_code == 400
    assert busy.status_code == 503
    assert busy.headers["Retry-After"] == "1"
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
    assert forbidden.status_code == 403


def test_topology_findings_page_preserves_sdk_facts_and_exact_safe_graph_ids(
    tmp_path: Path,
) -> None:
    definitions = _definitions_fixture()
    vhosts, queues, exchanges, bindings, parameters = (
        definitions[key] for key in ("vhosts", "queues", "exchanges", "bindings", "parameters")
    )
    assert isinstance(vhosts, list) and isinstance(queues, list) and isinstance(exchanges, list)
    assert isinstance(bindings, list) and isinstance(parameters, list)
    vhosts.append({"name": "archive"})
    queues.append({**queues[0], "name": "idle", "arguments": {"x-queue-type": "classic"}})
    exchanges.append({**exchanges[0], "name": "unused", "internal": True, "arguments": {}})
    for binding in bindings:
        binding["destination"] = "missing-queue"
    shovel = parameters[0]
    for name, uri in (
        ("different-vhosts", "amqp://user:fixture-secret@outside.invalid/archive"),
        ("ambiguous-vhost", ["amqp://outside.invalid/orders", "amqp://outside.invalid/archive"]),
    ):
        parameters.append({**shovel, "name": name, "value": {**shovel["value"], "dest-uri": uri}})

    snapshot = _sdk_loaded_snapshot(tmp_path, definitions)
    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        source = {"source": "static", "analysis_id": snapshot.analysis_id}
        graph = client.get("/api/topology", params=source).json()
        path = "/api/topology/findings"
        query = {**source, "snapshot_revision": graph["snapshotRevision"]}
        response = client.get(path, params=query)
        binding_page = client.get(path, params={**query, "kind": "dangling_edge", "limit": 1})
        next_page = client.get(
            path, params={**query, "kind": "dangling_edge", "limit": 1, "offset": 1}
        )
        archive = client.get(path, params={**query, "vhost": "archive"})
        oversized = client.get(path, params={**query, "limit": 101})
        assert get_job_scheduler().compute_slots.leased == get_job_scheduler().run_count() == 0

    assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
    assert oversized.status_code == 422
    result = response.json()
    assert set(result) == {"snapshotRevision", "offset", "limit", "total", "items"}
    assert result["snapshotRevision"] == snapshot.snapshot_revision
    assert result["limit"] == 20 and result["total"] == len(result["items"])
    nodes = {(node["data"]["vhost"], node["data"]["name"]): node["id"] for node in graph["nodes"]}
    missing = nodes["orders", "missing-queue"]
    assert missing.startswith("m1.")
    parallel = [edge for edge in graph["edges"] if edge["target"] == missing]
    assert len(parallel) == 2
    assert parallel[0]["source"] == parallel[1]["source"] and parallel[0]["id"] != parallel[1]["id"]
    dangling = [
        {"kind": "dangling_edge", "edgeId": edge["id"]}
        for edge in graph["edges"]
        if (edge["source"].startswith("m1.") or edge["target"].startswith("m1."))
    ]
    assert binding_page.status_code == next_page.status_code == 200
    assert binding_page.json()["total"] == next_page.json()["total"] == len(dangling)
    assert binding_page.json()["items"] + next_page.json()["items"] == dangling[:2]
    expected_nodes = [
        ("exchange_without_outgoing_route", "unused"),
        ("internal_exchange_without_incoming_route", "unused"),
        ("queue_without_declared_ingress", "default-q"),
        ("queue_without_declared_ingress", "idle"),
        ("shovel_unresolved_vhost", "ambiguous-vhost"),
        ("shovel_unconfirmed_endpoint", "ambiguous-vhost"),
        ("shovel_unconfirmed_endpoint", "different-vhosts"),
        ("cross_vhost_shovel", "different-vhosts"),
    ]
    assert result["items"] == dangling + [
        {"kind": kind, "nodeId": nodes["orders", name]} for kind, name in expected_nodes
    ]
    assert archive.status_code == 200
    assert archive.json()["total"] == 2
    assert archive.json()["items"] == result["items"][-2:]


_SHOVEL_SAFETY_FIXTURE = (
    Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/shovel-safety.definitions.json"
)
_FINDINGS_PATH = "/api/topology/findings"
_SHOVEL_PRIVATE_MARKERS = (
    "shovel-fixture-user",
    "shovel-fixture-password",
    "shovel-source.invalid",
    "shovel-destination.invalid",
    "shovel-failover.invalid",
    "shovel-fixture-ca.pem",
    "shovel-fixture-private-hash",
    "amqp://",
    "amqps://",
)


@pytest.mark.parametrize("version_captured", [True, False])
def test_shovel_safety_preserves_sdk_acknowledgement_and_transport(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, version_captured: bool
) -> None:
    definitions = json.loads(_SHOVEL_SAFETY_FIXTURE.read_text())
    if not version_captured:
        del definitions["rabbitmq_version"]
    snapshot = _sdk_loaded_snapshot(tmp_path, definitions)
    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        source = {"source": "static", "analysis_id": snapshot.analysis_id}
        query = {**source, "snapshot_revision": snapshot.snapshot_revision}
        graph = client.get("/api/topology", params=source)
        export = client.get("/api/topology/export", params=query)
        all_findings = client.get(_FINDINGS_PATH, params=query)
        response = client.get(_FINDINGS_PATH, params={**query, "kind": "shovel_safety"})

    for output in (graph, export, all_findings, response):
        assert output.status_code == 200
        assert all(marker not in output.text for marker in _SHOVEL_PRIVATE_MARKERS)
    assert all(marker not in caplog.text for marker in _SHOVEL_PRIVATE_MARKERS)
    assert response.headers["Cache-Control"] == "no-store"
    page = response.json()
    assert page["snapshotRevision"] == snapshot.snapshot_revision
    assert page["total"] == 4
    assert all(row["kind"] != "shovel_safety" for row in all_findings.json()["items"])

    graph_ids = {
        node["data"]["name"]: node["id"]
        for node in graph.json()["nodes"]
        if node["type"] == "shovel"
    }
    sdk_rows = ClusterAuditor.from_topology(snapshot.topology).shovel_safety()
    sdk_ids = [node_wire_id(row.shovel) for row in sdk_rows]
    assert [row["nodeId"] for row in page["items"]] == sdk_ids
    assert {
        "kind": "shovel_unconfirmed_endpoint",
        "nodeId": graph_ids["shovel3.bc"],
    } in all_findings.json()["items"]

    local = "local" if version_captured else "unknown"
    default_ack = (
        ("on-confirm", "broker_default", "after_destination_confirm")
        if version_captured
        else ("unknown", "unknown", "unknown")
    )
    expected = [
        ("shovel3.ab", default_ack, local, local),
        (
            "shovel3.bc",
            ("on-publish", "explicit", "after_destination_publish"),
            "network_amqp",
            "network_amqps",
        ),
        ("shovel3.ca", ("unknown", "invalid_value", "unknown"), "mixed", local),
        ("shovel3.noack", ("no-ack", "explicit", "automatic"), local, local),
    ]
    assert page["items"] == [
        {
            "kind": "shovel_safety",
            "nodeId": graph_ids[name],
            "acknowledgement": {"mode": mode, "source": source, "timing": timing},
            "sourceTransport": {"kind": source_transport},
            "destinationTransport": {"kind": destination_transport},
        }
        for name, (mode, source, timing), source_transport, destination_transport in expected
    ]


def test_shovel_safety_filters_before_paging_and_honors_viewer_guards(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    definitions = json.loads(_SHOVEL_SAFETY_FIXTURE.read_text())
    shovels = definitions["parameters"]
    shovels.extend({**shovels[0], "name": f"shovel3.page-{index:02}"} for index in range(18))
    snapshot = replace(_sdk_loaded_snapshot(tmp_path, definitions), source=AnalysisSource.SESSION)
    owner = OwnerContext(principal_id="shovel-viewer", session_id=str(uuid4()))
    headers = {"X-Session-Token": owner.session_id}
    app.dependency_overrides[get_principal] = lambda: Principal(
        owner.principal_id, frozenset({AppRole.VIEWER}), AuthMode.NONE
    )
    query = {
        "source": "session",
        "analysis_id": snapshot.analysis_id,
        "snapshot_revision": snapshot.snapshot_revision,
        "kind": "shovel_safety",
        "vhost": "topology-demo.region-a",
    }
    with TestClient(app) as client:
        publish_session_analysis(owner, snapshot)
        first = client.get(_FINDINGS_PATH, params=query, headers=headers)
        second = client.get(_FINDINGS_PATH, params={**query, "offset": 20}, headers=headers)
        other = client.get(_FINDINGS_PATH, params=query, headers={"X-Session-Token": str(uuid4())})
        scheduler = get_job_scheduler()
        occupied = scheduler.try_acquire_immediate()
        assert occupied is not None
        try:
            busy = client.get(_FINDINGS_PATH, params=query, headers=headers)
            stale = client.get(
                _FINDINGS_PATH,
                params={**query, "snapshot_revision": "sha256:" + "b" * 64},
                headers=headers,
            )
        finally:
            scheduler.release_immediate(occupied)
        assert scheduler.compute_slots.leased == scheduler.run_count() == 0

    assert first.status_code == second.status_code == 200
    assert first.json()["total"] == second.json()["total"] == 21
    assert len(first.json()["items"]) == 20
    assert len(second.json()["items"]) == 1
    expected_ids = [
        node_wire_id(row.shovel)
        for row in ClusterAuditor.from_topology(snapshot.topology).shovel_safety()
        if row.shovel.name != "shovel3.bc"
    ]
    assert [row["nodeId"] for row in first.json()["items"] + second.json()["items"]] == expected_ids
    assert other.status_code == 404
    assert busy.status_code == 503 and busy.headers["Retry-After"] == "1"
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
    for output in (first, second, other, busy, stale):
        assert all(marker not in output.text for marker in _SHOVEL_PRIVATE_MARKERS)
    assert all(marker not in caplog.text for marker in _SHOVEL_PRIVATE_MARKERS)


@pytest.mark.parametrize("omitted_key", [None, "orders.created", "orders.#"])
def test_redundant_topic_binding_findings_preserve_exact_pairs_and_argument_coverage(
    tmp_path: Path, omitted_key: str | None
) -> None:
    fixture = (
        Path(__file__).resolve().parents[2]
        / "frontend/e2e/fixtures/topic-bindings.definitions.json"
    )
    definitions = json.loads(fixture.read_text())
    if omitted_key is not None:
        binding = next(row for row in definitions["bindings"] if row["routing_key"] == omitted_key)
        del binding["arguments"]
    snapshot = _sdk_loaded_snapshot(tmp_path, definitions)
    sdk_rows = ClusterAuditor.from_topology(snapshot.topology).redundant_topic_bindings()
    wire_ids = TopologyWireIds.from_topology(snapshot.topology)
    kind = "redundant_topic_binding"
    expected = [
        {
            "kind": kind,
            "literalEdgeId": wire_ids.edge_id(row.literal_binding),
            "wildcardEdgeId": wire_ids.edge_id(row.wildcard_binding),
        }
        for row in sdk_rows
    ]

    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        source = {"source": "static", "analysis_id": snapshot.analysis_id}
        graph = client.get("/api/topology", params=source).json()
        query = {**source, "snapshot_revision": graph["snapshotRevision"], "kind": kind}
        path = "/api/topology/findings"
        response = client.get(path, params=query)
        assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
        assert response.json()["items"] == expected
        assert response.json()["total"] == (3 if omitted_key is None else 2)
        first = client.get(path, params={**query, "vhost": "archive", "limit": 1}).json()
        second = client.get(
            path, params={**query, "vhost": "archive", "limit": 1, "offset": 1}
        ).json()
        assert first["total"] == second["total"] == 2
        assert first["items"] == expected[:1] and second["items"] == expected[1:2]

        edges = {edge["data"]["routingKey"]: edge["id"] for edge in graph["edges"]}
        orders = client.get(path, params={**query, "vhost": "orders"}).json()
        assert orders["items"] == (
            []
            if omitted_key
            else [
                {
                    "kind": kind,
                    "literalEdgeId": edges["orders.created"],
                    "wildcardEdgeId": edges["orders.#"],
                }
            ]
        )
        assert edges["orders.created"] != edges["orders.#"]
        assert "orders.updated" in edges


def test_queue_limits_use_observed_quorum_arguments_when_definitions_omit_the_map(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    with TestClient(app) as client:
        query = {"source": "static", "analysis_id": "queue-limits-missing-arguments"}
        graph = client.get("/api/topology", params=query)
        assert graph.status_code == 200, graph.text
        graph_data = graph.json()
        response = client.get(
            "/api/topology/queue-limits",
            params={**query, "snapshot_revision": graph_data["snapshotRevision"]},
        )
        assert response.status_code == 200, response.text
        (row,) = response.json()["items"]
        assert (row["vhost"], row["name"], row["queueType"]) == ("/ops", "events", "quorum")
        assert row["nodeId"] == next(
            node["id"] for node in graph_data["nodes"] if node["type"] == "queue"
        )
        for key, value in (("messageTtlMs", "3000"), ("queueExpiryMs", "8000")):
            assert row[key] == {
                "status": "known",
                "value": value,
                "uncertainties": [],
                "evidence": [
                    {
                        "source": "observed_queue_argument",
                        "policyName": None,
                        "value": value,
                        "valueOmitted": False,
                    }
                ],
            }
        assert "opaque-fixture-value" not in response.text


@pytest.fixture
def queue_limits_capture_dir(tmp_path: Path) -> Path:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    manifest = json.loads((captures / "manifest.json").read_text())
    manifest["analyses"] = [
        entry
        for entry in manifest["analyses"]
        if entry["analysisId"] in {"queue-limits", "queue-limits-definitions"}
    ]
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    for role in ("definitions", "queues", "exchanges"):
        fixture = "queue-limits" if role == "exchanges" else "stream-segment-size"
        (tmp_path / f"queue-limits.{role}.json").write_bytes(
            (captures / f"{fixture}.{role}.json").read_bytes()
        )
    return tmp_path


def _stream_argument_value(source: str, value: str) -> dict[str, object]:
    return {
        "status": "known",
        "value": value,
        "evidence": [{"source": source, "policyName": None, "value": value, "valueOmitted": False}],
        "uncertainties": [],
    }


def test_queue_limits_inventory_preserves_capture_evidence_and_canonical_ids(
    monkeypatch: pytest.MonkeyPatch, queue_limits_capture_dir: Path
) -> None:
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(queue_limits_capture_dir))
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("queue-limits-viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    path = "/api/topology/queue-limits"
    with TestClient(app) as client:
        query = {"source": "static", "analysis_id": "queue-limits"}
        graph = client.get("/api/topology", params=query).json()
        request = {**query, "snapshot_revision": graph["snapshotRevision"]}
        response = client.get(path, params=request)
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-store"
        assert "opaque-fixture-value" not in response.text
        assert "opaque-invalid-duration" not in response.text
        page = response.json()
        assert page["total"] == 5
        assert page["snapshotRevision"] == graph["snapshotRevision"]
        assert set(page) == {"snapshotRevision", "offset", "limit", "total", "items"}
        rows = {(item["vhost"], item["name"]): item for item in page["items"]}
        assert list(rows) == [
            ("/ops", "events"),
            ("/ops", "opaque-retention"),
            ("/ops", "unbounded"),
            ("/payments", "events"),
            ("/payments", "events-archive"),
        ]
        assert {key: row["nodeId"] for key, row in rows.items()} == {
            (node["data"]["vhost"], node["data"]["name"]): node["id"]
            for node in graph["nodes"]
            if node["type"] == "queue"
        }

        classic = rows["/payments", "events"]
        assert set(classic) == {
            "nodeId",
            "name",
            "vhost",
            "queueType",
            "messageTtlMs",
            "queueExpiryMs",
            "maxLength",
            "maxLengthBytes",
            "overflow",
            "streamMaxAgeMs",
            "streamMaxLengthBytes",
            "streamMaxSegmentSizeBytes",
            "streamInitialOffset",
            "streamRetentionStatus",
            "quorumDelivery",
        }
        assert classic["queueType"] == "classic"
        assert classic["quorumDelivery"] is None
        assert classic["messageTtlMs"] == {
            "status": "known",
            "value": "1000",
            "evidence": [
                {
                    "source": "effective_policy",
                    "policyName": None,
                    "value": "1000",
                    "valueOmitted": False,
                },
                {
                    "source": "queue_argument",
                    "policyName": None,
                    "value": "4000",
                    "valueOmitted": False,
                },
                {
                    "source": "regular_policy",
                    "policyName": "short-events",
                    "value": "1000",
                    "valueOmitted": False,
                },
            ],
            "uncertainties": [],
        }
        assert classic["maxLength"]["value"] == "100"
        assert classic["queueExpiryMs"]["status"] == "unset"
        assert classic["overflow"]["evidence"][0]["source"] == "broker_default"
        assert classic["streamMaxAgeMs"]["status"] == "not_applicable"
        assert classic["streamMaxSegmentSizeBytes"] is None
        assert classic["streamInitialOffset"] is None

        quorum = rows["/ops", "events"]
        assert quorum["queueType"] == "quorum"
        assert quorum["queueExpiryMs"]["value"] == "30000"
        assert quorum["maxLengthBytes"]["value"] == "8192"
        assert quorum["overflow"]["value"] == "reject-publish"
        assert quorum["streamMaxSegmentSizeBytes"] is None
        assert quorum["streamInitialOffset"] is None
        stream = rows["/payments", "events-archive"]
        assert stream["queueType"] == "stream"
        assert stream["quorumDelivery"] is None
        assert stream["streamRetentionStatus"] == "configured"
        assert stream["messageTtlMs"]["status"] == "not_applicable"
        assert stream["streamMaxAgeMs"]["value"] == "7200000"
        assert [item["value"] for item in stream["streamMaxAgeMs"]["evidence"]] == ["7200000", "2h"]
        assert stream["streamMaxLengthBytes"]["value"] == "9007199254740993"
        segment = stream["streamMaxSegmentSizeBytes"]
        assert segment == {
            "status": "unknown",
            "value": None,
            "evidence": [
                {
                    "source": source,
                    "policyName": None,
                    "value": "1048576",
                    "valueOmitted": False,
                }
                for source in ("observed_queue_argument", "queue_argument")
            ],
            "uncertainties": ["stream_creation_configuration_not_captured"],
            "declaredArgument": _stream_argument_value("queue_argument", "1048576"),
            "observedArgument": _stream_argument_value("observed_queue_argument", "1048576"),
            "argumentsConflict": False,
        }
        unbounded = rows["/ops", "unbounded"]
        assert unbounded["streamRetentionStatus"] == "missing"
        assert unbounded["streamMaxAgeMs"]["status"] == "unset"
        assert unbounded["streamMaxLengthBytes"]["status"] == "unset"
        assert unbounded["streamMaxSegmentSizeBytes"] == {
            **segment,
            "evidence": [{**item, "value": "4194304"} for item in segment["evidence"]],
            "declaredArgument": _stream_argument_value("queue_argument", "4194304"),
            "observedArgument": _stream_argument_value("observed_queue_argument", "4194304"),
        }
        opaque = rows["/ops", "opaque-retention"]
        assert opaque["streamRetentionStatus"] == "indeterminate"
        assert opaque["streamMaxAgeMs"] == {
            "status": "unknown",
            "value": None,
            "evidence": [
                {
                    "source": "queue_argument",
                    "policyName": None,
                    "value": None,
                    "valueOmitted": True,
                }
            ],
            "uncertainties": ["invalid_value"],
        }

        partial = {**query, "analysis_id": "queue-limits-definitions"}
        response = client.get(
            path,
            params={
                **partial,
                "snapshot_revision": client.get("/api/topology", params=partial).json()[
                    "snapshotRevision"
                ],
            },
        )
        assert response.status_code == 200, response.text
        definitions = {(row["vhost"], row["name"]): row for row in response.json()["items"]}
        assert definitions["/payments", "events"]["messageTtlMs"] == {
            "status": "unknown",
            "value": None,
            "evidence": [
                {
                    "source": "queue_argument",
                    "policyName": None,
                    "value": "4000",
                    "valueOmitted": False,
                }
            ],
            "uncertainties": ["policy_selection_not_captured"],
        }
        assert definitions["/ops", "events"] == quorum
        definitions_stream = definitions["/payments", "events-archive"]
        segment_without_observations = {
            **segment,
            "evidence": segment["evidence"][1:],
            "observedArgument": {
                "status": "unknown",
                "value": None,
                "evidence": [],
                "uncertainties": ["observations_not_captured"],
            },
        }
        assert {k: v for k, v in definitions_stream.items() if k != "streamInitialOffset"} == {
            **{k: v for k, v in stream.items() if k != "streamInitialOffset"},
            "streamMaxSegmentSizeBytes": segment_without_observations,
        }


def test_queue_limits_search_filters_before_paging(monkeypatch: pytest.MonkeyPatch) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    path = "/api/topology/queue-limits"
    with TestClient(app) as client:
        source = {"source": "static", "analysis_id": "queue-limits"}
        revision = client.get("/api/topology", params=source).json()["snapshotRevision"]
        search = {
            **source,
            "snapshot_revision": revision,
            "name": "EVENTS",
            "vhost": "PAY",
            "limit": 1,
        }
        first = client.get(path, params=search).json()
        assert [(row["vhost"], row["name"]) for row in first["items"]] == [("/payments", "events")]
        assert first["total"] == 2
        second = client.get(path, params={**search, "offset": 1}).json()
        assert [(row["vhost"], row["name"]) for row in second["items"]] == [
            ("/payments", "events-archive")
        ]
        assert second["total"] == 2
        assert client.get(path, params={**search, "limit": 101}).status_code == 422


_QUEUE_LIMITS = "/api/topology/queue-limits"
_STREAM_OFFSET_CAPTURE_DIR = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
_STREAM_OFFSET_KEY = "x-stream-initial-offset"
_UNSET_ARGUMENT = ("unset", None, [])
_ZERO_ARGUMENT = ("known", "0", [])
_OBSERVED_OFFSET = ("known", "42", [])


@pytest.mark.parametrize(
    ("scenario", "declared", "observed", "conflict"),
    [
        ("mismatch", _ZERO_ARGUMENT, _OBSERVED_OFFSET, True),
        ("matching-zero", _ZERO_ARGUMENT, _ZERO_ARGUMENT, False),
        (
            "large",
            ("known", "4611686018427387903", []),
            ("known", "4611686018427387903", []),
            False,
        ),
        ("null", ("unknown", None, ["captured_null"]), _OBSERVED_OFFSET, True),
        ("omitted-key", _UNSET_ARGUMENT, _UNSET_ARGUMENT, False),
        (
            "missing-declared-map",
            ("unknown", None, ["arguments_not_captured"]),
            _OBSERVED_OFFSET,
            False,
        ),
        (
            "no-observations",
            _ZERO_ARGUMENT,
            ("unknown", None, ["observations_not_captured"]),
            False,
        ),
        ("invalid-text", ("unknown", None, ["invalid_value"]), _OBSERVED_OFFSET, False),
        ("invalid-integer", ("unknown", None, ["invalid_value"]), _OBSERVED_OFFSET, True),
        ("older-broker", _ZERO_ARGUMENT, _OBSERVED_OFFSET, True),
    ],
)
def test_stream_initial_offset_uses_exact_spawned_snapshot_evidence(
    scenario: str,
    declared: tuple[str, str | None, list[str]],
    observed: tuple[str, str | None, list[str]],
    conflict: bool,
    tmp_path: Path,
) -> None:
    definitions = json.loads(
        (_STREAM_OFFSET_CAPTURE_DIR / "stream-initial-offset.definitions.json").read_bytes()
    )
    observations = json.loads(
        (_STREAM_OFFSET_CAPTURE_DIR / "stream-initial-offset.queues.json").read_bytes()
    )
    declarations = next(
        row
        for row in definitions["queues"]
        if row["name"] == "events-archive" and row["vhost"] == "/payments"
    )
    observation = next(
        row
        for row in observations
        if row["name"] == "events-archive" and row["vhost"] == "/payments"
    )
    private_value = "amqp://fixture:restricted-offset@invalid.example"
    if scenario == "older-broker":
        definitions["rabbitmq_version"] = "4.3.9"
    if scenario == "matching-zero":
        observation["arguments"][_STREAM_OFFSET_KEY] = 0
    if scenario == "large":
        declarations["arguments"][_STREAM_OFFSET_KEY] = 4611686018427387903
        observation["arguments"][_STREAM_OFFSET_KEY] = 4611686018427387903
    if scenario in {"null", "invalid-text", "invalid-integer"}:
        declarations["arguments"][_STREAM_OFFSET_KEY] = {
            "null": None,
            "invalid-text": private_value,
            "invalid-integer": 4611686018427387904,
        }[scenario]
    if scenario == "omitted-key":
        del (
            declarations["arguments"][_STREAM_OFFSET_KEY],
            observation["arguments"][_STREAM_OFFSET_KEY],
        )
    if scenario == "missing-declared-map":
        payments = next(vhost for vhost in definitions["vhosts"] if vhost["name"] == "/payments")
        payments["metadata"] = {"default_queue_type": "stream"}
        observation["arguments"].update({"x-max-age": "2h", "x-max-length-bytes": 9007199254740993})
        del declarations["arguments"]

    definitions_path = tmp_path / "definitions.json"
    observations_path = tmp_path / "queues.json"
    exchanges_path = _STREAM_OFFSET_CAPTURE_DIR / "queue-limits.exchanges.json"
    definitions_path.write_text(json.dumps(definitions))
    observations_path.write_text(json.dumps(observations))
    complete = scenario != "no-observations"
    auditor = ClusterAuditor.from_files(
        definitions_path,
        queues_path=observations_path if complete else None,
        exchanges_path=exchanges_path if complete else None,
    )
    sdk_row = next(
        row
        for row in auditor.stream_retention()
        if (row.queue.vhost, row.queue.name) == ("/payments", "events-archive")
    )
    files = {"definitions_file": (definitions_path.name, definitions_path.read_bytes())}
    if complete:
        files.update(
            {
                "queues_file": (observations_path.name, observations_path.read_bytes()),
                "exchanges_file": (exchanges_path.name, exchanges_path.read_bytes()),
            }
        )
    owner = {"X-Session-Token": str(uuid4())}
    source = {"source": "session", "analysis_id": "initial-offset"}
    with TestClient(app) as client:
        created = client.post(
            "/api/definitions/upload",
            data={"analysis_id": source["analysis_id"]},
            files=files,
            headers=owner,
        )
        assert created.status_code == 201, created.text
        page = client.get(
            _QUEUE_LIMITS,
            params={
                **source,
                "snapshot_revision": created.json()["analysis"]["snapshotRevision"],
                "name": "EVENTS-ARCHIVE",
                "vhost": "PAY",
                "limit": 1,
            },
            headers=owner,
        )
        assert page.status_code == 200, page.text
        assert private_value not in page.text and "x-stream-initial-offset" not in page.text
        (row,) = page.json()["items"]

    assert row["nodeId"] == node_wire_id(sdk_row.queue)
    assert row["streamRetentionStatus"] == sdk_row.status == "configured"
    assert row["streamMaxAgeMs"]["value"] == "7200000"
    assert row["streamMaxLengthBytes"]["value"] == "9007199254740993"
    setting = row["streamInitialOffset"]
    sdk_setting = sdk_row.stream_initial_offset
    assert setting["value"] is sdk_setting.value is None
    assert (
        setting["status"]
        == sdk_setting.status
        == ("not_applicable" if scenario == "older-broker" else "unknown")
    )
    assert setting["argumentsConflict"] is sdk_setting.arguments_conflict is conflict
    assert setting["uncertainties"] == [str(reason) for reason in sdk_setting.uncertainties]
    if scenario != "older-broker":
        assert "stream_creation_configuration_not_captured" in setting["uncertainties"]
    for side, expected in (("declaredArgument", declared), ("observedArgument", observed)):
        argument = setting[side]
        assert (argument["status"], argument["value"], argument["uncertainties"]) == expected
    assert [
        (item["source"], item["value"], item["valueOmitted"]) for item in setting["evidence"]
    ] == [
        (str(item.source), None if item.value is None else str(item.value), False)
        for item in sdk_setting.evidence
    ]
    assert setting["evidence"] == (
        setting["observedArgument"]["evidence"] + setting["declaredArgument"]["evidence"]
    )


def test_stream_creation_evidence_uses_shared_viewer_worker_and_capacity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(_STREAM_OFFSET_CAPTURE_DIR))
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("stream-offset-viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    with TestClient(app) as client:
        source = {"source": "static", "analysis_id": "stream-initial-offset"}
        graph = client.get("/api/topology", params=source).json()
        query = {
            **source,
            "snapshot_revision": graph["snapshotRevision"],
            "name": "events-archive",
            "limit": 1,
        }
        scheduler = get_job_scheduler()
        occupied = scheduler.try_acquire_immediate()
        assert occupied is not None
        try:
            busy = client.get(_QUEUE_LIMITS, params=query)
            assert busy.status_code == 503
            assert busy.headers["Retry-After"] == "1"
            assert busy.json()["error"]["code"] == "analysis_capacity_unavailable"
        finally:
            scheduler.release_immediate(occupied)

        for index, (vhost, observed) in enumerate(
            (("/ops", "4611686018427387903"), ("/payments", "42"))
        ):
            result = client.get(_QUEUE_LIMITS, params={**query, "offset": index})
            assert result.status_code == 200, result.text
            assert result.json()["total"] == 2
            (row,) = result.json()["items"]
            assert row["vhost"] == vhost
            assert row["streamInitialOffset"]["observedArgument"]["value"] == observed
            assert row["nodeId"] == next(
                node["id"]
                for node in graph["nodes"]
                if node["data"]["vhost"] == vhost and node["data"]["name"] == "events-archive"
            )
        assert scheduler.compute_slots.leased == 0
        assert scheduler.run_count() == 0
        app.dependency_overrides[get_principal] = lambda: Principal(
            "stream-offset-no-role", frozenset(), AuthMode.NONE
        )
        assert client.get(_QUEUE_LIMITS, params=query).status_code == 403


def test_owned_stream_segment_evidence_preserves_policy_inputs_and_revision_guards(
    queue_limits_capture_dir: Path,
) -> None:
    definitions = json.loads(
        (queue_limits_capture_dir / "queue-limits.definitions.json").read_text()
    )
    observations = json.loads((queue_limits_capture_dir / "queue-limits.queues.json").read_text())
    key = "stream-max-segment-size-bytes"
    opaque_hash = "synthetic-opaque-segment-hash"
    opaque_argument = "amqp://fixture:private-segment-value@fixture.invalid"
    definitions["users"] = [
        {
            "name": "captured-user",
            "password_hash": opaque_hash,
            "hashing_algorithm": "rabbit_password_hashing_sha256",
            "tags": [],
        }
    ]
    for row in (*definitions["queues"], *observations):
        if row["name"] == "unbounded":
            row["name"] = "events-archive"
    next(
        row
        for row in definitions["queues"]
        if row["name"] == "events-archive" and row["vhost"] == "/payments"
    )["arguments"]["x-stream-initial-offset"] = 0
    opaque_declaration = next(
        row for row in definitions["queues"] if row["name"] == "opaque-retention"
    )
    opaque_declaration["arguments"][f"x-{key}"] = opaque_argument
    for vhost, policy, value in (
        ("/payments", "segment-size", 9007199254740995),
        ("/ops", f"segment-{opaque_hash}", 8388608),
    ):
        definitions["policies"].append(
            {
                "name": policy,
                "vhost": vhost,
                "pattern": "^events-archive$",
                "apply-to": "streams",
                "priority": 1,
                "definition": {key: value},
            }
        )
        observed = next(
            row for row in observations if (row["vhost"], row["name"]) == (vhost, "events-archive")
        )
        observed["policy"] = policy
        observed["effective_policy_definition"] = {key: value if vhost == "/payments" else 4194304}
        if vhost == "/payments":
            observed["arguments"]["x-stream-initial-offset"] = 42
        else:
            observed["arguments"][f"x-{key}"] = 2097152

    def upload(client: TestClient) -> Response:
        return client.post(
            "/api/definitions/upload",
            data={"analysis_id": source["analysis_id"]},
            files={
                "definitions_file": ("definitions.json", json.dumps(definitions)),
                "queues_file": ("queues.json", json.dumps(observations)),
                "exchanges_file": (
                    "exchanges.json",
                    (queue_limits_capture_dir / "queue-limits.exchanges.json").read_bytes(),
                ),
            },
            headers=owner,
        )

    owner = {"X-Session-Token": str(uuid4())}
    source = {"source": "session", "analysis_id": "stream-segment-size"}
    with TestClient(app) as client:
        created = upload(client)
        assert created.status_code == 201, created.text
        query = {
            **source,
            "snapshot_revision": created.json()["analysis"]["snapshotRevision"],
            "name": "EVENTS-ARCHIVE",
            "limit": 1,
        }
        first = client.get(_QUEUE_LIMITS, params=query, headers=owner)
        second = client.get(_QUEUE_LIMITS, params={**query, "offset": 1}, headers=owner)
        assert first.status_code == second.status_code == 200
        assert first.json()["total"] == second.json()["total"] == 2
        (ops,), (payments,) = first.json()["items"], second.json()["items"]
        assert (ops["vhost"], ops["streamRetentionStatus"]) == ("/ops", "missing")
        assert (payments["vhost"], payments["streamRetentionStatus"]) == ("/payments", "configured")
        assert ops["nodeId"] != payments["nodeId"]
        assert payments["streamInitialOffset"]["argumentsConflict"] is True
        assert ops["streamInitialOffset"]["declaredArgument"]["status"] == "unset"
        assert ops["streamInitialOffset"]["argumentsConflict"] is False
        for row, expected in (
            (
                ops,
                [
                    ("effective_policy", None, "4194304"),
                    ("observed_queue_argument", None, "2097152"),
                    ("queue_argument", None, "4194304"),
                    ("regular_policy", None, "8388608"),
                ],
            ),
            (
                payments,
                [
                    ("effective_policy", None, "9007199254740995"),
                    ("observed_queue_argument", None, "1048576"),
                    ("queue_argument", None, "1048576"),
                    ("regular_policy", "segment-size", "9007199254740995"),
                ],
            ),
        ):
            setting = row["streamMaxSegmentSizeBytes"]
            observed_value, declared_value = expected[1][2], expected[2][2]
            conflict = row["vhost"] == "/ops"
            assert setting == {
                "status": "unknown",
                "value": None,
                "evidence": [
                    {"source": origin, "policyName": name, "value": value, "valueOmitted": False}
                    for origin, name, value in expected
                ],
                "uncertainties": [
                    *(["conflicting_evidence"] if conflict else []),
                    "stream_creation_configuration_not_captured",
                ],
                "declaredArgument": _stream_argument_value("queue_argument", declared_value),
                "observedArgument": _stream_argument_value(
                    "observed_queue_argument", observed_value
                ),
                "argumentsConflict": conflict,
            }
        opaque = client.get(_QUEUE_LIMITS, params={**query, "name": "opaque"}, headers=owner)
        assert opaque.status_code == 200, opaque.text
        (row,) = opaque.json()["items"]
        assert row["streamRetentionStatus"] == "indeterminate"
        assert row["streamMaxSegmentSizeBytes"] == {
            "status": "unknown",
            "value": None,
            "evidence": [],
            "uncertainties": ["invalid_value", "stream_creation_configuration_not_captured"],
            "declaredArgument": {
                "status": "unknown",
                "value": None,
                "evidence": [],
                "uncertainties": ["invalid_value"],
            },
            "observedArgument": {
                "status": "unset",
                "value": None,
                "evidence": [],
                "uncertainties": [],
            },
            "argumentsConflict": False,
        }
        assert opaque_hash not in first.text and opaque_argument not in opaque.text
        foreign = client.get(_QUEUE_LIMITS, params=query, headers={"X-Session-Token": str(uuid4())})
        assert foreign.status_code == 404

        observed = next(
            row
            for row in observations
            if row["name"] == "events-archive" and row["vhost"] == "/payments"
        )
        del observed["policy"], observed["effective_policy_definition"]
        observed["arguments"]["x-stream-initial-offset"] = 0
        replaced = upload(client)
        assert replaced.status_code == 200, replaced.text
        stale = client.get(_QUEUE_LIMITS, params=query, headers=owner)
        assert stale.status_code == 409
        assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
        partial = client.get(
            _QUEUE_LIMITS,
            params={
                **query,
                "vhost": "PAY",
                "snapshot_revision": replaced.json()["analysis"]["snapshotRevision"],
            },
            headers=owner,
        )
        assert partial.status_code == 200, partial.text
        (row,) = partial.json()["items"]
        assert row["streamRetentionStatus"] == "configured"
        assert row["streamInitialOffset"]["argumentsConflict"] is False
        assert row["streamInitialOffset"]["observedArgument"]["value"] == "0"
        assert row["streamMaxSegmentSizeBytes"] == {
            **payments["streamMaxSegmentSizeBytes"],
            "evidence": payments["streamMaxSegmentSizeBytes"]["evidence"][1:3],
            "uncertainties": [
                "policy_selection_not_captured",
                "stream_creation_configuration_not_captured",
            ],
        }


_QUORUM_CAPTURE = (
    Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static/quorum-resilience"
)


@pytest.fixture
def quorum_delivery_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Path]:
    files = {role: tmp_path / f"{role}.json" for role in ("definitions", "queues", "exchanges")}
    for role, destination in files.items():
        destination.write_bytes(_QUORUM_CAPTURE.with_suffix(f".{role}.json").read_bytes())
    manifest = {
        "schemaVersion": 1,
        "analyses": [
            {
                "analysisId": "quorum-delivery",
                "label": "Quorum delivery",
                "clusters": [{f"{role}Path": path.name for role, path in files.items()}],
            }
        ],
    }
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(tmp_path))
    return files


def _static_quorum_delivery(client: TestClient) -> dict[str, dict[str, object]]:
    source = {"source": "static", "analysis_id": "quorum-delivery"}
    graph = client.get("/api/topology", params=source).json()
    response = client.get(
        _QUEUE_LIMITS, params={**source, "snapshot_revision": graph["snapshotRevision"]}
    )
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    rows = response.json()["items"]
    assert [(row["vhost"], row["name"]) for row in rows] == [
        ("/ops", "classic-orders"),
        ("/ops", "orders"),
        ("/payments", "orders"),
    ]
    assert rows[0]["quorumDelivery"] is None
    assert rows[1]["nodeId"] != rows[2]["nodeId"]
    return {row["vhost"]: row["quorumDelivery"] for row in rows[1:]}


def test_queue_limits_calls_quorum_delivery_once_on_the_full_topology() -> None:
    auditor = ClusterAuditor.from_files(
        _QUORUM_CAPTURE.with_suffix(".definitions.json"),
        queues_path=_QUORUM_CAPTURE.with_suffix(".queues.json"),
        exchanges_path=_QUORUM_CAPTURE.with_suffix(".exchanges.json"),
    )
    topology = auditor.topology
    quorum_ids = [
        node_wire_id(row.queue) for row in auditor.queue_limits() if row.queue_type == "quorum"
    ]
    query = QueueLimitsQuery(
        source=AnalysisSource.STATIC,
        analysis_id="quorum-resilience",
        snapshot_revision=f"sha256:{'a' * 64}",
        name="ORDERS",
        limit=1,
    )

    with patch.object(
        ClusterAuditor,
        "quorum_delivery_configuration",
        autospec=True,
        side_effect=ClusterAuditor.quorum_delivery_configuration,
    ) as delivery:
        classic_page = serialize_queue_limits(topology, query, frozenset())
        delivery.assert_not_called()
        assert classic_page.total == 3
        assert len(classic_page.items) == 1 and classic_page.items[0].quorum_delivery is None

        quorum_page = serialize_queue_limits(
            topology, query.model_copy(update={"offset": 1, "limit": 2}), frozenset()
        )
        delivery.assert_called_once()
        assert delivery.call_args.args[0].topology is topology
        assert quorum_page.total == 3
        assert [row.node_id for row in quorum_page.items] == quorum_ids
        assert all(row.quorum_delivery is not None for row in quorum_page.items)


@pytest.mark.parametrize("version", ["4.4.2", "4.2.9"])
@pytest.mark.parametrize("source", ["queue_argument", "observed_queue_argument"])
def test_quorum_timeouts_follow_captured_broker_version_after_worker_transfer(
    quorum_delivery_files: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
    version: str,
    source: str,
) -> None:
    path = quorum_delivery_files["definitions"]
    definitions = json.loads(path.read_text())
    definitions["rabbitmq_version"] = version
    if source == "observed_queue_argument":
        definitions["vhosts"][0]["metadata"] = {"default_queue_type": "quorum"}
        del definitions["queues"][0]["arguments"]
    path.write_text(json.dumps(definitions))
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("delivery-viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )

    with TestClient(app) as client:
        rows = _static_quorum_delivery(client)

    applicable = version == "4.4.2"
    for field, value in (("consumerTimeout", "120000"), ("consumerDisconnectedTimeout", "60000")):
        assert rows["/payments"][field] == {
            "status": "known" if applicable else "not_applicable",
            "value": value if applicable else None,
            "evidence": [
                {
                    "source": source,
                    "policyName": None,
                    "value": value,
                    "valueOmitted": False,
                }
            ],
            "uncertainties": [],
        }
        assert rows["/ops"][field] == {
            "status": "unknown" if applicable else "not_applicable",
            "value": None,
            "evidence": [],
            "uncertainties": ["broker_default_not_captured"] if applicable else [],
        }


def test_quorum_timeouts_distinguish_zero_and_captured_null(
    quorum_delivery_files: dict[str, Path],
) -> None:
    for role in ("definitions", "queues"):
        path = quorum_delivery_files[role]
        capture = json.loads(path.read_text())
        queues = capture["queues"] if role == "definitions" else capture
        queues[0]["arguments"].update(
            {
                "x-consumer-timeout": 0,
                "x-consumer-disconnected-timeout": None,
            }
        )
        path.write_text(json.dumps(capture))

    with TestClient(app) as client:
        delivery = _static_quorum_delivery(client)["/payments"]

    assert delivery["consumerTimeout"] == {
        "status": "known",
        "value": "0",
        "evidence": [
            {"source": "queue_argument", "policyName": None, "value": "0", "valueOmitted": False}
        ],
        "uncertainties": [],
    }
    assert delivery["consumerDisconnectedTimeout"] == {
        "status": "unknown",
        "value": None,
        "evidence": [
            {"source": "queue_argument", "policyName": None, "value": None, "valueOmitted": False}
        ],
        "uncertainties": ["captured_null"],
    }


@pytest.mark.parametrize(
    ("version", "basis", "retry_status"),
    [
        ("4.2.9", "acquired", "not_applicable"),
        ("4.3.9", "failed", "known"),
        ("4.4.2", "failed", "known"),
        (None, None, "unknown"),
    ],
)
def test_quorum_delivery_defaults_follow_captured_broker_version(
    quorum_delivery_files: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
    version: str | None,
    basis: str | None,
    retry_status: str,
) -> None:
    path = quorum_delivery_files["definitions"]
    definitions = json.loads(path.read_text())
    if version is None:
        del definitions["rabbitmq_version"]
    else:
        definitions["rabbitmq_version"] = version
    path.write_text(json.dumps(definitions))
    monkeypatch.setitem(
        app.dependency_overrides,
        get_principal,
        lambda: Principal("delivery-viewer", frozenset({AppRole.VIEWER}), AuthMode.NONE),
    )
    with TestClient(app) as client:
        rows = _static_quorum_delivery(client)
    for row in rows.values():
        assert row["brokerVersion"] == version
        assert row["deliveryLimit"]["value"] == ("20" if version else None)
        assert row["deliveryCountBasis"]["value"] == basis
        assert row["configuredRetryType"]["status"] == retry_status
        assert row["delayedRetryType"]["value"] == ("disabled" if retry_status == "known" else None)
        assert row["delayedRetryMin"]["status"] == (
            "unknown" if version is None else "not_applicable"
        )
        if version:
            assert row["deliveryLimit"]["evidence"][0]["source"] == "broker_default"
            assert row["deliveryCountBasis"]["evidence"][0]["value"] == basis
            assert row["issues"] == ["finite_delivery_limit_without_dlx"]
        else:
            assert row["deliveryLimit"]["uncertainties"] == ["broker_version_not_captured"]
            assert row["delayedRetryType"]["uncertainties"] == ["broker_version_not_captured"]


@pytest.mark.parametrize(
    ("captured_version", "display_version"),
    [("amqp:opaque", None), ("4.5.0-rc.1+build", "4.5.0-rc.1+build")],
)
def test_quorum_delivery_displays_only_release_shaped_broker_versions(
    quorum_delivery_files: dict[str, Path], captured_version: str, display_version: str | None
) -> None:
    path = quorum_delivery_files["definitions"]
    definitions = json.loads(path.read_text())
    definitions["rabbitmq_version"] = captured_version
    path.write_text(json.dumps(definitions))

    with TestClient(app) as client:
        rows = _static_quorum_delivery(client)

    for row in rows.values():
        assert row["brokerVersion"] == display_version
        assert row["deliveryLimit"]["uncertainties"] == ["unsupported_broker_version"]


@pytest.mark.parametrize("policy_name_kind", ["displayable", "captured_hash", "uri"])
def test_quorum_delivery_preserves_policy_selection_gaps_and_safe_evidence(
    quorum_delivery_files: dict[str, Path], policy_name_kind: str, caplog: pytest.LogCaptureFixture
) -> None:
    opaque_hash = "synthetic-opaque-delivery-hash"
    name = {
        "displayable": "delivery-policy",
        "captured_hash": f"delivery-{opaque_hash}",
        "uri": "amqp://fixture:private@invalid.example",
    }[policy_name_kind]
    display_name = name if policy_name_kind == "displayable" else None
    definitions = json.loads(quorum_delivery_files["definitions"].read_text())
    observations = json.loads(quorum_delivery_files["queues"].read_text())
    definitions["users"] = [
        {
            "name": "captured-user",
            "password_hash": opaque_hash,
            "hashing_algorithm": "rabbit_password_hashing_sha256",
            "tags": [],
        }
    ]
    definitions["policies"] = [
        {
            "vhost": vhost,
            "name": name,
            "pattern": "^orders$",
            "apply-to": "quorum_queues",
            "priority": 1,
            "definition": {
                "delivery-limit": 7,
                "consumer-timeout": 9007199254740993,
                "consumer-disconnected-timeout": 90000,
            },
        }
        for vhost in ("/payments", "/ops")
    ]
    observations[0]["policy"] = name
    del observations[1]["policy"]
    quorum_delivery_files["definitions"].write_text(json.dumps(definitions))
    quorum_delivery_files["queues"].write_text(json.dumps(observations))
    with caplog.at_level("INFO"), TestClient(app) as client:
        rows = _static_quorum_delivery(client)
    if display_name is None:
        assert name not in json.dumps(rows)
        assert name not in caplog.text
    assert opaque_hash not in json.dumps(rows) + caplog.text
    assert rows["/payments"]["deliveryLimit"]["value"] == "7"
    assert rows["/payments"]["deliveryLimit"]["evidence"] == [
        {
            "source": "regular_policy",
            "policyName": display_name,
            "value": "7",
            "valueOmitted": False,
        }
    ]
    for field, argument, policy in (
        ("consumerTimeout", "120000", "9007199254740993"),
        ("consumerDisconnectedTimeout", "60000", "90000"),
    ):
        setting = rows["/payments"][field]
        assert setting["status"] == "known"
        assert setting["value"] == argument
        assert setting["evidence"] == [
            {
                "source": "queue_argument",
                "policyName": None,
                "value": argument,
                "valueOmitted": False,
            },
            {
                "source": "regular_policy",
                "policyName": display_name,
                "value": policy,
                "valueOmitted": False,
            },
        ]
    assert rows["/ops"]["deliveryLimit"]["status"] == "unknown"
    assert rows["/ops"]["deliveryLimit"]["uncertainties"] == ["policy_selection_not_captured"]
    assert rows["/ops"]["deliveryCountBasis"]["value"] == "failed"


def test_owned_quorum_delivery_pages_distinguish_configured_retry_and_fallback(
    quorum_delivery_files: dict[str, Path],
) -> None:
    definitions = json.loads(quorum_delivery_files["definitions"].read_text())
    observations = json.loads(quorum_delivery_files["queues"].read_text())
    payments = {
        "x-delayed-retry-type": "all",
        "x-delivery-limit": -1,
        "x-dead-letter-strategy": "at-least-once",
        "x-dead-letter-exchange": "unrouted-dlx",
        "x-overflow": "reject-publish-dlx",
    }
    ops = {
        "x-delayed-retry-type": "returned",
        "x-delayed-retry-min": 25,
        "x-delayed-retry-max": 9007199254740993,
    }
    for index, arguments in enumerate((payments, ops)):
        definitions["queues"][index]["arguments"].update(arguments)
        observations[index]["arguments"].update(arguments)
    quorum_delivery_files["definitions"].write_text(json.dumps(definitions))
    quorum_delivery_files["queues"].write_text(json.dumps(observations))
    files = {
        f"{role}_file": (path.name, path.read_bytes(), "application/json")
        for role, path in quorum_delivery_files.items()
    }
    owner = {"X-Session-Token": str(uuid4())}
    source = {"source": "session", "analysis_id": "owned-delivery"}
    with TestClient(app) as client:
        upload = client.post(
            "/api/definitions/upload",
            data={"analysis_id": source["analysis_id"]},
            files=files,
            headers=owner,
        )
        assert upload.status_code == 201, upload.text
        revision = upload.json()["analysis"]["snapshotRevision"]
        query = {**source, "snapshot_revision": revision, "name": "ORDERS", "limit": 1}
        response = client.get(_QUEUE_LIMITS, params={**query, "vhost": "PAY"}, headers=owner)
        assert response.status_code == 200, response.text
        assert response.json()["total"] == 1
        payment_row = response.json()["items"][0]
        assert payment_row["vhost"] == "/payments"
        delivery = payment_row["quorumDelivery"]
        assert delivery["deliveryLimit"]["value"] == "-1"
        assert delivery["configuredRetryType"]["value"] == "all"
        assert delivery["delayedRetryType"]["value"] == "disabled"
        assert delivery["delayedRetryMin"]["status"] == "not_applicable"
        assert delivery["deadLetterStrategy"]["value"] == "at-least-once"
        assert delivery["effectiveDeadLetterStrategy"]["value"] == "at-most-once"
        assert delivery["overflow"]["value"] == "drop-head"
        assert [e["value"] for e in delivery["effectiveDeadLetterStrategy"]["evidence"]] == [
            "at-most-once",
            "drop-head",
            "at-least-once",
            "reject-publish-dlx",
        ]
        assert delivery["issues"] == ["at_least_once_fallback", "retry_disabled_without_minimum"]
        assert all(text not in response.text for text in ("unrouted-dlx", "fixture-private"))
        row = client.get(
            _QUEUE_LIMITS, params={**query, "vhost": "OPS", "offset": 1}, headers=owner
        )
        assert row.status_code == 200 and row.json()["total"] == 2
        ops_delivery = row.json()["items"][0]["quorumDelivery"]
        assert ops_delivery["delayedRetryType"]["value"] == "returned"
        assert ops_delivery["delayedRetryMin"]["value"] == "25"
        assert ops_delivery["delayedRetryMax"]["value"] == "9007199254740993"

        assert (
            client.get(
                _QUEUE_LIMITS, params=query, headers={"X-Session-Token": str(uuid4())}
            ).status_code
            == 404
        )
        replacement = client.post(
            "/api/definitions/upload",
            data={"analysis_id": source["analysis_id"], "upload_intent": "replace"},
            files={
                f"{role}_file": (
                    f"{role}.json",
                    _QUORUM_CAPTURE.with_suffix(f".{role}.json").read_bytes(),
                    "application/json",
                )
                for role in quorum_delivery_files
            },
            headers=owner,
        )
        assert replacement.status_code == 200, replacement.text
        replacement_revision = replacement.json()["analysis"]["snapshotRevision"]
        assert replacement_revision != revision
        stale = client.get(_QUEUE_LIMITS, params=query, headers=owner)
        assert stale.status_code == 409
        assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
        assert "quorumDelivery" not in stale.text
        updated = client.get(
            _QUEUE_LIMITS,
            params={**query, "snapshot_revision": replacement_revision, "vhost": "PAY"},
            headers=owner,
        )
        assert updated.status_code == 200
        assert updated.json()["items"][0]["quorumDelivery"]["deliveryLimit"]["value"] == "20"


def test_dead_letter_strategy_evidence_withholds_exchange_names_matching_setting_tokens(
    quorum_delivery_files: dict[str, Path],
) -> None:
    definitions = json.loads(quorum_delivery_files["definitions"].read_text())
    observations = json.loads(quorum_delivery_files["queues"].read_text())
    definitions["policies"] = [
        {
            "vhost": "/payments",
            "name": "delivery-policy",
            "pattern": "^orders$",
            "apply-to": "quorum_queues",
            "priority": 1,
            "definition": {"dead-letter-exchange": "at-least-once"},
        }
    ]
    observations[0]["policy"] = "delivery-policy"
    observations[0]["effective_policy_definition"] = {"dead-letter-exchange": "at-most-once"}
    quorum_delivery_files["definitions"].write_text(json.dumps(definitions))
    quorum_delivery_files["queues"].write_text(json.dumps(observations))
    with TestClient(app) as client:
        rows = _static_quorum_delivery(client)
    strategy = rows["/payments"]["effectiveDeadLetterStrategy"]
    assert strategy["status"] == "unknown"
    assert strategy["uncertainties"] == ["conflicting_evidence"]
    assert strategy["evidence"] == [
        {
            "source": "broker_default",
            "policyName": None,
            "value": "at-most-once",
            "valueOmitted": False,
        },
        {"source": "effective_policy", "policyName": None, "value": None, "valueOmitted": True},
        {
            "source": "regular_policy",
            "policyName": "delivery-policy",
            "value": None,
            "valueOmitted": True,
        },
    ]


def test_policy_inventory_preserves_sdk_identity_and_confirmed_resources(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    policies = "/api/topology/policies"
    selections = "/api/topology/policy-selections"
    with TestClient(app) as client:
        source = {"source": "static", "analysis_id": "policy-inventory"}
        graph = client.get("/api/topology", params=source).json()
        query = {**source, "snapshot_revision": graph["snapshotRevision"]}
        nodes = {
            (node["data"]["vhost"], node["type"], node["data"]["name"]): node["id"]
            for node in graph["nodes"]
        }

        response = client.get(policies, params=query)
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-store"
        assert "opaque-policy-value" not in response.text
        page = response.json()
        assert page["snapshotRevision"] == graph["snapshotRevision"]
        assert page["total"] == 4
        rows = page["items"]
        assert [(row["vhost"], row["kind"], row["name"]) for row in rows] == [
            ("/east", "operator", "shared"),
            ("/east", "regular", "shared"),
            ("/east", "regular", "unused"),
            ("/west", "regular", "shared"),
        ]
        assert rows[0] == {
            "clusterId": "policy-inventory-fixture",
            "vhost": "/east",
            "kind": "operator",
            "name": "shared",
            "pattern": "^events$",
            "applyTo": "queues",
            "priority": "20",
            "hasUniqueDeclaration": True,
        }
        next_page = client.get(policies, params={**query, "limit": 2, "offset": 2}).json()
        assert next_page["total"] == 4
        assert next_page["items"] == rows[2:]

        for vhost, kind, name, expected in [
            ("/east", "operator", "shared", [nodes["/east", "queue", "events"]]),
            (
                "/east",
                "regular",
                "shared",
                [
                    nodes["/east", "exchange", "events"],
                    nodes["/east", "queue", "events"],
                    node_wire_id(
                        NodeId(
                            "/east",
                            "observation-only",
                            NodeKind.EXCHANGE,
                            "policy-inventory-fixture",
                        ),
                        is_missing=True,
                    ),
                ],
            ),
            ("/west", "regular", "shared", [nodes["/west", "queue", "events"]]),
            ("/east", "regular", "unused", []),
        ]:
            scoped = {"policy_vhost": vhost, "policy_kind": kind, "policy_name": name}
            result = client.get(selections, params={**query, **scoped})
            assert result.status_code == 200, result.text
            assert result.headers["Cache-Control"] == "no-store"
            assert result.json()["total"] == len(expected)
            assert [item["nodeId"] for item in result.json()["items"]] == expected
            assert all(
                item["status"] == "selected" and item["policyName"] == name
                for item in result.json()["items"]
            )

        unknown = client.get(
            selections,
            params={
                **query,
                "policy_vhost": "/west",
                "policy_kind": "operator",
                "policy_name": "shared",
            },
        )
        assert unknown.status_code == 404
        assert unknown.json()["error"]["code"] == "policy_declaration_not_found"
        assert client.get(selections, params={**query, "policy_name": "shared"}).status_code == 422
        assert client.get(policies, params={**query, "limit": 101}).status_code == 422


def test_policy_inventory_distinguishes_absent_and_unavailable_observations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    policies = "/api/topology/policies"
    selections = "/api/topology/policy-selections"
    with TestClient(app) as client:
        source = {"source": "static", "analysis_id": "policy-inventory"}
        graph = client.get("/api/topology", params=source).json()
        query = {**source, "snapshot_revision": graph["snapshotRevision"]}
        absent_queue = next(
            node for node in graph["nodes"] if node["data"]["name"] == "events-null"
        )
        response = client.get(selections, params=query)
        assert response.status_code == 200, response.text
        evidence = response.json()
        assert evidence["total"] == 14
        by_resource_kind = {
            (row["vhost"], row["resourceKind"], row["name"], row["policyKind"]): row
            for row in evidence["items"]
        }
        assert by_resource_kind["/east", "queue", "events-null", "regular"] == {
            "nodeId": absent_queue["id"],
            "name": "events-null",
            "vhost": "/east",
            "resourceKind": "queue",
            "policyKind": "regular",
            "status": "no_selection",
            "policyName": None,
        }
        unavailable = by_resource_kind["/east", "queue", "events-null", "operator"]
        assert (unavailable["status"], unavailable["policyName"]) == ("not_captured", None)
        assert by_resource_kind["/east", "exchange", "events-omitted", "regular"]["status"] == (
            "not_captured"
        )
        observed_page = client.get(selections, params={**query, "limit": 2, "offset": 4}).json()
        assert observed_page["items"] == evidence["items"][4:6]
        definitions = {**source, "analysis_id": "policy-inventory-definitions"}
        revision = client.get("/api/topology", params=definitions).json()["snapshotRevision"]
        partial = {**definitions, "snapshot_revision": revision}
        declared = client.get(policies, params=partial).json()["items"]
        assert len(declared) == 4
        assert declared == client.get(policies, params=query).json()["items"]
        result = client.get(selections, params=partial).json()
        assert result["total"] == 12
        assert {(row["status"], row["policyName"]) for row in result["items"]} == {
            ("not_captured", None)
        }
        scoped = {"policy_vhost": "/east", "policy_kind": "regular", "policy_name": "shared"}
        assert client.get(selections, params={**partial, **scoped}).json()["items"] == []


def test_policy_exchange_findings_preserve_status_without_broker_selections(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    path = "/api/topology/policy-findings"
    with TestClient(app) as client:
        source = {"source": "static", "analysis_id": "policy-findings"}
        graph = client.get("/api/topology", params=source).json()
        query = {**source, "snapshot_revision": graph["snapshotRevision"]}
        response = client.get(path, params=query)
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-store"
        assert "fixture-secret" not in response.text and "invalid.example" not in response.text
        page = response.json()
        assert page["kind"] == "exchange_reference"
        assert page["total"] == 4
        assert page["snapshotRevision"] == graph["snapshotRevision"]
        rows = {row["policy"]["name"]: row for row in page["items"]}
        assert list(rows) == ["orders-a", "orders-b", "unsafe-alternate", "unused-alternate"]
        present = rows["orders-a"]
        assert present["status"] == "present" and present["setting"] == "dead-letter-exchange"
        assert present["targetName"] == "errors-a"
        assert present["targetNodeId"] == next(
            node["id"] for node in graph["nodes"] if node["data"]["name"] == "errors-a"
        )
        assert rows["unsafe-alternate"]["targetName"] is None
        assert rows["unsafe-alternate"]["targetNodeId"] is None
        missing = rows["unused-alternate"]
        assert missing == {
            "kind": "exchange_reference",
            "policy": {
                "clusterId": "policy-findings-fixture",
                "vhost": "/audit",
                "kind": "regular",
                "name": "unused-alternate",
            },
            "setting": "alternate-exchange",
            "status": "missing",
            "targetName": "absent-alternate",
            "targetNodeId": None,
        }
        scoped = {
            "policy_vhost": "/audit",
            "policy_kind": "regular",
            "policy_name": "unused-alternate",
        }
        selections = client.get("/api/topology/policy-selections", params={**query, **scoped})
        assert selections.status_code == 200 and selections.json()["total"] == 0
        second = client.get(path, params={**query, "limit": 2, "offset": 2}).json()
        assert second["items"] == page["items"][2:] and second["total"] == 4
        assert client.get(path, params={**query, "kind": "unknown"}).status_code == 422
        assert client.get(path, params={**query, "limit": 101}).status_code == 422

        partial = {**source, "analysis_id": "policy-findings-definitions"}
        revision = client.get("/api/topology", params=partial).json()["snapshotRevision"]
        incomplete = client.get(path, params={**partial, "snapshot_revision": revision})
        assert incomplete.status_code == 200, incomplete.text
        assert incomplete.json()["items"] == [{**missing, "status": "undetermined"}]


def test_policy_priority_tie_exposes_supported_differences_and_observed_selections(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    source = {"source": "static", "analysis_id": "policy-findings"}
    with TestClient(app) as client:
        graph = client.get("/api/topology", params=source).json()
        query = {**source, "snapshot_revision": graph["snapshotRevision"]}
        result = client.get(
            "/api/topology/policy-findings", params={**query, "kind": "priority_tie"}
        )
        assert result.status_code == 200, result.text
        assert "fixture-private" not in result.text and "opaque-policy-value" not in result.text
        page = result.json()
        assert page["kind"] == "priority_tie" and page["total"] == 1
        (tie,) = page["items"]
        assert tie["kind"] == "priority_tie"
        declarations = {
            row["name"]: row
            for row in client.get("/api/topology/policies", params=query).json()["items"]
        }
        assert (tie["first"], tie["second"]) == (declarations["orders-a"], declarations["orders-b"])
        assert tie["first"]["priority"] == tie["second"]["priority"] == "10"
        ids = {node["data"]["name"]: node["id"] for node in graph["nodes"]}
        assert tie["differences"] == [
            {
                "setting": "dead-letter-exchange",
                "first": {
                    "value": "errors-a",
                    "valueOmitted": False,
                    "targetNodeId": ids["errors-a"],
                },
                "second": {
                    "value": "errors-b",
                    "valueOmitted": False,
                    "targetNodeId": ids["errors-b"],
                },
                "resourceTypes": ["classic", "quorum"],
            }
        ]
        assert tie["unavailableKeys"] == []
        for side, name, policy in (
            ("first", "orders-primary", "orders-a"),
            ("second", "orders-secondary", "orders-b"),
        ):
            assert tie[f"{side}SelectedResources"] == [
                {
                    "nodeId": ids[name],
                    "vhost": "/audit",
                    "name": name,
                    "resourceKind": "queue",
                    "policyKind": "regular",
                    "status": "selected",
                    "policyName": policy,
                }
            ]


@pytest.mark.parametrize("analysis_id", ["policy-findings", "policy-findings-definitions"])
def test_policy_shadowing_pages_full_and_partial_declaration_evidence(
    monkeypatch: pytest.MonkeyPatch, analysis_id: str
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    source = {"source": "static", "analysis_id": analysis_id}
    path = "/api/topology/policy-findings"
    with TestClient(app) as client:
        revision = client.get("/api/topology", params=source).json()["snapshotRevision"]
        query = {**source, "snapshot_revision": revision, "kind": "shadowing"}
        for offset, (name, higher, remaining) in enumerate(
            [
                ("queue-baseline", ["quorum-first"], ["classic", "stream"]),
                ("quorum-legacy", ["queue-baseline", "quorum-first"], []),
            ]
        ):
            response = client.get(path, params={**query, "limit": 1, "offset": offset})
            assert response.status_code == 200, response.text
            assert response.headers["Cache-Control"] == "no-store"
            page = response.json()
            assert page["snapshotRevision"] == revision
            assert (page["kind"], page["offset"], page["limit"], page["total"]) == (
                "shadowing",
                offset,
                1,
                2,
            )
            (row,) = page["items"]
            assert set(row) == {
                "kind",
                "declaration",
                "higherPriorityPolicies",
                "coveredResourceTypes",
                "remainingResourceTypes",
                "fullyShadowed",
            }
            assert row["kind"] == "shadowing"
            assert row["declaration"]["name"] == name
            assert row["declaration"]["pattern"] == "^review-"
            assert [policy["name"] for policy in row["higherPriorityPolicies"]] == higher
            assert row["coveredResourceTypes"] == ["quorum"]
            assert row["remainingResourceTypes"] == remaining
            assert row["fullyShadowed"] == (not remaining)


def test_policy_catch_all_reports_named_selections_and_evidence_gaps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    source = {"source": "static", "analysis_id": "policy-findings"}
    path = "/api/topology/policy-findings"
    with TestClient(app) as client:
        graph = client.get("/api/topology", params=source).json()
        query = {**source, "snapshot_revision": graph["snapshotRevision"], "kind": "catch_all"}
        response = client.get(path, params=query)
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-store"
        page = response.json()
        assert page["kind"] == "catch_all"
        assert page["snapshotRevision"] == graph["snapshotRevision"]
        assert page["total"] == 2
        operator, regular = page["items"]
        ids = {node["data"]["name"]: node["id"] for node in graph["nodes"]}
        for row, kind, policy in (
            (operator, "operator", "queue-cap"),
            (regular, "regular", "all-resources"),
        ):
            assert set(row) == {"kind", "declaration", "selectedResources", "missingSelections"}
            assert row["kind"] == "catch_all"
            assert row["declaration"]["kind"] == kind
            assert row["declaration"]["name"] == policy
            assert row["declaration"]["pattern"] == ".*"
            assert row["missingSelections"] == [
                {
                    "nodeId": ids["coverage-unavailable"],
                    "name": "coverage-unavailable",
                    "vhost": "/audit",
                    "resourceKind": "queue",
                    "policyKind": kind,
                    "policyName": None,
                    "status": "not_captured",
                }
            ]
        assert operator["selectedResources"] == []
        assert regular["selectedResources"] == [
            {
                "nodeId": ids[name],
                "name": name,
                "vhost": "/audit",
                "resourceKind": kind,
                "policyKind": "regular",
                "policyName": "all-resources",
                "status": "selected",
            }
            for name, kind in [("coverage-queue", "queue"), ("errors-b", "exchange")]
        ]
        second = client.get(path, params={**query, "offset": 1, "limit": 1}).json()
        assert second["items"] == [regular] and second["total"] == 2

        partial = {**source, "analysis_id": "policy-findings-definitions"}
        partial_graph = client.get("/api/topology", params=partial).json()
        result = client.get(
            path,
            params={
                **partial,
                "snapshot_revision": partial_graph["snapshotRevision"],
                "kind": "catch_all",
            },
        )
        assert result.status_code == 200, result.text
        (row,) = result.json()["items"]
        assert row["declaration"] == regular["declaration"]
        assert row["selectedResources"] == []
        assert [item["name"] for item in row["missingSelections"]] == ["orders-primary"]


def test_declaration_compatibility_preserves_sdk_evidence_and_exact_wire_ids(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(captures))
    path = "/api/topology/declaration-compatibility"
    with TestClient(app) as client:
        source = {"source": "static", "analysis_id": "rabbitmq-43-compatibility"}
        graph = client.get("/api/topology", params=source).json()
        query = {**source, "snapshot_revision": graph["snapshotRevision"]}
        queues = client.get(path, params=query)
        bindings_query = {**query, "rule": "binding_durability"}
        bindings = client.get(path, params=bindings_query)
        next_page = client.get(path, params={**bindings_query, "offset": 2, "limit": 2})
        assert client.get(path, params={**query, "rule": "other"}).status_code == 422
        assert client.get(path, params={**query, "limit": 101}).status_code == 422
        assert get_job_scheduler().compute_slots.leased == get_job_scheduler().run_count() == 0

    for response in (queues, bindings, next_page):
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-store"
        assert response.json()["snapshotRevision"] == graph["snapshotRevision"]
        assert set(response.json()) == {
            "snapshotRevision",
            "rule",
            "offset",
            "limit",
            "total",
            "items",
        }

    node_ids = {node["data"]["name"]: node["id"] for node in graph["nodes"]}
    queue_page = queues.json()
    assert queue_page["rule"] == "rabbitmq_4_3_queue_declaration"
    assert queue_page["total"] == 3
    assert queue_page["items"] == [
        {"nodeId": node_ids["exclusive"], "exclusive": True, "status": "not_affected"},
        {"nodeId": node_ids["shared"], "exclusive": False, "status": "rejected_by_default"},
        {"nodeId": node_ids["unknown"], "exclusive": None, "status": "indeterminate"},
    ]

    expected_evidence = {
        (node_ids["durable-entry"], node_ids["durable"]): (True, True, "fully_durable"),
        (node_ids["durable-entry"], node_ids["shared"]): (True, False, "semi_durable"),
        (node_ids["transient-entry"], node_ids["exclusive"]): (False, False, "fully_transient"),
        (node_ids["transient-entry"], node_ids["durable"]): (False, True, "unclassified"),
        (node_ids["durable-entry"], node_ids["missing"]): (True, None, "unknown"),
    }
    expected_bindings = []
    for edge in graph["edges"]:
        if edge["type"] == "binding":
            source_durable, target_durable, classification = expected_evidence[
                edge["source"], edge["target"]
            ]
            expected_bindings.append(
                {
                    "edgeId": edge["id"],
                    "sourceDurable": source_durable,
                    "targetDurable": target_durable,
                    "classification": classification,
                }
            )

    assert node_ids["missing"].startswith("m1.")
    binding_page = bindings.json()
    assert binding_page["rule"] == "binding_durability"
    assert binding_page["items"] == expected_bindings
    assert binding_page["total"] == next_page.json()["total"] == 6
    assert next_page.json()["items"] == expected_bindings[2:4]
    assert (
        len({row["edgeId"] for row in binding_page["items"] if row["classification"] == "unknown"})
        == 2
    )
    assert "private-binding" not in bindings.text


_TOPIC_BINDING_PATH = "/api/topology/declaration-compatibility"
_TOPIC_BINDING_RULE = "topic_binding_wildcard_limit"
_TOPIC_BINDING_FIXTURE = "topic-binding-compatibility"


@pytest.fixture
def topic_binding_capture_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    fixture = Path(__file__).resolve().parents[2] / "frontend/e2e/fixtures/static"
    definitions = json.loads((fixture / f"{_TOPIC_BINDING_FIXTURE}.definitions.json").read_text())
    bindings = definitions["bindings"]
    omitted = {name: value for name, value in definitions.items() if name != "bindings"}
    more = [{**bindings[0], "routing_key": f"a.#.b.#.#.extra-{index:02d}"} for index in range(17)]
    captures = {
        _TOPIC_BINDING_FIXTURE: definitions,
        "topic-bindings-omitted": omitted,
        "topic-bindings-empty": {**definitions, "bindings": []},
        "topic-bindings-paging": {**definitions, "bindings": [*bindings, *more]},
        "topic-binding-private-version": {
            **definitions,
            "rabbit_version": "token=fixture-private-version",
        },
    }
    entries = []
    for name, capture in captures.items():
        filename = f"{name}.definitions.json"
        (tmp_path / filename).write_text(json.dumps(capture))
        entries.append(
            {"analysisId": name, "label": name, "clusters": [{"definitionsPath": filename}]}
        )
    (tmp_path / "manifest.json").write_text(json.dumps({"schemaVersion": 1, "analyses": entries}))
    monkeypatch.setenv("RABBITMQ_FULL_EXPORT_DEFINITIONS_DIR", str(tmp_path))
    return tmp_path


def _topic_graph_and_query(
    client: TestClient, analysis_id: str = _TOPIC_BINDING_FIXTURE
) -> tuple[dict, dict]:
    source = {"source": "static", "analysis_id": analysis_id}
    response = client.get("/api/topology", params=source)
    assert response.status_code == 200, response.text
    graph = response.json()
    return graph, {
        **source,
        "snapshot_revision": graph["snapshotRevision"],
        "rule": _TOPIC_BINDING_RULE,
    }


@pytest.mark.parametrize(
    ("target", "verified", "cap", "three_wildcards", "two_wildcards"),
    [
        ("4.3.4", True, None, "within_limit", "within_limit"),
        ("4.3.5", True, 2, "exceeds_limit", "within_limit"),
        (None, True, 2, "exceeds_limit", "within_limit"),
        ("4.4.3", False, None, "target_unverified", "target_unverified"),
        ("4.5.0-rc.1", False, None, "target_unverified", "target_unverified"),
    ],
)
def test_topic_binding_target_preserves_the_sdk_rule_and_exact_binding_ids(
    topic_binding_capture_dir: Path,
    target: str | None,
    verified: bool,
    cap: int | None,
    three_wildcards: str,
    two_wildcards: str,
) -> None:
    with TestClient(app) as client:
        graph, query = _topic_graph_and_query(client)
        if target is not None:
            query["target_version"] = target
        response = client.get(_TOPIC_BINDING_PATH, params=query)
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    page = response.json()
    assert {key: value for key, value in page.items() if key != "items"} == {
        "snapshotRevision": graph["snapshotRevision"],
        "rule": _TOPIC_BINDING_RULE,
        "targetVersion": target or "4.4.2",
        "targetVerified": verified,
        "limit": cap,
        "bindingsCaptured": True,
        "capturedBrokerVersions": ["4.2.9"],
        "filter": "all",
        "offset": 0,
        "pageSize": 20,
        "total": 7,
    }
    topology = ClusterAuditor.from_files(
        topic_binding_capture_dir / f"{_TOPIC_BINDING_FIXTURE}.definitions.json"
    ).topology
    wire_ids = TopologyWireIds.from_topology(topology)
    report = ClusterAuditor.from_topology(topology).topic_binding_compatibility(
        target_version=target or "4.4.2"
    )
    assert [row["edgeId"] for row in page["items"]] == [
        wire_ids.edge_id(row.binding) for row in report.bindings
    ]
    by_edge = {row["edgeId"]: row for row in page["items"]}
    nodes = {node["id"]: node["data"] for node in graph["nodes"]}
    parallel = []
    for edge in graph["edges"]:
        source, destination = nodes[edge["source"]], nodes[edge["target"]]
        edge_id = edge["id"]
        if source["name"] == "direct-entry":
            assert edge_id not in by_edge
            continue
        if source["isMissing"]:
            expected = (3, None, "source_type_unknown")
        elif edge["data"]["routingKey"] == "a.#.b.#.#":
            expected = (3, cap, three_wildcards)
        else:
            assert edge["data"]["routingKey"] in ("a.#.b.#.c#", None)
            expected = (2, cap, two_wildcards)
        count, limit, status = expected
        assert by_edge[edge_id] == {
            "edgeId": edge_id,
            "hashWildcardCount": count,
            "limit": limit,
            "status": status,
        }
        if destination["isMissing"]:
            parallel.append(edge_id)
    assert len(set(parallel)) == 2
    assert "private-topic-binding" not in response.text
    assert "fixture-private-binding-key" not in str(graph)


def test_topic_binding_filters_page_sdk_membership_and_preserve_capture_evidence(
    topic_binding_capture_dir: Path,
) -> None:
    with TestClient(app) as client:
        _, query = _topic_graph_and_query(client, "topic-bindings-paging")
        first = client.get(_TOPIC_BINDING_PATH, params={**query, "filter": "exceeds_limit"})
        last = client.get(
            _TOPIC_BINDING_PATH, params={**query, "filter": "exceeds_limit", "offset": 20}
        )
        unknown = client.get(_TOPIC_BINDING_PATH, params={**query, "filter": "indeterminate"})
        assert all(response.status_code == 200 for response in (first, last, unknown))
        first_page, last_page, unknown_page = first.json(), last.json(), unknown.json()
        assert first_page["total"] == last_page["total"] == 21
        assert first_page["pageSize"] == 20
        assert (len(first_page["items"]), len(last_page["items"])) == (20, 1)
        rows = first_page["items"] + last_page["items"]
        assert len({row["edgeId"] for row in rows}) == 21
        assert {row["status"] for row in rows} == {"exceeds_limit"}
        assert [row["status"] for row in unknown_page["items"]] == ["source_type_unknown"]

        for name, captured in (("topic-bindings-omitted", False), ("topic-bindings-empty", True)):
            _, empty_query = _topic_graph_and_query(client, name)
            response = client.get(_TOPIC_BINDING_PATH, params=empty_query)
            assert response.status_code == 200, response.text
            assert response.json()["bindingsCaptured"] is captured
            assert response.json()["items"] == [] and response.json()["total"] == 0

        _, private_query = _topic_graph_and_query(client, "topic-binding-private-version")
        private = client.get(_TOPIC_BINDING_PATH, params=private_query)
        assert private.status_code == 200, private.text
        assert private.json()["capturedBrokerVersions"] == ["4.2.9", None]
        assert "fixture-private-version" not in private.text


def test_topic_binding_requests_reject_invalid_versions_and_field_combinations(
    topic_binding_capture_dir: Path,
) -> None:
    with TestClient(app) as client:
        _, query = _topic_graph_and_query(client)
        for fields in (
            {"target_version": "invalid-private-version"},
            {"target_version": "4.4"},
            {"target_version": "4.4.2\n"},
            {"target_version": f"4.4.2-{('a' * 64)}"},
            {"filter": "unknown-filter"},
            {"rule": "binding_durability", "target_version": "4.4.2"},
            {"rule": "rabbitmq_4_3_queue_declaration", "filter": "all"},
        ):
            response = client.get(_TOPIC_BINDING_PATH, params={**query, **fields})
            assert response.status_code == 422, response.text
            assert "invalid-private-version" not in response.text
            assert "unknown-filter" not in response.text


def test_topic_binding_missing_key_status_survives_the_real_worker(
    topic_binding_capture_dir: Path,
) -> None:
    loaded = ClusterAuditor.from_files(
        topic_binding_capture_dir / f"{_TOPIC_BINDING_FIXTURE}.definitions.json"
    ).topology
    edge = next(edge for edge in loaded.edges if edge.routing_key == "a.#.b.#.c#")
    missing = replace(edge, routing_key=None)
    topology = replace(loaded, edges=(loaded.edges - {edge}) | {missing})
    revision = "sha256:" + "a" * 64
    snapshot = create_analysis_snapshot(
        topology,
        SnapshotMetadata(
            analysis_id="topic-missing-key",
            source=AnalysisSource.STATIC,
            label="Topic missing key",
            capture_completeness=CaptureCompleteness.DEFINITIONS_ONLY,
            snapshot_revision=revision,
            cluster_tags={},
            in_cluster_amqp_hosts=(),
            vhost_count=1,
        ),
    )
    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        _, query = _topic_graph_and_query(client, snapshot.analysis_id)
        response = client.get(_TOPIC_BINDING_PATH, params={**query, "filter": "indeterminate"})
    assert response.status_code == 200, response.text
    assert {
        "edgeId": TopologyWireIds.from_topology(topology).edge_id(missing),
        "hashWildcardCount": None,
        "limit": 2,
        "status": "routing_key_not_captured",
    } in response.json()["items"]


@pytest.mark.parametrize(
    ("path", "filters"),
    [
        ("/api/topology/findings", {}),
        ("/api/topology/declaration-compatibility", {}),
        ("/api/topology/declaration-compatibility", {"rule": _TOPIC_BINDING_RULE}),
        ("/api/topology/queue-limits", {}),
        ("/api/topology/policies", {}),
        ("/api/topology/policy-selections", {}),
        ("/api/topology/policy-findings", {}),
        ("/api/topology/policy-findings", {"kind": "shadowing"}),
        ("/api/topology/policy-findings", {"kind": "catch_all"}),
    ],
)
def test_inventory_obeys_viewer_ownership_revision_and_worker_capacity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, path: str, filters: dict[str, str]
) -> None:
    monkeypatch.setenv("RABBITMQ_ANALYSIS_WORKERS", "1")
    snapshot = replace(_sdk_loaded_snapshot(tmp_path), source=AnalysisSource.SESSION)
    owner = OwnerContext(principal_id="inventory-viewer", session_id=str(uuid4()))
    headers = {"X-Session-Token": owner.session_id}
    query = {
        "source": "session",
        "analysis_id": snapshot.analysis_id,
        "snapshot_revision": snapshot.snapshot_revision,
        **filters,
    }

    async def viewer() -> Principal:
        return Principal(owner.principal_id, frozenset({AppRole.VIEWER}), AuthMode.NONE)

    async def no_role() -> Principal:
        return Principal(owner.principal_id, frozenset(), AuthMode.NONE)

    with TestClient(app) as client:
        publish_session_analysis(owner, snapshot)
        app.dependency_overrides[get_principal] = viewer
        assert client.get(path, params=query, headers=headers).status_code == 200
        assert (
            client.get(path, params=query, headers={"X-Session-Token": str(uuid4())}).status_code
            == 404
        )

        scheduler = get_job_scheduler()
        occupied = scheduler.try_acquire_immediate()
        assert occupied is not None
        try:
            busy = client.get(path, params=query, headers=headers)
            assert busy.status_code == 503 and busy.headers["Retry-After"] == "1"
            replacement = replace(snapshot, snapshot_revision="sha256:" + "b" * 64)
            publish_session_analysis(owner, replacement)
            stale = client.get(path, params=query, headers=headers)
            assert stale.status_code == 409
            assert stale.json()["error"]["code"] == "snapshot_revision_mismatch"
        finally:
            scheduler.release_immediate(occupied)
        current = client.get(
            path,
            params={**query, "snapshot_revision": replacement.snapshot_revision},
            headers=headers,
        )
        assert current.status_code == 200
        assert current.json()["snapshotRevision"] == replacement.snapshot_revision
        app.dependency_overrides[get_principal] = no_role
        assert client.get(path, params=query, headers=headers).status_code == 403


def test_topology_export_downloads_the_complete_safe_sdk_graph(tmp_path: Path) -> None:
    snapshot = _sdk_loaded_snapshot(tmp_path)
    query = {"source": "static", "analysis_id": snapshot.analysis_id}
    export_query = {**query, "snapshot_revision": snapshot.snapshot_revision}
    with TestClient(app) as client:
        replace_static_analyses({snapshot.analysis_id: snapshot})
        graph = client.get("/api/topology", params=query).json()
        download = client.get("/api/topology/export", params=export_query)
        repeated = client.get("/api/topology/export", params=export_query)
        missing_revision = client.get("/api/topology/export", params=query)

    assert download.status_code == 200
    assert download.headers["Content-Type"] == "application/json"
    assert (
        download.headers["Content-Disposition"]
        == 'attachment; filename="orders-fixture.topology.json"'
    )
    assert download.headers["Cache-Control"] == "no-store"
    assert repeated.content == download.content
    assert missing_revision.status_code == 422
    body = download.json()
    assert body == {
        "schemaVersion": 1,
        "source": "static",
        "analysisId": snapshot.analysis_id,
        "label": snapshot.label,
        "snapshotRevision": snapshot.snapshot_revision,
        "loadedAt": snapshot.loaded_at.isoformat().replace("+00:00", "Z"),
        "captureCompleteness": "definitions_only",
        "cluster": graph["cluster"],
        "vhosts": ["orders"],
        "nodes": [
            {"id": node["id"], "type": node["type"], "data": node["data"]}
            for node in graph["nodes"]
        ],
        "edges": graph["edges"],
    }
    for secret in ("binding-secret", "super-secret", "secret.internal", "amqp091"):
        assert secret not in download.text


def test_topology_export_enforces_viewer_ownership_and_revision(tmp_path: Path) -> None:
    snapshot = replace(_sdk_loaded_snapshot(tmp_path), source=AnalysisSource.SESSION)
    owner = OwnerContext(principal_id="export-viewer", session_id=str(uuid4()))
    query = {
        "source": "session",
        "analysis_id": snapshot.analysis_id,
        "snapshot_revision": snapshot.snapshot_revision,
    }

    async def viewer() -> Principal:
        return Principal(owner.principal_id, frozenset({AppRole.VIEWER}), AuthMode.NONE)

    async def no_role() -> Principal:
        return Principal(owner.principal_id, frozenset(), AuthMode.NONE)

    with TestClient(app) as client:
        publish_session_analysis(owner, snapshot)
        app.dependency_overrides[get_principal] = viewer
        headers = {"X-Session-Token": owner.session_id}
        download = client.get("/api/topology/export", params=query, headers=headers)
        conflict = client.get(
            "/api/topology/export",
            params={**query, "snapshot_revision": "sha256:" + "b" * 64},
            headers=headers,
        )
        other_owner = client.get(
            "/api/topology/export", params=query, headers={"X-Session-Token": str(uuid4())}
        )
        missing_session = client.get("/api/topology/export", params=query)
        app.dependency_overrides[get_principal] = no_role
        forbidden = client.get("/api/topology/export", params=query, headers=headers)

    assert download.status_code == 200
    assert download.json()["source"] == "session"
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "snapshot_revision_mismatch"
    assert other_owner.status_code == 404
    assert missing_session.status_code == 400
    assert forbidden.status_code == 403
    for error in (conflict, other_owner, missing_session, forbidden):
        assert "Content-Disposition" not in error.headers
