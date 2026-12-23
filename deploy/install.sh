#!/bin/sh
# Install on a fresh Docker server from a computer with OpenSSH.
set -eu
case ${1:-} in
  ""|-*|*[!a-zA-Z0-9._@-]*) echo "Usage: sh install.sh user@server (or an SSH alias)" >&2; exit 2 ;;
esac
port=${CENTS_PORT:-8080}
case "$port" in
  ""|0*|*[!0-9]*) echo "Use a port between 1024 and 65535." >&2; exit 2 ;;
esac
if ! [ "$port" -ge 1024 ] || ! [ "$port" -le 65535 ]; then
  echo "Use a port between 1024 and 65535." >&2
  exit 2
fi
ssh -T "$1" "sh -s -- $port" <<'REMOTE'
set -eu
umask 077
cd "$HOME"
docker compose version
docker info >/dev/null
command -v curl >/dev/null
command -v sha256sum >/dev/null
projects=$(docker ps -aq --filter label=com.docker.compose.project=cents-finance)
volumes=$(docker volume ls -q --filter name='^cents-finance_cents(_keys)?$')
if [ -n "$projects$volumes" ] || [ -e cents-finance ]; then
  echo "Existing Cents directory, container or volume. Stopping without changes." >&2
  exit 1
fi
mkdir cents-finance
cd cents-finance
curl -fsSL --proto '=https' --proto-redir '=https' -o compose.yml https://github.com/alexregii/cents-finance/releases/download/v0.1.0/compose.yml
echo '8f71856c2ce5fd3a1820c86540c16d863a03b193c9a8ee4e2468cd89e55ce591  compose.yml' | sha256sum -c -
printf 'CENTS_PORT=%s\n' "$1" > .env
unset CENTS_IMAGE APP_SETUP_ENABLED APP_INTERNAL_WORKERS
CENTS_PORT="$1" docker compose -p cents-finance -f compose.yml up -d --wait --wait-timeout 120
REMOTE
echo "Cents is running. Open http://localhost:$port and create the owner."
echo "Keep this terminal open. Ctrl+C closes the tunnel and leaves Cents running."
echo "Reconnect with: ssh -N -L 127.0.0.1:$port:127.0.0.1:$port $1"
exec ssh -o ExitOnForwardFailure=yes -N -L "127.0.0.1:$port:127.0.0.1:$port" "$1"
