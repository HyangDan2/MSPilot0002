#!/bin/sh
# Deploy candidate — REQUIRES Production Deployment Approval Gate sign-off.
# Dry-run by default; set AGENTPLACE_DEPLOY_CONFIRMED=1 only after PO approval.
set -eu
if [ "${AGENTPLACE_DEPLOY_CONFIRMED:-0}" != "1" ]; then
  echo "DRY-RUN: would install to /opt/agentplace, create venv, install systemd unit,"
  echo "add nginx location candidate, reload nginx, start service, smoke /healthz."
  echo "Set AGENTPLACE_DEPLOY_CONFIRMED=1 after PO approval to execute."
  exit 0
fi
echo "Execute deployment steps here per docs/ARCHITECTURE_AND_SECURITY.md (deployment plan)."
