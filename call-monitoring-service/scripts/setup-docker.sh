#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p runtime secrets/ssh data logs

missing=0
if [[ ! -s .env ]]; then
  echo 'Missing required settings file: call-monitoring-service/.env' >&2
  echo 'Create it from call-monitoring-service/.env.example and review the settings before deployment.' >&2
  missing=1
fi
if [[ ! -s runtime/service.env ]]; then
  echo 'Missing required configuration file: call-monitoring-service/runtime/service.env' >&2
  echo 'Create it from call-monitoring-service/runtime/service.env.example and fill credentials required by enabled features.' >&2
  missing=1
fi
if [[ "$missing" -ne 0 ]]; then
  echo 'No configuration files were created or overwritten.' >&2
  exit 1
fi
chmod 600 .env runtime/service.env
# Preserve any old runtime/pbx.env for manual review, but do not load it.
echo 'Configuration files are present: .env + runtime/service.env.'
