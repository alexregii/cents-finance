# Shared environment for the web process and scheduled workers.
CDPATH= cd -- "${APP_BASE_DIR:-.}"
APP_BASE_DIR=$(pwd)
DATABASE_PATH=${DATABASE_PATH:-"$APP_BASE_DIR/data/db.sqlite3"}
MEDIA_ROOT=${MEDIA_ROOT:-"$APP_BASE_DIR/data/media"}
BACKUP_DESTINATION=${BACKUP_DESTINATION:-"$APP_BASE_DIR/backups"}
SCHEDULER_DIR="$APP_BASE_DIR/data/scheduler"
export APP_BASE_DIR DATABASE_PATH MEDIA_ROOT BACKUP_DESTINATION
