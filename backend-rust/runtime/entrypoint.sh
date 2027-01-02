#!/bin/bash
set -euo pipefail
umask 077
case "${1:-web}" in
    web|prepare) ;;
    restore-key|restore-backup)
        # Offline only. Never initialise a new key or run migrations before restoring.
        [[ $# == 1 && ${DEMO_MODE:-false} == false && ! -t 0 ]] || exit 2
        cd /app/state
        if [[ -n $(ls -A) ]]; then
            echo 'Recovery needs a new, empty data volume.' >&2
            exit 1
        fi
        if [[ $1 == restore-key ]]; then
            tmp=$(mktemp /app/keys/.restore.XXXXXXXX)
            trap 'rm -f "$tmp"' EXIT
            head -c 65 > "$tmp"
            [[ $(wc -c < "$tmp") == 64 ]] || { echo 'Expected a 64-byte storage.key.' >&2; exit 1; }
            ln -T "$tmp" /app/keys/storage.key
            exit 0
        fi
        export APP_BASE_DIR=/app/state CENTS_KEY_FILE=/app/keys/storage.key
        [[ -f $CENTS_KEY_FILE ]] || { echo 'Run restore-key first.' >&2; exit 1; }
        tmp=$(mktemp)
        trap 'rm -f "$tmp"' EXIT
        head -c 2147483649 > "$tmp"
        mkdir data
        if ! backend-rust-server restore_csv_pilot "$tmp"; then
            rmdir data
            exit 1
        fi
        exit 0
        ;;
    *) exec "$@" ;;
esac
export APP_BASE_DIR=/app/state
case "${DEMO_MODE:-false}" in
    true)
        # A demo must never open a mounted ledger or connect to a real bank.
        export APP_BASE_DIR="$(mktemp -d /tmp/cents-demo.XXXXXXXX)"
        export CENTS_KEY_FILE="$APP_BASE_DIR/storage.key"
        unset DATABASE_PATH MEDIA_ROOT BACKUP_DESTINATION APP_SECRET_KEY DJANGO_SECRET_KEY
        unset ENABLE_BANKING_RETURN_ORIGIN ENABLE_BANKING_APP_ID ENABLE_BANKING_PRIVATE_KEY_PATH ENABLE_BANKING_REDIRECT_URL
        export APP_INTERNAL_WORKERS=false APP_SETUP_ENABLED=false
        ;;
    false)
        # A persistent ledger with a disposable key would be lost on container replacement.
        if [[ ${CENTS_KEY_FILE:-} != /app/keys/storage.key ]] ||
           { grep -Eq '^[^ ]+ [^ ]+ [^ ]+ [^ ]+ /app/state(/[^ ]*)? ' /proc/self/mountinfo &&
             ! grep -E '^[^ ]+ [^ ]+ [^ ]+ [^ ]+ /app/keys(/storage.key)? ' /proc/self/mountinfo | grep -qvE ' - (tmpfs|ramfs|overlay) '; }; then
            echo 'Storage initialization failed. Mount a separate persistent /app/keys volume before upgrading.' >&2
            exit 1
        fi
        ;;
    *) echo 'DEMO_MODE must be true or false' >&2; exit 2 ;;
esac
case "${APP_INTERNAL_WORKERS:-true}" in
    true|false) ;;
    *) echo 'APP_INTERNAL_WORKERS must be true or false' >&2; exit 2 ;;
esac
. /app/config.sh
mkdir -p "$APP_BASE_DIR/data" "$MEDIA_ROOT" "$BACKUP_DESTINATION"
cents-storage
secret="$APP_BASE_DIR/data/.secret_key"
key=${APP_SECRET_KEY:-${DJANGO_SECRET_KEY:-}}
if [[ -z "$key" ]]; then
    if [[ ! -L "$secret" && ! -e "$secret" ]]; then
        tmp=$(mktemp "$secret.XXXXXXXX")
        trap 'rm -f "$tmp"' EXIT
        head -c 48 /dev/urandom | base64 > "$tmp"
        ln "$tmp" "$secret" || [[ -f "$secret" ]]
        rm "$tmp"
        trap - EXIT
    fi
    [[ -f "$secret" && ! -L "$secret" ]] || exit 1
    chmod 600 "$secret"
    key=$(cat "$secret")
fi
if (( ${#key} < 32 )); then echo 'APP_SECRET_KEY needs at least 32 characters' >&2; exit 1; fi
export DJANGO_SECRET_KEY="$key" DJANGO_DEBUG=0 DJANGO_REQUIRE_AUTH=1
export DJANGO_ALLOWED_HOSTS="localhost,127.0.0.1,${APP_ALLOWED_HOSTS:-${DJANGO_ALLOWED_HOSTS:-localhost}}"
export DJANGO_CSRF_TRUSTED_ORIGINS="${APP_ORIGIN:-${DJANGO_CSRF_TRUSTED_ORIGINS:-}}"
secure=0
if [[ "${DJANGO_CSRF_TRUSTED_ORIGINS,,}" == https://* ]]; then secure=1; fi
case "${APP_SECURE_COOKIES:-${DJANGO_SECURE_COOKIES:-$secure}}" in
    1|true) secure=1 ;;
    0|false) secure=0 ;;
    *) echo 'Invalid APP_SECURE_COOKIES' >&2; exit 2 ;;
esac
export DJANGO_SECURE_COOKIES="$secure" DJANGO_CSRF_COOKIE_SECURE="$secure"
ledger-sqlite-migrations "$DATABASE_PATH"
backend-rust rebuild_financial_read_model --invalidate-legacy
# Only the disposable demo needs the full fixture catalog. A personal
# ledger gets its own starter set once, in the owner creation transaction.
if [[ ${DEMO_MODE:-false} == true ]]; then
    backend-rust seed_defaults
    backend-rust seed_demo
fi
if [[ ${1:-web} == prepare ]]; then exit 0; fi

children=()
stop() {
    trap - TERM INT
    kill -TERM "${children[@]}" 2>/dev/null || true
    wait || true
}
trap 'stop; exit 0' TERM INT
backend-rust-server --host 0.0.0.0 --port "${APP_PORT:-8080}" --database "$DATABASE_PATH" &
children+=("$!")
if [[ ${APP_INTERNAL_WORKERS:-true} == true ]]; then
    for worker in backup financial-read-model bank-sync; do
        /app/worker.sh "$worker" &
        children+=("$!")
    done
fi
# A dead worker must be visible to the container restart policy.
wait -n || true
stop
exit 1
