#!/bin/sh
# AgentPlace R1.0 — Production Rollback Script (Order B & Order 17)
# Rolls back ONLY AgentPlace release symlink and optional DB backup.
# Dry-run by default; set AGENTPLACE_DEPLOY_CONFIRMED=1 to execute.
set -eu

OPT_ROOT="${AGENTPLACE_OPT_ROOT:-/opt/hd2lab-agentplace}"
DATA_DIR="${AGENTPLACE_DATA_DIR:-/mnt/hd2data/server-hq/agentplace}"
SERVICE_NAME="${AGENTPLACE_SERVICE_NAME:-hd2lab-agentplace.service}"
HEALTH_URL="${AGENTPLACE_HEALTH_URL:-http://127.0.0.1:8792/healthz}"
TARGET_RELEASE="${1:-}"
RESTORE_DB="${2:-}"

if [ -z "${TARGET_RELEASE}" ] && [ -f "${OPT_ROOT}/PREVIOUS_RELEASE" ]; then
  TARGET_RELEASE="$(cat "${OPT_ROOT}/PREVIOUS_RELEASE")"
fi

echo "[rollback] target_release=${TARGET_RELEASE:-<none>} restore_db=${RESTORE_DB:-<none>}"

if [ "${AGENTPLACE_DEPLOY_CONFIRMED:-0}" != "1" ]; then
  echo "DRY-RUN: would stop ${SERVICE_NAME}, switch ${OPT_ROOT}/current -> ${TARGET_RELEASE:-<previous>},"
  echo "         optionally restore DB backup, start ${SERVICE_NAME}, and smoke ${HEALTH_URL}."
  echo "Set AGENTPLACE_DEPLOY_CONFIRMED=1 to execute."
  exit 0
fi

if [ -z "${TARGET_RELEASE}" ] || [ ! -d "${TARGET_RELEASE}" ]; then
  echo "ERROR: Valid target release directory required." >&2
  exit 1
fi

systemctl stop "${SERVICE_NAME}"

if [ -n "${RESTORE_DB}" ]; then
  if [ ! -f "${RESTORE_DB}" ]; then
    echo "ERROR: DB backup file not found: ${RESTORE_DB}" >&2
    exit 1
  fi
  TS="$(date -u +%Y%m%dT%H%M%SZ)"
  if [ -f "${DATA_DIR}/agentplace.db" ]; then
    cp -a "${DATA_DIR}/agentplace.db" "${DATA_DIR}/backups/pre-rollback-${TS}.db"
  fi
  rm -f "${DATA_DIR}/agentplace.db-wal" "${DATA_DIR}/agentplace.db-shm"
  cp -a "${RESTORE_DB}" "${DATA_DIR}/agentplace.db"
fi

ln -sfn "${TARGET_RELEASE}" "${OPT_ROOT}/current.tmp"
mv -Tf "${OPT_ROOT}/current.tmp" "${OPT_ROOT}/current"

systemctl start "${SERVICE_NAME}"
sleep 2
curl -fsS "${HEALTH_URL}" | grep -q '"status":"ok"'
echo "[rollback] SUCCESS restored=${TARGET_RELEASE}"
