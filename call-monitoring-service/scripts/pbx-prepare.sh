#!/usr/bin/env bash
set -Eeuo pipefail

# ==========================================================
# 1. Kiểm tra cấu hình
# ==========================================================

: "${PBX_SSH_HOST:?Missing PBX_SSH_HOST in  .env}"
: "${PBX_SSH_USER:?Missing PBX_SSH_USER in  .env}"
: "${PBX_SSH_PORT:?Missing PBX_SSH_PORT in  .env}"

key=/ssh/id_asterisk
known_hosts=/ssh/known_hosts

[[ -s "$key" && -s "$known_hosts" ]] || {
    echo '[PBX] SSH key/known_hosts missing.' >&2
    exit 1
}

ssh_opts=(
    -i "$key"
    -p "$PBX_SSH_PORT"
    -o IdentitiesOnly=yes
    -o BatchMode=yes
    -o StrictHostKeyChecking=yes
    -o UserKnownHostsFile="$known_hosts"
    -o ConnectTimeout=10
    -o HostKeyAlgorithms=+ssh-rsa
    -o PubkeyAcceptedAlgorithms=+ssh-rsa
)

target="${PBX_SSH_USER}@${PBX_SSH_HOST}"

# ==========================================================
# 2. Cấu hình timeout
# ==========================================================

RESTART_TIMEOUT=300
READINESS_TIMEOUT=120

# SSH command với timeout riêng
remote() {
    timeout -k 2s 15s \
        ssh -n -T "${ssh_opts[@]}" "$target" "$@"
}

# ==========================================================
# 3. Restart Asterisk nếu được bật
# ==========================================================

if [[ "${PBX_RESTART_ON_UP:-false}" == 'true' ]]; then

    echo '[PBX] Checking active channel count before restart...'

    counts="$(remote 'asterisk -rx "core show channels count"')" || {
        echo '[PBX] Could not inspect active channels. Refusing restart.' >&2
        exit 1
    }

    active="$(
        printf '%s\n' "$counts" |
        awk '$2=="active" && $3=="channels" {print $1; exit}'
    )"

    [[ "$active" =~ ^[0-9]+$ ]] || {
        echo '[PBX] Unknown active channel count. Refusing restart.' >&2
        exit 1
    }

    echo "[PBX] Active channels: $active"

    # Không restart nếu đang có cuộc gọi thực tế,
    # trừ khi được cho phép rõ ràng.
    if (( active > 0 )) &&
       [[ "${PBX_ALLOW_ACTIVE_CHANNELS:-false}" != 'true' ]]; then

        echo '[PBX] REFUSED: Asterisk still has active channels.' >&2
        exit 1
    fi

    if (( active > 0 )); then
        echo '[PBX] WARNING: Restart may interrupt active customer calls.' >&2
    fi

    # ======================================================
    # 4. Restart với timeout 5 phút
    # ======================================================

    echo "[PBX] Running fwconsole restart (max ${RESTART_TIMEOUT}s)..."

    rc=0

    timeout -k 10s "${RESTART_TIMEOUT}s" \
        ssh -n -T "${ssh_opts[@]}" "$target" \
        'fwconsole restart' || rc=$?

    if (( rc == 0 )); then

        echo '[PBX] Restart command completed.'

    elif (( rc == 124 )); then

        echo '[PBX] WARNING: Restart command timed out after 300s.'
        echo '[PBX] Checking actual Asterisk state...'

    else

        echo "[PBX] WARNING: Restart command returned $rc."
        echo '[PBX] Checking actual Asterisk state...'

    fi

else

    echo '[PBX] Restart disabled. Checking existing Asterisk instance.'

fi

# ==========================================================
# 5. Kiểm tra Asterisk sẵn sàng
# ==========================================================

echo '[PBX] Waiting for Asterisk CLI...'

deadline=$((SECONDS + READINESS_TIMEOUT))

while (( SECONDS < deadline )); do

    if remote 'asterisk -rx "core show version" >/dev/null 2>&1' \
        >/dev/null 2>&1; then

        echo '[PBX] Asterisk CLI ready.'
        echo '[PBX] Preparation completed successfully.'

        exit 0
    fi

    echo '[PBX] Asterisk not ready. Retrying in 2 seconds...'

    sleep 2

done

# ==========================================================
# 6. Không xác minh được Asterisk
# ==========================================================

echo '[PBX] ERROR: Asterisk did not become ready.' >&2

exit 1