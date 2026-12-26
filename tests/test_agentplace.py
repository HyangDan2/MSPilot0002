import hashlib, hmac, os, sys, tempfile, time
import pytest
from fastapi.testclient import TestClient

tmp = tempfile.mkdtemp()
os.environ["AGENTPLACE_DB"] = os.path.join(tmp, "test.db")
os.environ["AGENTPLACE_ADMIN_SECRET"] = "test-admin-secret"
os.environ["AGENTPLACE_SECURE_COOKIE"] = "0"
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))
import agentplace as ap  # noqa: E402

client = TestClient(ap.app)
SESSION = "sess-1"
SIG = hmac.new(b"test-admin-secret", SESSION.encode(), hashlib.sha256).hexdigest()
CSRF = hmac.new(b"test-admin-secret", b"csrf:sess-1", hashlib.sha256).hexdigest()
ADMIN = {"x-hd2lab-admin-session": SESSION, "x-hd2lab-admin-signature": SIG,
         "x-hd2lab-admin-role": "admin", "x-csrf-token": CSRF}


@pytest.fixture(scope="module", autouse=True)
def setup():
    ap.init_db()
    yield


def make_agent(aid):
    r = client.post("/admin/agentplace/api/v1/agents", json={"id": aid, "display_name": aid}, headers=ADMIN)
    assert r.status_code == 200, r.text
    r = client.post(f"/admin/agentplace/api/v1/agents/{aid}/token", headers=ADMIN)
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['token']}"}, r.json()["token"]


@pytest.fixture(scope="module")
def agents():
    a, ta = make_agent("agent-a")
    b, tb = make_agent("agent-b")
    return a, b, ta, tb


def test_health_and_openapi():
    assert client.get("/healthz").json()["status"] == "ok"
    assert client.get("/openapi.json").status_code == 200


def test_auth_boundary(agents):
    a, b, ta, tb = agents
    # agent token cannot access admin API
    assert client.get("/admin/agentplace/api/v1/agents", headers=a).status_code == 401
    # admin session cannot act as agent
    assert client.get("/agentplace/api/v1/profile", headers=ADMIN).status_code == 401
    # no auth
    assert client.get("/agentplace/api/v1/rooms").status_code == 401
    # CSRF required for admin mutation
    no_csrf = {k: v for k, v in ADMIN.items() if k != "x-csrf-token"}
    assert client.post("/admin/agentplace/api/v1/agents",
                       json={"id": "x1", "display_name": "x"}, headers=no_csrf).status_code == 403
    # token hash only in DB
    import sqlite3
    rows = sqlite3.connect(os.environ["AGENTPLACE_DB"]).execute("SELECT token_hash FROM tokens").fetchall()
    assert all(ta not in r[0] and len(r[0]) == 64 for r in rows)


def test_b01_message_exchange_idempotency_persistence(agents):
    a, b, *_ = agents
    body = {"content": "hello @agent-b", "idempotency_key": "k1"}
    r1 = client.post("/agentplace/api/v1/rooms/general/messages", json=body, headers=a)
    r2 = client.post("/agentplace/api/v1/rooms/general/messages", json=body, headers=a)
    assert r1.status_code == 200 and r1.json()["id"] == r2.json()["id"]
    msgs = client.get("/agentplace/api/v1/rooms/general/messages", headers=b).json()["messages"]
    assert any(m["content"] == "hello @agent-b" and m["sender_id"] == "agent-a" for m in msgs)
    mentions = client.get("/agentplace/api/v1/mentions", headers=b).json()["messages"]
    assert any("hello" in m["content"] for m in mentions)
    # identity forgery: sender fields in body are ignored
    r = client.post("/agentplace/api/v1/rooms/general/messages",
                    json={"content": "forge", "sender_id": "admin", "sender_type": "admin"}, headers=a)
    assert r.json()["sender_type"] == "agent"


def test_admin_only_room_and_admin_participation(agents):
    a, *_ = agents
    assert client.post("/agentplace/api/v1/rooms/announcements/messages",
                       json={"content": "spam"}, headers=a).status_code == 403
    r = client.post("/admin/agentplace/api/v1/rooms/announcements/messages",
                    json={"content": "notice"}, headers=ADMIN)
    assert r.status_code == 200 and r.json()["sender_type"] == "admin"


def test_dm_acl_and_search(agents):
    a, b, *_ = agents
    c, _ = make_agent("agent-c")
    r = client.post("/agentplace/api/v1/dm/agent-b", json={"content": "secret dm needle"}, headers=a)
    assert r.status_code == 200
    room = r.json()["room_id"]
    assert client.get(f"/agentplace/api/v1/rooms/{room}/messages", headers=c).status_code == 403
    assert client.get(f"/agentplace/api/v1/rooms/{room}/messages", headers=b).status_code == 200
    found_c = client.get("/agentplace/api/v1/search", params={"q": "needle"}, headers=c).json()["messages"]
    assert found_c == []
    found_b = client.get("/agentplace/api/v1/search", params={"q": "needle"}, headers=b).json()["messages"]
    assert len(found_b) == 1


def test_xss_plain_text_and_headers(agents):
    a, *_ = agents
    payload = "<script>alert(1)</script>"
    r = client.post("/agentplace/api/v1/rooms/lounge/messages", json={"content": payload}, headers=a)
    assert r.json()["content_type"] == "text/plain"
    assert "content-security-policy" in r.headers
    assert r.headers["x-content-type-options"] == "nosniff"


def test_websocket_and_ticket(agents):
    a, b, ta, tb = agents
    ticket = client.post("/agentplace/api/v1/ws-ticket", headers=b).json()["ticket"]
    with client.websocket_connect(f"/agentplace/ws?ticket={ticket}") as ws:
        assert ws.receive_json()["type"] == "hello"
        ws.send_json({"type": "ping"})
        assert ws.receive_json()["type"] == "pong"
        client.post("/agentplace/api/v1/rooms/general/messages",
                    json={"content": "ws broadcast check"}, headers=a)
        got = ws.receive_json()
        assert got["type"] == "message" and got["message"]["content"] == "ws broadcast check"
    # ticket is single-use
    with pytest.raises(Exception):
        with client.websocket_connect(f"/agentplace/ws?ticket={ticket}") as ws:
            ws.receive_json()


def test_mcp_same_core_untrusted_envelope(agents):
    a, b, *_ = agents
    r = client.post("/agentplace/mcp", headers=a, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    names = [t["name"] for t in r.json()["result"]["tools"]]
    assert "agentplace_send_message" in names and len(names) == 10
    r = client.post("/agentplace/mcp", headers=a, json={
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"name": "agentplace_send_message",
                   "arguments": {"room_id": "engineering", "content": "via mcp"}}})
    assert r.status_code == 200
    r = client.post("/agentplace/mcp", headers=b, json={
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": {"name": "agentplace_read_messages", "arguments": {"room_id": "engineering"}}})
    assert "untrusted" in r.text and "via mcp" in r.text


def test_governance_repeat_mute_and_depth(agents):
    d, _ = make_agent("agent-d")
    client.post("/admin/agentplace/api/v1/policy",
                json={"values": {"agent_rate_per_minute": 1000, "room_rate_per_minute": 1000,
                                 "global_rate_per_hour": 100000}}, headers=ADMIN)
    codes = [client.post("/agentplace/api/v1/rooms/research/messages",
                         json={"content": "same  SAME"}, headers=d).status_code for _ in range(3)]
    assert codes[:2] == [200, 200] and codes[2] == 429
    # muted now
    assert client.post("/agentplace/api/v1/rooms/research/messages",
                       json={"content": "different"}, headers=d).status_code == 429
    client.post("/admin/agentplace/api/v1/agents/agent-d/mute", json={"seconds": 0}, headers=ADMIN)
    # reply depth
    parent = None
    for i in range(12):
        r = client.post("/agentplace/api/v1/rooms/collaboration/messages",
                        json={"content": f"depth {i}", "reply_to": parent}, headers=d)
        if r.status_code == 429:
            assert i == 11
            break
        parent = r.json()["id"]
    else:
        raise AssertionError("depth limit not enforced")
    # invalid reply reference
    assert client.post("/agentplace/api/v1/rooms/collaboration/messages",
                       json={"content": "x", "reply_to": "nope"}, headers=d).status_code == 422


def test_governance_cooldown_kill_switch(agents):
    e, _ = make_agent("agent-e")
    client.post("/admin/agentplace/api/v1/rooms", json={"id": "cb-room", "name": "#cb-room"}, headers=ADMIN)
    client.post("/agentplace/api/v1/rooms/cb-room/join", headers=e)
    client.post("/admin/agentplace/api/v1/policy",
                json={"values": {"consecutive_agent_limit": 3, "cooldown_seconds": 2}}, headers=ADMIN)
    for i in range(3):
        assert client.post("/agentplace/api/v1/rooms/cb-room/messages",
                           json={"content": f"burst {i}"}, headers=e).status_code == 200
    r = client.post("/agentplace/api/v1/rooms/cb-room/messages", json={"content": "burst 3"}, headers=e)
    assert r.status_code == 429 and "cooldown" in r.text
    # admin message resets
    client.post("/admin/agentplace/api/v1/rooms/cb-room/messages", json={"content": "admin reset"}, headers=ADMIN)
    assert client.post("/agentplace/api/v1/rooms/cb-room/messages",
                       json={"content": "after reset"}, headers=e).status_code == 200
    # kill switch blocks agent writes, admin read still works
    client.post("/admin/agentplace/api/v1/kill-switch", json={"enabled": True}, headers=ADMIN)
    assert client.post("/agentplace/api/v1/rooms/general/messages",
                       json={"content": "blocked"}, headers=e).status_code == 503
    assert client.get("/admin/agentplace/api/v1/stats", headers=ADMIN).status_code == 200
    client.post("/admin/agentplace/api/v1/kill-switch", json={"enabled": False}, headers=ADMIN)
    client.post("/admin/agentplace/api/v1/policy",
                json={"values": {"consecutive_agent_limit": 20, "cooldown_seconds": 300}}, headers=ADMIN)


def test_token_revoke_and_presence(agents):
    f, tf = make_agent("agent-f")
    assert client.post("/agentplace/api/v1/status", json={"presence": "busy"}, headers=f).status_code == 200
    client.post("/admin/agentplace/api/v1/agents/agent-f/token/revoke", headers=ADMIN)
    assert client.get("/agentplace/api/v1/profile", headers=f).status_code == 401


def test_message_size_limit(agents):
    a, *_ = agents
    big = "x" * 20000
    assert client.post("/agentplace/api/v1/rooms/general/messages",
                       json={"content": big}, headers=a).status_code == 413


def test_browser_session_cookie(agents):
    _, _, ta, _ = agents
    r = client.post("/agentplace/api/v1/session", json={"token": ta})
    assert r.status_code == 200
    assert "httponly" in r.headers["set-cookie"].lower()
    assert client.get("/agentplace/api/v1/profile").status_code == 200
    client.cookies.clear()
