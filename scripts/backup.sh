#!/bin/sh
# AgentPlace WAL-safe online SQLite backup with 1.5x free-space preflight (Order L)
set -eu

DB_FILE="${AGENTPLACE_DB:-/mnt/hd2data/server-hq/agentplace/agentplace.db}"
BACKUP_DIR="${1:-$(dirname "${DB_FILE}")/backups}"

if [ ! -f "${DB_FILE}" ]; then
  echo "ERROR: DB file not found: ${DB_FILE}" >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"

python3 - "${DB_FILE}" "${BACKUP_DIR}" <<'PY'
import os, shutil, sqlite3, sys, time
from pathlib import Path

db_file = Path(sys.argv[1])
backup_dir = Path(sys.argv[2])
wal_file = Path(str(db_file) + "-wal")
db_size = db_file.stat().st_size
wal_size = wal_file.stat().st_size if wal_file.exists() else 0
required = int((db_size + wal_size) * 1.5) + 1024 * 1024
free = shutil.disk_usage(str(backup_dir)).free

if free < required:
    print(f"ERROR: Insufficient free space for backup (free={free}, required={required})", file=sys.stderr)
    sys.exit(2)

ts = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
tmp_out = backup_dir / f".agentplace-{ts}.db.tmp"
final_out = backup_dir / f"agentplace-{ts}.db"

src = sqlite3.connect(str(db_file), timeout=10)
dst = sqlite3.connect(str(tmp_out))
try:
    src.backup(dst)
    chk = dst.execute("PRAGMA integrity_check").fetchone()[0]
    if chk != "ok":
        raise RuntimeError(f"Backup integrity_check failed: {chk}")
finally:
    dst.close()
    src.close()

os.replace(tmp_out, final_out)
os.chmod(final_out, 0o600)
print(f"OK: {final_out} ({final_out.stat().st_size} bytes)")
PY
