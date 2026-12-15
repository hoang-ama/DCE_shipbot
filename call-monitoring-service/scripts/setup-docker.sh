#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p runtime secrets/ssh data logs
if [[ ! -f .env ]]; then
  cp .env.example .env
  echo 'Created .env (settings); edit PBX settings before deploying.'
fi
if [[ ! -f runtime/service.env ]]; then
  cp runtime/service.env.example runtime/service.env
  echo 'Created runtime/service.env (secrets + OA/template); set real credentials.'
fi
chmod 600 .env runtime/service.env
# Preserve any old runtime/pbx.env for manual review, but do not load it.
echo 'Configuration: .env (settings) + runtime/service.env (secrets).'
