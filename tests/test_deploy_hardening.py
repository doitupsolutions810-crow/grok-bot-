"""Static least-privilege checks for the current Grok Bot Compose deployment."""
from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
DOCKERFILE = (ROOT / "Dockerfile").read_text(encoding="utf-8")
COMPOSE = ROOT / "docker-compose.yml"


def _compose_doc():
    yaml = pytest.importorskip("yaml")
    return yaml.safe_load(COMPOSE.read_text(encoding="utf-8"))


def _services():
    return _compose_doc()["services"]


def test_dockerfile_runs_as_non_root():
    users = re.findall(r"^USER\s+(\S+)", DOCKERFILE, re.M)
    assert users and users[-1] == "node"
    assert DOCKERFILE.index("npm install --omit=dev") < DOCKERFILE.rindex("USER node") < DOCKERFILE.index("CMD")
    assert 'CMD ["node", "src/server.js"]' in DOCKERFILE


def test_dockerfile_has_healthcheck_and_expected_port():
    assert re.search(r"^HEALTHCHECK .*", DOCKERFILE, re.M)
    assert "/api/health" in DOCKERFILE
    assert "EXPOSE 3000" in DOCKERFILE
    assert "COPY --chown=node:node . ." in DOCKERFILE


def test_grok_compose_least_privilege():
    services = _services()
    svc = services["grok-bot"]
    assert svc["cap_drop"] == ["ALL"]
    assert "no-new-privileges:true" in svc["security_opt"]
    assert svc["read_only"] is True
    assert svc["init"] is True
    assert svc["user"] == "${PUID:-1000}:${PGID:-1000}"
    assert any(entry.startswith("/tmp:rw,noexec,nosuid") for entry in svc["tmpfs"])
    assert not svc.get("privileged", False)
    assert "/var/run/docker.sock:/var/run/docker.sock" not in svc.get("volumes", [])
    assert svc["environment"]["DOCKER_HOST"] == "tcp://socket-proxy:2375"


def test_socket_proxy_isolated_from_other_sidecars():
    services = _services()
    assert services["socket-proxy"]["networks"] == ["docker-control"]
    assert set(services["grok-bot"]["networks"]) == {"default", "docker-control", "avrone-grok-bridge"}
    assert _compose_doc().get("networks", {}).get("docker-control", {}).get("internal") is True


def test_avrone_bridge_uses_shared_external_network():
    doc = _compose_doc()
    services = doc["services"]
    networks = doc.get("networks", {})
    assert "avrone-grok-bridge" in services["grok-bot"]["networks"]
    assert networks["avrone-grok-bridge"]["external"] is True
    assert networks["avrone-grok-bridge"]["name"] == "${AVRONE_BRIDGE_NETWORK:-avrone-grok-bridge}"


def test_socket_proxy_has_explicit_endpoint_allowlist():
    proxy = _services()["socket-proxy"]["environment"]
    assert proxy["CONTAINERS"] == 1
    assert proxy["EXEC"] == 1
    assert proxy["POST"] == 1
    assert proxy["PULL"] == 1
    assert proxy["IMAGES"] == 1
    assert proxy["NETWORKS"] == 0
    assert proxy["VOLUMES"] == 0


def test_compose_defaults_to_loopback_and_persistent_state_is_explicit():
    svc = _services()["grok-bot"]
    assert svc["ports"] == ["${PUBLISH_ADDR:-127.0.0.1}:${PUBLISH_PORT:-3000}:3000"]
    assert svc["environment"]["API_AUTH"] == "${API_AUTH:-on}"
    assert svc["environment"]["RAG_ALLOW_SECRETS"] == "${RAG_ALLOW_SECRETS:-false}"
    assert "./data:/app/data" in svc["volumes"]
    assert "./skills:/app/skills:ro" in svc["volumes"]
    assert svc["extra_hosts"] == ["host.docker.internal:host-gateway"]


def test_bridge_bootstrap_generates_secrets_and_rejects_non_internal_networks():
    script = (ROOT / "scripts" / "setup-avrone-bridge.sh").read_text(encoding="utf-8")
    assert "openssl rand -hex 32" in script
    assert "docker network create --driver bridge --internal" in script
    assert 'INTERNAL="$(docker network inspect --format \'{{.Internal}}\' "$NETWORK")"' in script
    assert "Refusing to use non-internal Docker bridge network" in script
    assert 'set_env "$GROK_ENV" AVRONE_URL "http://avrone:8710"' in script
    assert "chmod 600" in script
    assert "Shared credential synchronized in both service environments (value not displayed)." in script
    assert 'echo "$BRIDGE_TOKEN"' not in script


def test_dockerignore_keeps_runtime_state_and_local_config_out_of_image():
    lines = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
    for pattern in (".env*", "data/", "workspace/", "config/", "models/", "voices/", ".git/"):
        assert pattern in lines
