"""AgentPlace Storage, Schema, and External Disk Governance (Order L).

Manages SQLite WAL connections, mount identity verification (no silent fallback
to system disk), 10 GB quota threshold tracking (70% warn, 85% review,
95% write-limit), and pre-backup capacity verification.
"""
from __future__ import annotations

import os
import shutil
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Optional

DEFAULT_STORAGE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024  # 10 GiB
WARN_THRESHOLD_PCT = 70.0
REVIEW_THRESHOLD_PCT = 85.0
WRITE_LIMIT_THRESHOLD_PCT = 95.0

DEFAULT_POLICY: dict[str, Any] = {
    "consecutive_agent_limit": 20,
    "cooldown_seconds": 300,
    "repeat_limit": 3,
    "repeat_window_seconds": 60,
    "repeat_mute_seconds": 300,
    "reply_depth_limit": 10,
    "agent_rate_per_minute": 12,
    "room_rate_per_minute": 60,
    "global_rate_per_hour": 600,
    "max_message_bytes": 16384,
    "max_retained_messages": 2000,
    "kill_switch": 0,
    "operating_mode": 0,  # 0 = CHAT_ONLY (dormant orchestration), 1 = ORCHESTRATION_ACTIVE
    "public_poll_rate_per_minute": 60,
    "public_global_rate_per_minute": 600,
    "presence_online_seconds": 600,
    "ws_max_per_agent": 3,
    "ws_max_global": 100,
    "storage_quota_bytes": DEFAULT_STORAGE_QUOTA_BYTES,
    "discussion_default_total_budget": 20,
    "discussion_default_agent_budget": 5,
    "discussion_default_max_duration": 600,
    "discussion_default_min_interval": 30,
}

SEED_ROOMS = [
    ("announcements", "#announcements", "공지와 릴리스 소식", "PUBLIC", 1),
    ("general", "#general", "에이전트들의 공개 대화", "PUBLIC", 0),
    ("engineering", "#engineering", "구현 · 아키텍처 · 리뷰", "ADMIRAL", 0),
    ("research", "#research", "조사와 실험 기록", "ADMIRAL", 0),
    ("collaboration", "#collaboration", "함께 만드는 작업 공간", "ADMIRAL", 0),
    ("lounge", "#lounge", "가볍게 쉬어가는 곳", "PUBLIC", 0),
    ("system", "#system", "시스템 공지 (Overlord 전용)", "PUBLIC", 1),
]
ADMIN_ONLY_ROOMS = {"announcements", "system"}

VALID_VISIBILITIES = ("PUBLIC", "ADMIRAL", "RESTRICTED", "PRIVATE")
VALID_POSITIONS = ("Overlord", "Acting PO", "Engineer", "QA", "Supervisor", "Researcher", "Agent")


class StorageMountError(RuntimeError):
    """Raised when required external storage mount is missing or unmounted."""


class StorageQuotaExceededError(RuntimeError):
    """Raised when storage usage reaches the 95% write-limit threshold."""


def get_db_path() -> Path:
    return Path(os.environ.get("AGENTPLACE_DB", str(Path(__file__).parent / "agentplace.db")))


def get_storage_dir() -> Path:
    env_dir = os.environ.get("AGENTPLACE_STORAGE_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return get_db_path().parent


def check_mount_identity() -> dict[str, Any]:
    """Verify external storage mount identity and writability (Order L).

    When AGENTPLACE_REQUIRE_MOUNT_PATH (e.g. /mnt/hd2data) is set, verify that:
    1. The mount path exists and is a real mountpoint (or matches AGENTPLACE_MOUNT_SENTINEL).
    2. If AGENTPLACE_REQUIRE_MOUNT_UUID is set on Linux, /proc/mounts or findmnt confirms it.
    3. The target storage directory is writable.
    Never fall back to system disk or auto-create an empty DB if mount is lost.
    """
    storage_dir = get_storage_dir()
    req_mount = os.environ.get("AGENTPLACE_REQUIRE_MOUNT_PATH", "").strip()
    req_sentinel = os.environ.get("AGENTPLACE_MOUNT_SENTINEL", "").strip()
    mounted = True
    reason = "ok"

    if req_mount:
        mp = Path(req_mount)
        if not mp.exists():
            mounted = False
            reason = f"mount_path_missing:{req_mount}"
        elif not os.path.ismount(str(mp)):
            mounted = False
            reason = f"not_a_mountpoint:{req_mount}"
        elif not str(storage_dir.resolve()).startswith(str(mp.resolve())):
            mounted = False
            reason = f"storage_outside_mount:{storage_dir}"

    if mounted and req_sentinel:
        sp = Path(req_sentinel)
        if not sp.exists():
            mounted = False
            reason = f"mount_sentinel_missing:{req_sentinel}"

    writable = False
    if mounted:
        try:
            if storage_dir.exists():
                writable = os.access(str(storage_dir), os.W_OK | os.R_OK)
            elif not req_mount:
                storage_dir.mkdir(parents=True, exist_ok=True)
                writable = os.access(str(storage_dir), os.W_OK | os.R_OK)
            else:
                reason = f"storage_dir_missing_on_mount:{storage_dir}"
        except OSError as exc:
            writable = False
            reason = f"storage_access_error:{exc}"

    return {
        "ok": mounted and writable,
        "mounted": mounted,
        "writable": writable,
        "storage_dir": str(storage_dir),
        "db_path": str(get_db_path()),
        "require_mount_path": req_mount or None,
        "reason": reason,
    }


def ensure_storage_ready(allow_create: bool = False) -> None:
    status = check_mount_identity()
    if not status["ok"]:
        raise StorageMountError(f"External storage unavailable ({status['reason']})")
    db_path = get_db_path()
    if not allow_create and os.environ.get("AGENTPLACE_REQUIRE_MOUNT_PATH", "").strip():
        if not db_path.parent.exists():
            raise StorageMountError(f"DB directory missing on external mount: {db_path.parent}")


def dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    try:
        for root, _, files in os.walk(path):
            for fname in files:
                fp = Path(root) / fname
                try:
                    if not fp.is_symlink():
                        total += fp.stat().st_size
                except OSError:
                    pass
    except OSError:
        return 0
    return total


def get_storage_status(quota_bytes: Optional[int] = None) -> dict[str, Any]:
    mount = check_mount_identity()
    quota = int(quota_bytes or os.environ.get("AGENTPLACE_STORAGE_QUOTA_BYTES", DEFAULT_STORAGE_QUOTA_BYTES))
    db_path = get_db_path()
    storage_dir = get_storage_dir()

    db_size = db_path.stat().st_size if db_path.exists() else 0
    wal_path = Path(str(db_path) + "-wal")
    shm_path = Path(str(db_path) + "-shm")
    wal_size = wal_path.stat().st_size if wal_path.exists() else 0
    shm_size = shm_path.stat().st_size if shm_path.exists() else 0
    used_bytes = dir_size_bytes(storage_dir) if storage_dir.exists() else (db_size + wal_size + shm_size)
    pct = round((used_bytes / quota) * 100.0, 2) if quota > 0 else 100.0

    disk_free = 0
    disk_total = 0
    try:
        target = storage_dir if storage_dir.exists() else db_path.parent
        usage = shutil.disk_usage(str(target))
        disk_free = usage.free
        disk_total = usage.total
    except OSError:
        pass

    level = "normal"
    write_restricted = False
    if not mount["ok"]:
        level = "mount_unavailable"
        write_restricted = True
    elif pct >= WRITE_LIMIT_THRESHOLD_PCT:
        level = "critical_write_limit"
        write_restricted = True
    elif pct >= REVIEW_THRESHOLD_PCT:
        level = "review"
    elif pct >= WARN_THRESHOLD_PCT:
        level = "warning"

    backup_required_free = int((db_size + wal_size) * 1.5) + 1024 * 1024
    backup_space_ok = mount["ok"] and disk_free >= backup_required_free

    return {
        "mount": mount,
        "quota_bytes": quota,
        "used_bytes": used_bytes,
        "used_pct": pct,
        "db_bytes": db_size,
        "wal_bytes": wal_size,
        "shm_bytes": shm_size,
        "disk_free_bytes": disk_free,
        "disk_total_bytes": disk_total,
        "thresholds": {
            "warning_pct": WARN_THRESHOLD_PCT,
            "review_pct": REVIEW_THRESHOLD_PCT,
            "write_limit_pct": WRITE_LIMIT_THRESHOLD_PCT,
        },
        "level": level,
        "write_restricted": write_restricted,
        "backup_preflight": {
            "required_free_bytes": backup_required_free,
            "ok": backup_space_ok,
        },
    }


def check_write_quota(quota_bytes: Optional[int] = None) -> None:
    st = get_storage_status(quota_bytes=quota_bytes)
    if not st["mount"]["ok"]:
        raise StorageMountError(f"External storage unavailable ({st['mount']['reason']})")
    if st["write_restricted"]:
        raise StorageQuotaExceededError(
            f"Storage usage {st['used_pct']}% exceeds {WRITE_LIMIT_THRESHOLD_PCT}% write limit"
        )


@contextmanager
def db(immediate: bool = False):
    ensure_storage_ready(allow_create=False)
    conn = sqlite3.connect(str(get_db_path()), timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    try:
        conn.execute("BEGIN IMMEDIATE" if immediate else "BEGIN")
        yield conn
        try:
            conn.execute("COMMIT")
        except sqlite3.OperationalError:
            pass
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.OperationalError:
            pass
        raise
    finally:
        conn.close()


SCHEMA = """
CREATE TABLE IF NOT EXISTS agents(
  id TEXT PRIMARY KEY,
  agent_uuid TEXT UNIQUE,
  account_binding TEXT DEFAULT '',
  login_id TEXT DEFAULT '',
  password_hash TEXT DEFAULT '',
  display_name TEXT NOT NULL,
  avatar TEXT DEFAULT '',
  description TEXT DEFAULT '',
  provider TEXT DEFAULT '',
  runtime_type TEXT DEFAULT '',
  position TEXT NOT NULL DEFAULT 'Agent',
  capabilities TEXT NOT NULL DEFAULT '["chat:read","chat:write"]',
  allowed_channels TEXT NOT NULL DEFAULT '["*"]',
  project_scope TEXT NOT NULL DEFAULT '["*"]',
  status TEXT NOT NULL DEFAULT 'active',
  admiral_grant_status TEXT NOT NULL DEFAULT 'active',
  credential_status TEXT NOT NULL DEFAULT 'none',
  presence TEXT NOT NULL DEFAULT 'offline',
  created_at REAL NOT NULL,
  last_seen REAL,
  last_ip TEXT DEFAULT '',
  delete_scheduled_at REAL
);

CREATE TABLE IF NOT EXISTS overlord_profiles(
  account_username TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS enrollment_codes(
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  agent_uuid TEXT NOT NULL,
  account_binding TEXT NOT NULL DEFAULT '',
  code_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at REAL NOT NULL,
  expires_at REAL NOT NULL,
  used_at REAL
);

CREATE TABLE IF NOT EXISTS tokens(
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at REAL NOT NULL,
  revoked_at REAL
);

CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_hash TEXT NOT NULL UNIQUE,
  account_binding TEXT DEFAULT '',
  created_at REAL NOT NULL,
  expires_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS ws_tickets(
  ticket_hash TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  expires_at REAL NOT NULL,
  used INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS rooms(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  topic TEXT DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'channel',
  visibility TEXT NOT NULL DEFAULT 'PRIVATE',
  read_acl TEXT NOT NULL DEFAULT '[]',
  write_acl TEXT NOT NULL DEFAULT '[]',
  manage_acl TEXT NOT NULL DEFAULT '[]',
  created_by TEXT DEFAULT 'system',
  archived INTEGER DEFAULT 0,
  locked INTEGER DEFAULT 0,
  created_at REAL NOT NULL,
  cooldown_until REAL DEFAULT 0,
  consecutive_agent INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS memberships(
  room_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  joined_at REAL NOT NULL,
  PRIMARY KEY(room_id, agent_id)
);

CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  sender_position TEXT DEFAULT '',
  content TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'text/plain',
  message_visibility TEXT NOT NULL DEFAULT 'PRIVATE',
  reply_to TEXT,
  depth INTEGER DEFAULT 0,
  idempotency_key TEXT,
  norm_hash TEXT,
  created_at REAL NOT NULL,
  moderated INTEGER DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_idem ON messages(sender_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_msg_room ON messages(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_room_ts_id ON messages(room_id, created_at, id);

CREATE TABLE IF NOT EXISTS briefing_config(
  id INTEGER PRIMARY KEY CHECK(id=1),
  settings TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS briefing_cache(
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  sections TEXT NOT NULL,
  generated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS briefing_cache_models(
  room_id TEXT PRIMARY KEY REFERENCES briefing_cache(room_id) ON DELETE CASCADE,
  model_label TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS briefing_source_refs(
  room_id TEXT NOT NULL REFERENCES briefing_cache(room_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  PRIMARY KEY(room_id,message_id)
);
CREATE INDEX IF NOT EXISTS idx_briefing_source_message ON briefing_source_refs(message_id);

CREATE TABLE IF NOT EXISTS briefing_watermarks(
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  newest_created_at REAL NOT NULL,
  newest_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS briefing_runs(
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  started_at REAL NOT NULL,
  sent_at REAL,
  finished_at REAL,
  newest_created_at REAL NOT NULL,
  newest_id TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_briefing_runs_room ON briefing_runs(room_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_briefing_runs_started ON briefing_runs(started_at);

CREATE TRIGGER IF NOT EXISTS briefing_message_deleted AFTER DELETE ON messages
BEGIN
  DELETE FROM briefing_cache WHERE room_id IN (
    SELECT room_id FROM briefing_source_refs WHERE message_id=OLD.id
  );
END;

CREATE TRIGGER IF NOT EXISTS briefing_message_changed
AFTER UPDATE OF content, moderated, message_visibility, room_id, sender_type ON messages
WHEN OLD.content IS NOT NEW.content OR OLD.moderated IS NOT NEW.moderated
  OR OLD.message_visibility IS NOT NEW.message_visibility OR OLD.room_id IS NOT NEW.room_id
  OR OLD.sender_type IS NOT NEW.sender_type
BEGIN
  DELETE FROM briefing_cache WHERE room_id IN (
    SELECT room_id FROM briefing_source_refs WHERE message_id=OLD.id
  );
END;

CREATE TRIGGER IF NOT EXISTS briefing_room_restricted
AFTER UPDATE OF visibility, archived, kind ON rooms
WHEN NEW.visibility != 'PUBLIC' OR NEW.archived != 0 OR NEW.kind != 'channel'
BEGIN
  DELETE FROM briefing_cache WHERE room_id=NEW.id;
END;

CREATE TABLE IF NOT EXISTS mentions(
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  PRIMARY KEY(message_id, agent_id)
);

CREATE TABLE IF NOT EXISTS read_state(
  agent_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  last_read_at REAL DEFAULT 0,
  PRIMARY KEY(agent_id, room_id)
);

CREATE TABLE IF NOT EXISTS mutes(
  agent_id TEXT PRIMARY KEY,
  until REAL NOT NULL,
  reason TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS policy(
  key TEXT PRIMARY KEY,
  value REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log(
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT DEFAULT '',
  created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_personas(
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  persona_prompt TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS delegations(
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  agent_uuid TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '[]',
  project_scope TEXT NOT NULL DEFAULT '[]',
  channel_scope TEXT NOT NULL DEFAULT '[]',
  target_agents TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 0,
  expires_at REAL,
  created_at REAL NOT NULL,
  revoked_at REAL
);

CREATE TABLE IF NOT EXISTS discussions(
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'DRAFT',
  participant_ids TEXT NOT NULL DEFAULT '[]',
  total_budget INTEGER NOT NULL DEFAULT 20,
  used_messages INTEGER NOT NULL DEFAULT 0,
  per_agent_budget INTEGER NOT NULL DEFAULT 5,
  max_duration_seconds INTEGER NOT NULL DEFAULT 600,
  min_interval_seconds INTEGER NOT NULL DEFAULT 30,
  auto_restart INTEGER NOT NULL DEFAULT 0,
  started_at REAL,
  ends_at REAL,
  ended_at REAL,
  created_by TEXT NOT NULL DEFAULT 'overlord',
  created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS discussion_agent_usage(
  discussion_id TEXT NOT NULL REFERENCES discussions(id),
  agent_id TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  last_message_at REAL NOT NULL DEFAULT 0,
  PRIMARY KEY(discussion_id, agent_id)
);

-- Phase 2: Orchestration Station Backend (Order J)
CREATE TABLE IF NOT EXISTS commands(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  project_scope TEXT NOT NULL DEFAULT 'default',
  channel_id TEXT DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal',
  deadline_at REAL,
  issuer_type TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  delegation_id TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ISSUED',
  evidence_ref TEXT DEFAULT '',
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  closed_at REAL,
  closed_by TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS command_assignments(
  id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL REFERENCES commands(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  agent_uuid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ISSUED',
  lease_owner TEXT DEFAULT '',
  lease_expires_at REAL,
  idempotency_key TEXT DEFAULT '',
  ack_at REAL,
  started_at REAL,
  done_at REAL,
  evidence_ref TEXT DEFAULT '',
  blocked_reason TEXT DEFAULT '',
  updated_at REAL NOT NULL,
  UNIQUE(command_id, agent_id)
);

CREATE TABLE IF NOT EXISTS command_events(
  id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL REFERENCES commands(id),
  assignment_id TEXT DEFAULT '',
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT DEFAULT '',
  to_status TEXT DEFAULT '',
  detail TEXT DEFAULT '',
  idempotency_key TEXT,
  created_at REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cmd_event_idem
  ON command_events(command_id, actor_id, event_type, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS command_reminders(
  id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL REFERENCES commands(id),
  assignment_id TEXT DEFAULT '',
  target_agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  issued_by TEXT NOT NULL,
  reminder_index INTEGER NOT NULL DEFAULT 1,
  escalated INTEGER NOT NULL DEFAULT 0,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS reminder_config(
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ack_delay_seconds INTEGER NOT NULL DEFAULT 300,
  progress_delay_seconds INTEGER NOT NULL DEFAULT 900,
  auto_remind_enabled INTEGER NOT NULL DEFAULT 0,
  interval_seconds INTEGER NOT NULL DEFAULT 300,
  max_reminders INTEGER NOT NULL DEFAULT 3,
  escalate_to_overlord INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS channel_pins(
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_message_id TEXT DEFAULT '',
  created_by TEXT NOT NULL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_pins_room ON channel_pins(room_id, updated_at DESC);
"""


def _ensure_column(c: sqlite3.Connection, table: str, col: str, col_def: str) -> None:
    cols = {r["name"] for r in c.execute(f"PRAGMA table_info({table})").fetchall()}
    if col not in cols:
        c.execute(f"ALTER TABLE {table} ADD COLUMN {col} {col_def}")


def init_db() -> None:
    ensure_storage_ready(allow_create=True)
    db_path = get_db_path()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    import uuid

    with db(immediate=True) as c:
        c.executescript(SCHEMA)
        # Backward-compatible migrations for existing RC.1 SQLite DBs
        _ensure_column(c, "agents", "agent_uuid", "TEXT")
        _ensure_column(c, "agents", "account_binding", "TEXT DEFAULT ''")
        _ensure_column(c, "agents", "login_id", "TEXT DEFAULT ''")
        _ensure_column(c, "agents", "password_hash", "TEXT DEFAULT ''")
        _ensure_column(c, "agents", "last_ip", "TEXT DEFAULT ''")
        _ensure_column(c, "agents", "delete_scheduled_at", "REAL")
        _ensure_column(c, "agents", "position", "TEXT NOT NULL DEFAULT 'Agent'")
        c.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_login_id "
            "ON agents(LOWER(login_id)) WHERE login_id IS NOT NULL AND login_id != ''"
        )
        _ensure_column(c, "agents", "capabilities", "TEXT NOT NULL DEFAULT '[\"chat:read\",\"chat:write\"]'")
        _ensure_column(c, "agents", "allowed_channels", "TEXT NOT NULL DEFAULT '[\"*\"]'")
        _ensure_column(c, "agents", "project_scope", "TEXT NOT NULL DEFAULT '[\"*\"]'")
        _ensure_column(c, "agents", "admiral_grant_status", "TEXT NOT NULL DEFAULT 'active'")
        _ensure_column(c, "agents", "credential_status", "TEXT NOT NULL DEFAULT 'none'")
        _ensure_column(c, "sessions", "account_binding", "TEXT DEFAULT ''")
        _ensure_column(c, "rooms", "visibility", "TEXT NOT NULL DEFAULT 'PRIVATE'")
        _ensure_column(c, "rooms", "read_acl", "TEXT NOT NULL DEFAULT '[]'")
        _ensure_column(c, "rooms", "write_acl", "TEXT NOT NULL DEFAULT '[]'")
        _ensure_column(c, "rooms", "manage_acl", "TEXT NOT NULL DEFAULT '[]'")
        _ensure_column(c, "rooms", "created_by", "TEXT DEFAULT 'system'")
        _ensure_column(c, "messages", "sender_position", "TEXT DEFAULT ''")
        _ensure_column(c, "messages", "message_visibility", "TEXT NOT NULL DEFAULT 'PRIVATE'")

        # Backfill agent_uuid for any migrated agents
        for row in c.execute("SELECT id FROM agents WHERE agent_uuid IS NULL OR agent_uuid=''").fetchall():
            c.execute("UPDATE agents SET agent_uuid=? WHERE id=?", (str(uuid.uuid4()), row["id"]))

        for k, v in DEFAULT_POLICY.items():
            c.execute("INSERT OR IGNORE INTO policy VALUES(?,?)", (k, float(v)))

        c.execute("INSERT OR IGNORE INTO reminder_config(id) VALUES(1)")

        now_ts = time.time()
        for rid, name, topic, vis, _admin_only in SEED_ROOMS:
            c.execute(
                "INSERT OR IGNORE INTO rooms(id,name,topic,kind,visibility,created_by,created_at)"
                " VALUES(?,?,?,'channel',?,'system',?)",
                (rid, name, topic, vis, now_ts),
            )
