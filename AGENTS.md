# AGENTS.md — Fresh personal installation of Cents (v0.1.0)

Use this guide only when the user explicitly requests a fresh personal
installation. For development, follow [Contributing](CONTRIBUTING.md).

- Stop if Cents is already installed. Leave existing files, containers,
  volumes and ledgers intact. [Upgrades](docs/operations.md#updates) are
  a separate task.
- Keep Cents on `127.0.0.1`. Leave firewalls, routers, proxies, Tailscale
  and VPN settings alone.
- The user creates the owner in their browser. Never submit the setup form
  or call `/api/auth/setup/`. Keep passwords, SSH and storage keys, cookies
  and tokens out of chat and terminal output.

## Before you install

Confirm the target with the user if it is unclear. Use the user's computer
or their SSH server. An agent's temporary shell, CI runner or cloud sandbox
is unsuitable. Check the Docker context and host before making changes.

Choose **one** path, A or B, then verify.
Use a POSIX shell, `curl` and `sha256sum`. On macOS you can substitute
`shasum -a 256 -c -` for the local checksum checks. The Docker host needs
Linux containers (AMD64 or ARM64) and Compose v2.12+ with `up --wait`.
Check for an existing installation, including stopped stacks and detached
volumes. Stop on any collision, failed check or checksum mismatch.

Choose a free loopback port, normally `8080`. For SSH check both ends.
Use `ss -ltn` or `lsof` where available. If busy, export `CENTS_PORT` with a
free port between 1024 and 65535, such as `9080`, for all steps.

## A. On this computer

Use a writable parent directory outside the source checkout. Record its
absolute path. Run this block as a unit. It creates a new `cents-finance`
directory and verifies the official Compose file before starting Docker.

```sh
(
  set -eu
  umask 077
  port=${CENTS_PORT:-8080}
  case "$port" in 0*|*[!0-9]*) exit 2 ;; esac
  [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || exit 2
  docker info >/dev/null
  docker compose version
  projects=$(docker ps -aq --filter label=com.docker.compose.project=cents-finance)
  volumes=$(docker volume ls -q --filter name='^cents-finance_cents(_keys)?$')
  if [ -n "$projects$volumes" ] || [ -e cents-finance ] || [ -L cents-finance ]; then
    echo "Existing Cents installation or directory. Stopping without changes." >&2
    exit 1
  fi
  mkdir cents-finance
  cd cents-finance
  curl -q -fsSL --proto '=https' --proto-redir '=https' -o compose.yml \
    https://github.com/alexregii/cents-finance/releases/download/v0.1.0/compose.yml
  printf '%s  compose.yml\n' \
    '8f71856c2ce5fd3a1820c86540c16d863a03b193c9a8ee4e2468cd89e55ce591' | sha256sum -c -
  printf 'CENTS_PORT=%s\n' "$port" > .env
  unset COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES CENTS_IMAGE APP_SETUP_ENABLED APP_INTERNAL_WORKERS
  CENTS_PORT="$port" docker compose -p cents-finance -f compose.yml up -d --wait --wait-timeout 120
)
```

## B. On a server over SSH

Use the official installer from the user's laptop. Confirm an SSH destination
(`user@server` or a configured alias) and a working OpenSSH connection.
The remote account needs Docker without sudo, `curl` and `sha256sum`.
If SSH requests authentication, let the user handle it in their terminal.
Keep host key verification enabled.

Export `CENTS_SSH` with the confirmed destination. Run this in a dedicated
terminal. The installer checks for an existing project, volumes or directory,
verifies the remote Compose download and installs into `~/cents-finance`.

```sh
(
  set -eu
  umask 077
  : "${CENTS_SSH:?Set the SSH destination first}"
  dir=$(mktemp -d)
  trap 'rm -f "$dir/install.sh" && rmdir "$dir"' EXIT
  curl -q -fsSL --proto '=https' --proto-redir '=https' -o "$dir/install.sh" \
    https://github.com/alexregii/cents-finance/releases/download/v0.1.0/install.sh
  printf '%s  %s\n' \
    'ef224ab3a91e029f77f9f91e0c3cac30dd923fc0db880ae0b0d45a1ac9daaaa9' "$dir/install.sh" | sha256sum -c -
  CENTS_PORT="${CENTS_PORT:-8080}" sh "$dir/install.sh" "$CENTS_SSH"
)
```

The installer holds a foreground SSH tunnel open. Run the checks below in
another shell with the same port. If you cannot keep the tunnel open,
verify on the server over SSH and give the user the exact reconnect command.
Closing the tunnel leaves Cents running.

## Verify and hand back

Check both endpoints on the chosen loopback port. Keep shell tracing off.
The raw session body includes a CSRF token. Show only the check result.

```sh
(
  set +x
  set -eu
  base="http://127.0.0.1:${CENTS_PORT:-8080}"
  health=$(curl -q --noproxy '*' -fsS --max-time 10 "$base/health/")
  printf '%s' "$health" | grep -Fq '"status":"ok"'
  session=$(curl -q --noproxy '*' -fsS --max-time 10 "$base/api/auth/session/")
  for flag in '"setup_required":true' '"demo_mode":false' '"authenticated":false' '"required":true'; do
    printf '%s' "$session" | grep -Fq "$flag"
  done
  echo 'Cents is healthy and ready for owner setup.'
)
```

If a check fails, keep both volumes and report the failed step. Check
`docker compose ps` from the install directory. Do not retry by resetting
data, enabling remote signup or switching to the demo.

Give the user the installed version, host, directory, check result and
`http://localhost:<port>` for owner creation. For SSH include
`ssh -N -L 127.0.0.1:<port>:127.0.0.1:<port> user@server` with the actual
port and destination. Be clear about whether the tunnel is still open.

Remind them to [back up the ledger and key separately](docs/operations.md#backup-and-recovery).
After owner setup, offer the private phone guide in
[English](deploy/README.md#from-your-phone) or [Spanish](deploy/README.es.md#desde-el-móvil).
