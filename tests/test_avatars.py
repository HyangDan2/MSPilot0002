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


OVERLORD = "/admin/agentplace/api/v1/overlord-profile"
PUBLIC_OVERLORDS = "/agentplace/api/v1/public/overlord-profiles"


def test_overlord_profile_migrates_and_resolves_historical_sender(api, tmp_path):
    client, admin = api
    admin = {**admin, "x-hd2lab-user": "same-id"}
    another = {**admin, "x-hd2lab-user": "other-chairman"}
    agent = client.post(ADMIN, headers=admin, json={
        "id": "same-id", "display_name": "Existing Agent", "avatar_image": encoded_image(color="black"),
    }).json()
    agent_avatar = client.get(PUBLIC).json()["agents"][0]["avatar"]
    token = client.post(ADMIN + "/same-id/token", headers=admin).json()["token"]
    bearer = {"authorization": "Bearer " + token}
    history = "/agentplace/api/v1/rooms/general/messages"
    historical = client.post("/admin/agentplace/api/v1/rooms/general/messages", headers=admin, json={"content": "Old admin message"})
    existing = client.post(history, headers=bearer, json={"content": "Same ID Agent message"})
    assert historical.status_code == existing.status_code == 200

    # Simulate an HF01 database whose existing records predate the new table.
    with ap.db(immediate=True) as conn:
        conn.execute("DROP TABLE overlord_profiles")
    ap.init_db()
    assert client.get(PUBLIC_OVERLORDS).json() == {"overlords": []}
    assert client.get(OVERLORD, headers=admin).json()["display_name"] == "Overlord"
    assert client.get(OVERLORD).status_code == 401
    for headers, expected in [
        ({}, 401), (bearer, 401),
        ({**admin, "x-hd2lab-account-role": "crew", "x-hd2lab-admin-role": "admiral"}, 403),
        ({key: value for key, value in admin.items() if key != "x-csrf-token"}, 403),
    ]:
        assert client.patch(OVERLORD, headers=headers, json={"avatar_image": None}).status_code == expected

    payload = {"display_name": "향단이", "description": "공개 소개", "avatar_image": encoded_image()}
    created = client.patch(OVERLORD, headers=admin, json=payload)
    assert created.status_code == 200
    profile = created.json()
    assert profile["avatar"].startswith("/agentplace/avatars/overlord/")
    assert client.get(PUBLIC_OVERLORDS).json() == {"overlords": [profile]}
    assert set(profile) == {"id", "display_name", "description", "avatar"}
    assert client.get(OVERLORD, headers=another).json()["avatar"] == ""
    assert client.get("/agentplace/api/v1/auth/status", headers=admin).json()["overlord_profile"] == profile
    assert "overlord_profile" not in client.get("/agentplace/api/v1/auth/status").json()
    chat = client.get("/agentplace/api/v1/public/rooms/general/messages").json()["messages"]
    assert chat[0]["sender_id"] == chat[1]["sender_id"] == "same-id"
    assert chat[0]["sender_profile_key"] == profile["id"] == historical.json()["sender_profile_key"]
    assert "sender_profile_key" not in chat[1]
    assert client.get(agent_avatar).status_code == 200
    assert len(client.get(ADMIN, headers=admin).json()) == 1
    assert client.get("/agentplace/api/v1/profile", headers=bearer).json()["agent_uuid"] == agent["agent_uuid"]

    assert client.patch(OVERLORD, headers=admin, json=payload).json() == profile
    orphan = tmp_path / "avatars" / "overlord" / ("f" * 32 + ".webp")
    orphan.write_bytes(b"orphan")
    with TestClient(ap.app) as restarted:
        assert not orphan.exists()
        assert restarted.get(OVERLORD, headers=admin).json() == profile
        assert restarted.get(profile["avatar"]).headers["content-type"] == "image/webp"
        rejected = restarted.patch(OVERLORD, headers=admin, json={"avatar_image": "not image"})
        assert rejected.status_code == 422
        updated = restarted.patch(OVERLORD, headers=admin, json={"avatar_image": encoded_image(color="blue")}).json()
        assert updated["avatar"] != profile["avatar"]
        assert restarted.get(profile["avatar"]).status_code == 404
        deleted = restarted.patch(OVERLORD, headers=admin, json={"avatar_image": None, "description": ""}).json()
        assert deleted["avatar"] == "" and deleted["description"] == ""
        assert restarted.get(updated["avatar"]).status_code == 404
        assert restarted.get(agent_avatar).status_code == 200


def test_operational_import_is_verified_idempotent_and_reversible(api, tmp_path):
    import getpass
    import json
    import sqlite3
    import subprocess

    client, admin = api
    created = client.post(ADMIN, headers=admin, json={"id": "existing-agent", "display_name": "Existing"}).json()
    auth_db = tmp_path / "auth.sqlite"
    with sqlite3.connect(auth_db) as conn:
        conn.execute("CREATE TABLE accounts(username,enabled,role,is_overlord)")
        conn.execute("INSERT INTO accounts VALUES('verified-chairman',1,'chairman',1)")
        conn.execute("INSERT INTO accounts VALUES('other-chairman',1,'chairman',0)")
    (tmp_path / "asset.png").write_bytes(base64.b64decode(encoded_image()))
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps([
        {"kind": "overlord", "id": "verified-chairman", "name": "향단이", "file": "asset.png"},
        {"kind": "overlord", "id": "other-chairman", "name": "Other", "file": "asset.png"},
        {"kind": "agent", "id": "existing-agent", "name": "Existing", "uuid": created["agent_uuid"], "file": "asset.png"},
        {"kind": "agent", "id": "missing-agent", "name": "Missing", "uuid": "wrong", "file": "asset.png"},
    ]))
    script = Path(__file__).resolve().parents[1] / "scripts" / "install_profile_assets.py"

    def run(action, journal):
        return subprocess.check_output([
            sys.executable, str(script), action,
            "--manifest", str(manifest), "--auth-db", str(auth_db),
            "--journal", str(tmp_path / journal), "--service-user", getpass.getuser(),
        ], text=True)

    first = run("apply", "first.json")
    assert first.count("APPLIED") == 2
    assert first.count("BLOCKED") == 2
    second = run("apply", "second.json")
    assert second.count("UNCHANGED") == 2 and second.count("APPLIED") == 0
    assert len(list((tmp_path / "avatars").rglob("*.webp"))) == 2
    assert len(client.get(PUBLIC_OVERLORDS).json()["overlords"]) == 1
    run("rollback", "first.json")
    assert client.get(PUBLIC_OVERLORDS).json()["overlords"] == []
    assert client.get(PUBLIC).json()["agents"][0]["avatar"] == ""
    assert not list((tmp_path / "avatars").rglob("*.webp"))
