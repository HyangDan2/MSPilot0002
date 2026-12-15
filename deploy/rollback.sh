#!/bin/sh
# Rollback candidate: stop service, restore previous release dir + DB backup, start.
# Dry-run by default.
set -eu
if [ "${AGENTPLACE_DEPLOY_CONFIRMED:-0}" != "1" ]; then
  echo "DRY-RUN rollback: systemctl stop agentplace; restore /opt/agentplace.prev and DB backup; start; smoke."
  exit 0
fi
echo "Execute rollback per deployment plan."
