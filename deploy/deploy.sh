#!/bin/sh
# AgentPlace R1.0 — Production Deploy Script (Order B & Order M)
# Dry-run by default; set AGENTPLACE_DEPLOY_CONFIRMED=1 after Overlord approval.
set -eu

RELEASE_ID="${AGENTPLACE_RELEASE_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
SRC_DIR="${AGENTPLACE_SRC_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
OPT_ROOT="${AGENTPLACE_OPT_ROOT:-/opt/hd2lab-agentplace}"
DATA_DIR="${AGENTPLACE_DATA_DIR:-/mnt/hd2data/server-hq/agentplace}"
MOUNT_PATH="${AGENTPLACE_REQUIRE_MOUNT_PATH:-/mnt/hd2data}"
SERVICE_NAME="${AGENTPLACE_SERVICE_NAME:-hd2lab-agentplace.service}"
SERVICE_USER="${AGENTPLACE_SERVICE_USER:-hd2lab-agentplace}"
HEALTH_URL="${AGENTPLACE_HEALTH_URL:-http://127.0.0.1:8792/healthz}"

echo "[deploy] release=${RELEASE_ID} src=${SRC_DIR} opt=${OPT_ROOT} data=${DATA_DIR}"

if [ "${AGENTPLACE_DEPLOY_CONFIRMED:-0}" != "1" ]; then
  echo "DRY-RUN: would validate mount ${MOUNT_PATH}, backup DB, install ${OPT_ROOT}/releases/${RELEASE_ID},"
  echo "         build frontend (VITE_BASE_PATH=/agentplace/), switch ${OPT_ROOT}/current symlink,"
  echo "         verify nginx -t, restart ${SERVICE_NAME}, and smoke ${HEALTH_URL}."
  echo "Set AGENTPLACE_DEPLOY_CONFIRMED=1 after Overlord approval to execute."
  exit 0
fi

# 1. Verify external mount before touching anything (Order L)
if [ ! -d "${MOUNT_PATH}" ] || ! mountpoint -q "${MOUNT_PATH}"; then
  echo "ERROR: External storage mount ${MOUNT_PATH} is not mounted. Aborting deploy." >&2
  exit 1
fi
mkdir -p "${DATA_DIR}" "${DATA_DIR}/backups" "${OPT_ROOT}/releases"

# 2. Online DB backup if existing DB is present
if [ -f "${DATA_DIR}/agentplace.db" ]; then
  AGENTPLACE_DB="${DATA_DIR}/agentplace.db" "${SRC_DIR}/scripts/backup.sh" "${DATA_DIR}/backups"
fi

# 3. Stage immutable release directory
REL_DIR="${OPT_ROOT}/releases/${RELEASE_ID}"
mkdir -p "${REL_DIR}/backend"
cp -a "${SRC_DIR}/backend/." "${REL_DIR}/backend/"

# 4. Build frontend if static assets not already pre-built
if [ ! -f "${REL_DIR}/backend/static/index.html" ] && [ -d "${SRC_DIR}/frontend" ]; then
  (cd "${SRC_DIR}/frontend" && npm ci --silent && VITE_BASE_PATH=/agentplace/ npm run build)
  cp -a "${SRC_DIR}/backend/static" "${REL_DIR}/backend/static"
fi

# 5. Verify subpath assets in built index.html (Server-HQ AGENTS.md rule)
if ! grep -q '/agentplace/assets/' "${REL_DIR}/backend/static/index.html"; then
  echo "ERROR: Built index.html missing /agentplace/assets/ subpath. Aborting." >&2
  exit 1
fi

# 6. Prepare venv
if [ ! -d "${OPT_ROOT}/venv" ]; then
  python3 -m venv "${OPT_ROOT}/venv"
fi
"${OPT_ROOT}/venv/bin/pip" install -q -r "${REL_DIR}/backend/requirements.txt"

# 7. Record previous release for rollback & atomically switch current symlink
if [ -L "${OPT_ROOT}/current" ]; then
  readlink -f "${OPT_ROOT}/current" > "${OPT_ROOT}/PREVIOUS_RELEASE"
fi
ln -sfn "${REL_DIR}" "${OPT_ROOT}/current.tmp"
mv -Tf "${OPT_ROOT}/current.tmp" "${OPT_ROOT}/current"

# 8. Fix ownership on data dir (never recursive chmod across other services)
if id "${SERVICE_USER}" >/dev/null 2>&1; then
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}"
  chmod 700 "${DATA_DIR}"
fi

# 9. Validate Nginx and restart only AgentPlace
nginx -t
systemctl daemon-reload
systemctl restart "${SERVICE_NAME}"
systemctl reload nginx

# 10. Smoke health check
sleep 2
curl -fsS "${HEALTH_URL}" | grep -q '"status":"ok"'
echo "[deploy] SUCCESS release=${RELEASE_ID}"
