#!/usr/bin/env bash
set -Eeuo pipefail
: "${PBX_SSH_HOST:?Missing PBX_SSH_HOST}"
: "${PBX_SSH_USER:?Missing PBX_SSH_USER}"
: "${PBX_SSH_PORT:?Missing PBX_SSH_PORT}"
[[ -s /ssh/id_asterisk && -s /ssh/known_hosts ]] || { echo '[TUNNEL] SSH key/known_hosts missing' >&2; exit 1; }
echo '[TUNNEL] Starting dedicated Docker SSH port forward to Asterisk AMI (5038)...'
exec ssh \
  -i /ssh/id_asterisk -p "$PBX_SSH_PORT" \
  -o IdentitiesOnly=yes -o BatchMode=yes \
  -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/ssh/known_hosts \
  -o HostKeyAlgorithms=+ssh-rsa -o PubkeyAcceptedAlgorithms=+ssh-rsa \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -N -L 0.0.0.0:5041:127.0.0.1:5038 \
  "${PBX_SSH_USER}@${PBX_SSH_HOST}"
