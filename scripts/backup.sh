#!/bin/sh
# Backup AgentPlace SQLite DB (online, WAL-safe). Usage: backup.sh <db> <dest-dir>
set -eu
DB="${1:?db path}"; DEST="${2:?dest dir}"; mkdir -p "$DEST"
STAMP=$(date +%Y%m%d-%H%M%S)
python3 - "$DB" "$DEST/agentplace-$STAMP.db" <<'PY'
import sqlite3, sys
src = sqlite3.connect(sys.argv[1]); dst = sqlite3.connect(sys.argv[2])
src.backup(dst); dst.close(); src.close()
PY
echo "$DEST/agentplace-$STAMP.db"
