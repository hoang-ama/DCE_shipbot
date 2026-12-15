#!/usr/bin/env bash
# Linux/Ubuntu single-instance lock. flock kernel lock is automatically released on crash.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p data logs
exec flock -n -F -E 75 data/.call-monitor.lock node src/server.js
