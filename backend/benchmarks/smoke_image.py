"""Smoke-test an installed image through its unmodified default command.

Run with just image-smoke. Only this driver, locked dependency metadata, and
synthetic capture fixtures are mounted. Full auth/lifecycle matrices stay in
the existing backend and browser suites.
"""

import argparse
import errno
import json
import os
import platform
import re
import shutil
import time
import tomllib
from importlib.metadata import distributions, version
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx2
import rabbitmq_management_sdk

# Production image expectations
_APP_UID = 10001
_APP_GID = 10001
_ASGI_WORKERS = 1
_APP_ROOT = Path("/app")
_FRONTEND_ROOT = _APP_ROOT / "frontend"
_PROCESS_CMDLINE = Path("/proc/1/cmdline")
_APP_PACKAGE = "rabbitmq-topology-analyzer-backend"
_SDK_PACKAGE = "rabbitmq-management-sdk"
_EXCLUDED_TOOLS = ("uv", "hatchling", "pytest", "node", "pnpm")

# Mounts and fixtures supplied by just image-smoke
_VERIFICATION_ROOT = Path("/verification")
_PROJECT_FILE = _VERIFICATION_ROOT / "pyproject.toml"
_LOCK_FILE = _VERIFICATION_ROOT / "uv.lock"
_DEFINITIONS_ROOT = _VERIFICATION_ROOT / "definitions"
_STATIC_MANIFEST = _DEFINITIONS_ROOT / "manifest.json"
_CYCLE_CAPTURE = _DEFINITIONS_ROOT / "cycle.definitions.json"
_TEMP_ROOT = Path("/tmp")
_RESULTS_ROOT = _TEMP_ROOT / "results"
_UPLOAD_STAGING_GLOB = "rabbitmq-topology-*"

# Smoke journey settings
_BASE_URL = "http://127.0.0.1:8000"
_REQUEST_TIMEOUT_SECONDS = 10
_POLL_TIMEOUT_SECONDS = 15
_POLL_INTERVAL_SECONDS = 0.05
_UPLOADED_ANALYSIS_ID = "image-smoke"
_STATIC_ANALYSIS_ID = "e2e-static-cycle"
_OPERATIONS = ("scc", "cycle")


def _verify_installation() -> None:
    project = tomllib.loads(_PROJECT_FILE.read_text())
    lock = tomllib.loads(_LOCK_FILE.read_text())
    locked = {package["name"]: package["version"] for package in lock["package"]}
    sdk_version = locked[_SDK_PACKAGE]
    sdk_pin = f"{_SDK_PACKAGE}=={sdk_version}"
    assert sdk_pin in project["project"]["dependencies"], f"Expected project dependency {sdk_pin}"
    assert version(_SDK_PACKAGE) == sdk_version, f"Expected installed dependency {sdk_pin}"
    assert "site-packages" in str(rabbitmq_management_sdk.__file__)
    locked[project["project"]["name"]] = project["project"]["version"]
    for distribution in distributions():
        name = re.sub(r"[-_.]+", "-", distribution.metadata["Name"]).lower()
        assert distribution.version == locked.get(name), f"Unexpected installed dependency: {name}"
        direct_url = distribution.read_text("direct_url.json")
        if direct_url:
            assert not json.loads(direct_url).get("dir_info", {}).get("editable", False)
    for binary in _EXCLUDED_TOOLS:
        assert shutil.which(binary) is None
    assert (os.getuid(), os.getgid()) == (_APP_UID, _APP_GID)
    for root in (_APP_ROOT, _DEFINITIONS_ROOT):
        try:
            (root / ".image-smoke-write").write_bytes(b"read-only probe")
        except OSError as error:
            assert error.errno == errno.EROFS, error
        else:
            raise AssertionError(f"Expected a read-only filesystem: {root}")
    command = _PROCESS_CMDLINE.read_bytes().split(b"\0")
    assert command[command.index(b"--workers") + 1] == str(_ASGI_WORKERS).encode("ascii")
    with TemporaryDirectory() as temporary:
        probe = Path(temporary) / "writable"
        probe.write_bytes(b"temporary storage is required")
        assert probe.stat().st_uid == _APP_UID


def _wait_until_ready(client: httpx2.Client) -> None:
    deadline = time.monotonic() + _POLL_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        try:
            response = client.get("/api/health/ready")
            if response.status_code == httpx2.codes.OK:
                assert response.json() == {"status": "ready"}
                return
        except httpx2.HTTPError:
            pass
        time.sleep(_POLL_INTERVAL_SECONDS)
    raise TimeoutError("The installed application did not become ready.")


def _completed_run(client: httpx2.Client, route: str, revision: str) -> httpx2.Response:
    deadline = time.monotonic() + _POLL_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        response = client.get(route, params={"snapshot_revision": revision})
        response.raise_for_status()
        if response.json()["status"] in {"succeeded", "failed", "cancelled"}:
            assert response.json()["status"] == "succeeded", response.text
            return response
        time.sleep(_POLL_INTERVAL_SECONDS)
    raise TimeoutError("The installed SDK worker did not complete.")


def _verify_catalogue(client: httpx2.Client, *, static: bool) -> None:
    response = client.get("/api/analyses")
    response.raise_for_status()
    catalogue = response.json()
    assert catalogue["session"] == []
    expected_static_ids: list[str] = []
    if static:
        manifest = json.loads(_STATIC_MANIFEST.read_text())
        expected_static_ids = sorted(entry["analysisId"] for entry in manifest["analyses"])
    actual_static_ids = [entry["analysisId"] for entry in catalogue["static"]]
    assert actual_static_ids == expected_static_ids, (actual_static_ids, expected_static_ids)


def _exercise_http(client: httpx2.Client, *, static: bool) -> None:
    assert client.get("/api/health/live").json() == {"status": "live"}
    frontend = client.get("/")
    frontend.raise_for_status()
    assert re.search(r'(?:src|href)="(/assets/[^"]+)"', frontend.text)
    # Verify lazy chunks and the ELK worker as well as the initial HTML assets.
    for asset in _FRONTEND_ROOT.rglob("*"):
        if asset.is_file():
            response = client.get(f"/{asset.relative_to(_FRONTEND_ROOT).as_posix()}")
            response.raise_for_status()
            assert response.content == asset.read_bytes(), f"Incorrect UI asset: {asset}"
    assert client.get("/openapi.json").json()["info"]["version"] == version(_APP_PACKAGE)
    assert client.get("/api/auth/session").json()["authMode"] == "none"
    assert client.get("/api/access").json()["capabilities"]["manageUploads"] is True
    _verify_catalogue(client, static=static)
    with _CYCLE_CAPTURE.open("rb") as capture:
        uploaded = client.post(
            "/api/definitions/upload",
            data={"analysis_id": _UPLOADED_ANALYSIS_ID, "label": "Installed image smoke"},
            files={"definitions_file": ("capture.json", capture, "application/json")},
        )
    assert uploaded.status_code == httpx2.codes.CREATED, uploaded.text
    revision = uploaded.json()["analysis"]["snapshotRevision"]
    topology = client.get(
        "/api/topology", params={"source": "session", "analysis_id": _UPLOADED_ANALYSIS_ID}
    )
    topology.raise_for_status()
    assert topology.json()["nodes"] and topology.json()["edges"]
    if static:
        captured = client.get(
            "/api/topology", params={"source": "static", "analysis_id": _STATIC_ANALYSIS_ID}
        )
        captured.raise_for_status()
        assert topology.json()["nodes"] == captured.json()["nodes"]
        assert topology.json()["edges"] == captured.json()["edges"]
    assert not list(_TEMP_ROOT.glob(_UPLOAD_STAGING_GLOB)), "Upload staging was not removed."

    routes: list[str] = []
    for operation in _OPERATIONS:
        started = client.post(
            f"/api/{operation}-runs",
            json={
                "source": "session",
                "analysisId": _UPLOADED_ANALYSIS_ID,
                "snapshotRevision": revision,
            },
            headers={"Idempotency-Key": str(uuid4())},
        )
        assert started.status_code == httpx2.codes.ACCEPTED, started.text
        run_id = started.json()["runId"]
        route = f"/api/{operation}-runs/{run_id}"
        completed = _completed_run(client, route, revision)
        if operation == "scc":
            assert completed.json()["result"]["components"]
        else:
            page = client.get(f"{route}/cycles", params={"snapshot_revision": revision, "limit": 1})
            page.raise_for_status()
            assert page.json()["total"] > 0
        result = _RESULTS_ROOT / f"{run_id}.json"
        assert result.is_file() and result.stat().st_size > 0
        assert result.stat().st_uid == _APP_UID
        assert (
            client.get(
                route,
                params={"snapshot_revision": revision},
                headers={"X-Session-Token": str(uuid4())},
            ).status_code
            == httpx2.codes.NOT_FOUND
        )
        routes.append(route)
    assert len(list(_RESULTS_ROOT.iterdir())) == len(routes)
    deleted = client.delete(f"/api/analyses/{_UPLOADED_ANALYSIS_ID}")
    assert deleted.status_code == httpx2.codes.NO_CONTENT
    assert client.get("/api/analyses").json()["session"] == []
    for route in routes:
        assert (
            client.get(route, params={"snapshot_revision": revision}).status_code
            == httpx2.codes.NOT_FOUND
        )
    assert not list(_RESULTS_ROOT.iterdir()), "Deleted analysis left result files."


def main() -> None:
    """Verify packaging and a short SDK journey for upload-only or static startup."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", choices=("upload", "static"))
    arguments = parser.parse_args()
    _verify_installation()
    with httpx2.Client(
        base_url=_BASE_URL,
        headers={"X-Session-Token": str(uuid4())},
        timeout=_REQUEST_TIMEOUT_SECONDS,
        trust_env=False,
    ) as client:
        _wait_until_ready(client)
        _exercise_http(client, static=arguments.source == "static")
    print(
        json.dumps(
            {
                "imageSmoke": "passed",
                "source": arguments.source,
                "architecture": platform.machine(),
                "sdkVersion": version(_SDK_PACKAGE),
            }
        )
    )


if __name__ == "__main__":
    main()
