#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
[[ -s .env && -s runtime/service.env ]] || { echo 'Missing .env or runtime/service.env' >&2; exit 1; }
exec docker compose up -d --build --force-recreate "$@"
