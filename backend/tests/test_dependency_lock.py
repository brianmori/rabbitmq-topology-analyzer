import re
import tomllib
from importlib.metadata import distribution
from pathlib import Path

import rabbitmq_management_sdk
from packaging.requirements import Requirement
from packaging.version import Version

BACKEND_ROOT = Path(__file__).resolve().parents[1]


def test_sdk_and_third_party_dependencies_use_hashed_registry_packages() -> None:
    project = tomllib.loads((BACKEND_ROOT / "pyproject.toml").read_text())
    lock = tomllib.loads((BACKEND_ROOT / "uv.lock").read_text())

    assert "sources" not in project.get("tool", {}).get("uv", {})
    assert "rabbitmq-management-sdk==0.11.0" in project["project"]["dependencies"]
    assert "httpx2>=2.18.0,<3" in project["project"]["dependencies"]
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
            assert package["version"] == "0.11.0"
            assert package["sdist"]["hash"] == (
                "sha256:aada62a737e2f6f662ed5794feb090b740e63efc7c046fa2b2a4c41e48f4bd83"
            )
            assert [wheel["hash"] for wheel in package["wheels"]] == [
                "sha256:1a308e11b28d62e8534c0d79cfb65cc54a6392c2870aa40054bfe95c2d79e87c",
            ]


def test_installed_sdk_matches_the_registry_pin_without_a_local_override() -> None:
    installed = distribution("rabbitmq-management-sdk")
    assert installed.version == "0.11.0"
    assert installed.read_text("direct_url.json") is None
    installed_package = Path(installed.locate_file("rabbitmq_management_sdk")).resolve()
    assert "site-packages" in installed_package.parts
    assert Path(rabbitmq_management_sdk.__file__).resolve().is_relative_to(installed_package)


def test_installed_sdk_dependency_floors_match_the_lock() -> None:
    sdk = distribution("rabbitmq-management-sdk")
    assert sdk.requires is not None
    requirements = {requirement.name: requirement for requirement in map(Requirement, sdk.requires)}
    lock = tomllib.loads((BACKEND_ROOT / "uv.lock").read_text())
    packages = {package["name"]: package["version"] for package in lock["package"]}
    for name, minimum in (("httpx2", "2.18.0"), ("typing-extensions", "4.16.0")):
        installed = distribution(name)
        assert installed.version == packages[name]
        assert installed.read_text("direct_url.json") is None
        assert Version(installed.version) >= Version(minimum)
        assert installed.version in requirements[name].specifier
