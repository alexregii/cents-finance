#!/bin/sh
set -eu

usage() {
    echo "Uso: worker.sh backup|bank-sync|financial-read-model [--once]"
}

mode=${1:-}
case "$mode" in
    backup) delay=0; interval=3600 ;;
    bank-sync) delay=30; interval=60 ;;
    financial-read-model) delay=30; interval=30 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
esac
shift
once=0
case "$#" in
    0) ;;
    1) if [ "$1" = "--once" ]; then once=1; else usage >&2; exit 2; fi ;;
    *) usage >&2; exit 2 ;;
esac

runtime_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$runtime_dir/config.sh"

child=
terminate() {
    if [ -n "$child" ]; then
        kill -TERM "$child" 2>/dev/null || true
        wait "$child" 2>/dev/null || true
    fi
    exit 0
}
trap terminate TERM INT

run_child() {
    "$@" &
    child=$!
    status=0
    wait "$child" || status=$?
    child=
    return "$status"
}

mark() {
    marker=$1
    value=$2
    temporary="$marker.$$.tmp"
    if printf '%s\n' "$value" > "$temporary" && mv -f -- "$temporary" "$marker"; then
        return 0
    fi
    rm -f -- "$temporary"
    return 1
}

backup_tick() {
    stamp="$SCHEDULER_DIR/backup-daily.stamp"
    failure="$SCHEDULER_DIR/backup-last-failure.stamp"
    heartbeat="$SCHEDULER_DIR/backup-worker-heartbeat"
    day=$(TZ="$TIME_ZONE" date +%F)
    last=$(cat "$stamp" 2>/dev/null || true)
    result=0
    if [ "$day" != "$last" ]; then
        if run_child backup-rust --destination "$BACKUP_DESTINATION" --kind scheduled && mark "$stamp" "$day"; then
            rm -f -- "$failure" || result=1
        else
            result=1
            mark "$failure" "$(date +%s)" || echo "No se pudo registrar el fallo de la copia programada." >&2
            echo "La copia programada falló para $day. El siguiente intento será en una hora." >&2
        fi
    fi
    if ! mark "$heartbeat" "$(date +%s)"; then
        result=1
        echo "No se pudo actualizar el heartbeat de copias." >&2
    fi
    return "$result"
}

bank_tick() {
    stamp="$SCHEDULER_DIR/bank-sync-daily.stamp"
    slot=$(bank-sync sync-slot)
    last=$(cat "$stamp" 2>/dev/null || true)
    result=0
    if [ "$slot" != "$last" ]; then
        if run_child bank-sync sync-banks "$DATABASE_PATH"; then
            mark "$stamp" "$slot" || result=1
        else
            result=1
        fi
    fi
    run_child bank-sync process-bank-sync "$DATABASE_PATH" --limit 1 || result=1
    return "$result"
}

tick() {
    TIME_ZONE=$(backend-rust ledger_timezone) || return 1
    export TIME_ZONE
    case "$mode" in
        backup) backup_tick ;;
        bank-sync) bank_tick ;;
        financial-read-model) run_child backend-rust rebuild_financial_read_model --dirty --limit 24 ;;
    esac
}

case "$mode" in
    backup|bank-sync) mkdir -p "$SCHEDULER_DIR" ;;
esac
if [ "$once" -eq 1 ]; then
    tick
    exit 0
fi

if [ "$delay" -ne 0 ]; then
    run_child sleep "$delay"
fi
while true; do
    tick || echo "El ciclo de $mode terminó con error." >&2
    run_child sleep "$interval"
done
