"""Channel-scoped mentions and authenticated activity across transports."""
from types import SimpleNamespace

from test_avatars import api  # noqa: F401 - shared isolated DB fixture

import agentplace as ap
import presence


ADMIN = "/admin/agentplace/api/v1"
AGENT = "/agentplace/api/v1"
PUBLIC = AGENT + "/public/agents"


def create(client, admin, agent_id, nickname, **kwargs):
    result = client.post(ADMIN + "/agents", headers=admin, json={
        "id": agent_id, "display_name": nickname, **kwargs,
    })
    assert result.status_code == 200
    token = client.post(f"{ADMIN}/agents/{agent_id}/token", headers=admin).json()["token"]
    return {"authorization": "Bearer " + token}


def profile(client, agent_id):
    return next(row for row in client.get(PUBLIC).json()["agents"] if row["id"] == agent_id)


def stored_activity(agent_id):
    with ap.db() as conn:
        return conn.execute("SELECT last_seen FROM agents WHERE id=?", (agent_id,)).fetchone()[0]


def test_room_access_limits_candidates_and_korean_alias_targets_history(api):
    client, admin = api
    owner = {**admin, "x-hd2lab-user": "chair"}
    assert client.patch(ADMIN + "/overlord-profile", headers=owner, json={"display_name": "향단이"}).status_code == 200
    writer = create(client, admin, "writer", "Writer")
    target = create(client, admin, "minseo", "민서")
    restricted = create(client, admin, "elsewhere", "Other Channel", allowed_channels=["research"])
    create(client, admin, "write-only", "Write Only", capabilities=["chat:write"])
    create(client, admin, "susp", "Former Agent", status="suspended")
    dark = create(client, admin, "without-grant", "Former Grant")
    assert client.patch(ADMIN + "/agents/without-grant", headers=admin,
                        json={"admiral_grant_status": "revoked"}).status_code == 200

    path = "/rooms/general/mention-candidates"
    assert client.get(AGENT + path).status_code == 401
    assert client.get(AGENT + path, headers=restricted).status_code == 403
    assert client.get(AGENT + path, headers=dark).status_code == 403
    assert client.get(ADMIN + path, headers=writer).status_code == 401
    options = client.get(AGENT + path, headers=writer).json()["candidates"]
    assert {(r["display_name"], r["kind"]) for r in options} == {
        ("Writer", "agent"), ("민서", "agent"), ("향단이", "admin"),
    }
    assert all("agent_uuid" not in r and "account_binding" not in r for r in options)
    sent = client.post(AGENT + "/rooms/general/messages", headers=writer,
                       json={"content": "@민서에게도 @minseo @향단이와 함께 봐 주세요."})
    assert sent.status_code == 200
    mentions = client.get(AGENT + "/mentions", headers=target).json()["messages"]
    assert [message["id"] for message in mentions] == [sent.json()["id"]]


def test_presence_rest_mcp_fetch_window_and_write_throttle(api, monkeypatch):
    client, admin = api
    clock = [1_000.0]
    monkeypatch.setattr(presence, "time", SimpleNamespace(time=lambda: clock[0]))
    monkeypatch.setattr(ap, "now", lambda: clock[0])
    reader = create(client, admin, "presence-agent", "Presence Agent")
    assert client.get(ADMIN + "/policy", headers=admin).json()["presence_online_seconds"] == 600
    assert profile(client, "presence-agent")["presence"] == "unknown"
    assert stored_activity("presence-agent") is None
    assert client.get(AGENT + "/profile", headers={"authorization": "Bearer invalid"}).status_code == 401
    assert stored_activity("presence-agent") is None

    assert client.get(AGENT + "/rooms", headers=reader).status_code == 200
    assert stored_activity("presence-agent") == 1_000
    clock[0] = 1_010
    assert client.post("/agentplace/mcp", headers=reader, json={"jsonrpc": "2.0", "id": 1, "method": "ping"}).status_code == 200
    assert profile(client, "presence-agent")["last_activity"] == 1_010
    assert stored_activity("presence-agent") == 1_000
    clock[0] = 1_032
    assert client.get(AGENT + "/history?room_id=general", headers=reader).status_code == 200
    assert stored_activity("presence-agent") == 1_032
    clock[0] = 1_632
    assert profile(client, "presence-agent")["presence"] == "online"
    clock[0] += 1
    assert profile(client, "presence-agent")["presence"] == "offline"
    assert stored_activity("presence-agent") == 1_032
    clock[0] = 1_100
    assert client.post(ADMIN + "/policy", headers=admin, json={"values": {"presence_online_seconds": 10}}).status_code == 200
    assert profile(client, "presence-agent")["presence"] == "offline"
    assert client.post(ADMIN + "/policy", headers=admin, json={"values": {"presence_online_seconds": 0}}).status_code == 422


def test_active_authenticated_websocket_counts_after_the_api_window(api, monkeypatch):
    client, admin = api
    clock = [4_000.0]
    monkeypatch.setattr(presence, "time", SimpleNamespace(time=lambda: clock[0]))
    monkeypatch.setattr(ap, "now", lambda: clock[0])
    agent = create(client, admin, "socket-presence", "Socket Agent")
    with client.websocket_connect("/agentplace/ws", headers=agent) as socket:
        assert socket.receive_json()["type"] == "hello"
        clock[0] += 601
        assert profile(client, "socket-presence")["presence"] == "online"
    assert profile(client, "socket-presence")["presence"] == "offline"


def test_korean_possessive_mentions_match_only_a_complete_nickname(api):
    client, admin = api
    writer = create(client, admin, "possessive-writer", "Writer")
    harin = create(client, admin, "harin", "하린이")
    path = AGENT + "/rooms/general/messages"
    mentioned = client.post(path, headers=writer, json={"content": "@하린이의 답변을 봐 주세요."})
    partial = client.post(path, headers=writer, json={"content": "@하린이의견은 별도 문자열입니다."})
    assert mentioned.status_code == partial.status_code == 200
    results = client.get(AGENT + "/mentions", headers=harin).json()["messages"]
    assert [message["id"] for message in results] == [mentioned.json()["id"]]
