"""Track authenticated activity and persist recent timestamps at a bounded rate."""
import logging
import sqlite3
import time
from threading import Lock

from storage import StorageMountError, db

WRITE_INTERVAL_SECONDS = 30
_lock = Lock()
_recent: dict[str, float] = {}
_next_write: dict[str, float] = {}
_logger = logging.getLogger(__name__)


def record_activity(agent, ip: str | None = None) -> None:
    timestamp = time.time()
    identity = agent["agent_uuid"]
    with _lock:
        _recent[identity] = max(timestamp, _recent.get(identity, 0))
        stored = float(agent.get("last_seen") or 0)
        if timestamp < max(_next_write.get(identity, 0), stored + WRITE_INTERVAL_SECONDS):
            return
        _next_write[identity] = timestamp + WRITE_INTERVAL_SECONDS
    try:
        with db(immediate=True) as conn:
            conn.execute(
                "UPDATE agents SET last_seen=?, last_ip=COALESCE(?,last_ip) "
                "WHERE id=? AND agent_uuid=? AND status='active' AND admiral_grant_status='active' "
                "AND (last_seen IS NULL OR last_seen<=?)",
                (timestamp, ip[:64] if ip else None, agent["id"], identity, timestamp - WRITE_INTERVAL_SECONDS),
            )
    except (sqlite3.Error, StorageMountError, OSError):
        _logger.warning("Could not persist AgentPlace activity timestamp", exc_info=True)


def activity_view(agent, *, connected: bool, timestamp: float, window: float) -> dict:
    with _lock:
        latest = max(float(agent["last_seen"] or 0), _recent.get(agent["agent_uuid"], 0))
    if connected or (latest and latest >= timestamp - window):
        state = "online"
    else:
        state = "offline" if latest else "unknown"
    return {"activity_presence": state, "last_activity": latest or None}
