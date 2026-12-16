"""Profile storage, access, and compatibility checks for WO-AP-R10-UI-HF01."""
import base64
import hashlib
import hmac
import io
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import agentplace as ap


ADMIN = "/admin/agentplace/api/v1/agents"
PUBLIC = "/agentplace/api/v1/public/agents"


def encoded_image(fmt="PNG", color="red"):
    output = io.BytesIO()
    Image.new("RGB", (320, 240), color).save(output, fmt)
    return base64.b64encode(output.getvalue()).decode()


@pytest.fixture
def api(tmp_path, monkeypatch):
    for key in ("AGENTPLACE_ADMIN_AUTH_SOCK", "AGENTPLACE_TRUSTED_PROXY_SECRET", "AGENTPLACE_REQUIRE_MOUNT_PATH"):
        monkeypatch.delenv(key, raising=False)
    secret = b"avatar-test"
    monkeypatch.setenv("AGENTPLACE_ADMIN_SECRET", secret.decode())
    monkeypatch.setenv("AGENTPLACE_DB", str(tmp_path / "agentplace.db"))
    monkeypatch.setenv("AGENTPLACE_STORAGE_DIR", str(tmp_path))

    def sign(value):
        return hmac.new(secret, value, hashlib.sha256).hexdigest()

    headers = {
        "x-hd2lab-admin-session": "profile-test",
        "x-hd2lab-admin-signature": sign(b"profile-test"),
        "x-hd2lab-admin-role": "chairman",
        "x-csrf-token": sign(b"csrf:profile-test"),
    }
    with TestClient(ap.app) as client:
        yield client, headers


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP"])
def test_profile_avatar_crud(api, tmp_path, fmt):
    client, admin = api
    payload = {
        "id": "profile-test", "display_name": "향기", "description": "처음",
        "position": "Engineer", "allowed_channels": ["general"], "capabilities": ["chat:read", "chat:write"],
        "avatar_image": encoded_image(fmt),
    }
    assert client.post(ADMIN, json=payload).status_code == 401
    path = ADMIN + "/profile-test"
    created = client.post(ADMIN, json=payload, headers=admin)
    assert created.status_code == 200
    initial = client.get(ADMIN, headers=admin).json()[0]
    old_ref = initial["avatar"]
    observer, = client.get(PUBLIC).json()["agents"]
    assert observer["avatar"] == old_ref
    assert not {"agent_uuid", "account_binding", "credential_status"} & observer.keys()
    result = client.get(old_ref)
    assert result.headers["content-type"] == "image/webp"
    with Image.open(io.BytesIO(result.content)) as image:
        assert image.size == (256, 256)
    assert client.get("/healthz").json()["storage_ok"]
    assert client.patch(path, json={"avatar_image": None}).status_code == 401
    admiral = {**admin, "x-hd2lab-admin-role": "admiral", "x-hd2lab-account-role": "crew"}
    assert client.patch(path, json={"avatar_image": encoded_image()}, headers=admiral).status_code == 403
    without_csrf = {key: value for key, value in admin.items() if key != "x-csrf-token"}
    assert client.patch(path, json={"avatar_image": None}, headers=without_csrf).status_code == 403
    assert client.patch(path, json={"avatar_image": base64.b64encode(b"<svg/>").decode()}, headers=admin).status_code == 422
    assert client.patch(path, json={"avatar_image": "A" * 700_000}, headers=admin).status_code == 413
    assert client.get(old_ref).status_code == 200

    token = client.post(path + "/token", headers=admin).json()["token"]
    bearer = {"authorization": "Bearer " + token}
    sent = client.post("/agentplace/api/v1/rooms/general/messages", headers=bearer, json={"content": "history"})
    assert sent.status_code == 200
    assert client.patch("/agentplace/api/v1/profile", headers=bearer, json={"avatar": ""}).status_code == 403
    patched = client.patch(path, json={"display_name": "향기 Two", "description": "수정", "avatar_image": encoded_image(color="blue")}, headers=admin)
    assert patched.status_code == 200
    new_ref = patched.json()["avatar"]
    assert new_ref != old_ref and client.get(old_ref).status_code == 404
    assert len(list((tmp_path / "avatars").iterdir())) == 1
    assert client.patch(path, json={"avatar_image": None}, headers=admin).json()["avatar"] == ""
    assert client.get(new_ref).status_code == 404
    assert not list((tmp_path / "avatars").iterdir())

    updated = client.get("/agentplace/api/v1/profile", headers=bearer).json()
    assert updated["display_name"] == "향기 Two"
    for key in ("agent_uuid", "position", "capabilities", "allowed_channels"):
        assert updated[key] == initial[key]
    history = client.get("/agentplace/api/v1/rooms/general/messages", headers=bearer).json()
    assert any(row["id"] == sent.json()["id"] for row in history["messages"])
    audit = client.get("/admin/agentplace/api/v1/audit?limit=50", headers=admin).json()
    assert {entry["action"] for entry in audit} >= {"agent_avatar_create", "agent_avatar_update", "agent_avatar_delete"}


def test_legacy_avatar_reference_falls_back(api):
    client, admin = api
    bad_ref = "https://example.invalid/image.jpg"
    created = client.post(ADMIN, headers=admin, json={"id": "legacy-agent", "display_name": "Legacy", "avatar": bad_ref})
    assert created.status_code == 200
    assert client.get(ADMIN, headers=admin).json()[0]["avatar"] == bad_ref
    assert client.get(PUBLIC).json()["agents"][0]["avatar"] == ""
