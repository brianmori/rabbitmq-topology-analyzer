import re
import tomllib
from importlib.metadata import distribution
from pathlib import Path

import rabbitmq_management_sdk

BACKEND_ROOT = Path(__file__).resolve().parents[1]


def test_sdk_and_third_party_dependencies_use_hashed_registry_packages() -> None:
    project = tomllib.loads((BACKEND_ROOT / "pyproject.toml").read_text())
    lock = tomllib.loads((BACKEND_ROOT / "uv.lock").read_text())

    assert "sources" not in project.get("tool", {}).get("uv", {})
    assert "rabbitmq-management-sdk==0.8.0" in project["project"]["dependencies"]
    assert "httpx2>=2.16.0,<3" in project["project"]["dependencies"]
    assert not {"httpx", "httpcore"} & {package["name"] for package in lock["package"]}
    assert "hatchling==1.32.4" in project["dependency-groups"]["build"]
    for package in lock["package"]:
        if package["name"] == project["project"]["name"]:
            continue
        assert package["source"] == {"registry": "https://pypi.org/simple"}
        artifacts = [*package.get("wheels", [])]
        if "sdist" in package:
            artifacts.append(package["sdist"])
        assert artifacts
        assert all(re.fullmatch(r"sha256:[0-9a-f]{64}", item["hash"]) for item in artifacts)
        if package["name"] == "rabbitmq-management-sdk":
            assert package["version"] == "0.8.0"
            assert package["sdist"]["hash"] == (
                "sha256:3366f17c13a131ff484972aff85df55589f001d804e8e65c833c5724ad99ab8b"
            )
            assert [wheel["hash"] for wheel in package["wheels"]] == [
                "sha256:c3d9a5af95f729e3e0d83d7495f18ec34e9eac0b58b0705fddea7e6cdb6ddcef",
            ]


def test_installed_sdk_matches_the_registry_pin_without_a_local_override() -> None:
    installed = distribution("rabbitmq-management-sdk")
    assert installed.version == "0.8.0"
    assert installed.read_text("direct_url.json") is None
    installed_package = Path(installed.locate_file("rabbitmq_management_sdk")).resolve()
    assert "site-packages" in installed_package.parts
    assert Path(rabbitmq_management_sdk.__file__).resolve().is_relative_to(installed_package)
