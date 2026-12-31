# Operating Cents

Cents uses one shared ledger. Keep it on a trusted network. Complete the first
account setup on the Docker host before connecting a reverse proxy. From a
remote workstation you can forward the loopback port over SSH.

```sh
ssh -N -L 8080:127.0.0.1:8080 your-server
```

Open [localhost](http://localhost:8080) on the workstation. The app creates
an encrypted SQLite ledger and signing secret on `/app/state`. It generates an
independent storage key on `/app/keys`. Keep the Compose project name stable
so upgrades use the same volumes. The default names are
`cents-finance` for personal data and `cents-finance-demo` for the disposable
demo. They have separate networks. For other instances use a unique `-p`
project and host port. Use the same project flag on every backup and upgrade.
Never run two instances against a single volume.

## Configuration

The [Compose file](../compose.yml) accepts `CENTS_IMAGE` and `CENTS_PORT`
on the host. Pass application variables through the app service's
`environment` section. A Compose override can hold site-specific settings.

| Variable | Purpose |
| --- | --- |
| APP_ALLOWED_HOSTS | Comma-separated hostnames without schemes or ports. Localhost and 127.0.0.1 are also allowed. |
| APP_ORIGIN | Exact browser origin, including scheme and any non-default port. |
| APP_SECURE_COOKIES | Set to true for HTTPS. With an HTTPS origin this is the default. |
| APP_SECRET_KEY | Optional external signing key of at least 32 characters. Keep it stable across restarts. |
| APP_SETUP_ENABLED | Defaults to loopback in Compose. Set to false after creating the owner. |
| APP_INTERNAL_WORKERS | Set to false only if you operate the backup, bank and read-model workers separately. |
| APP_PORT | Port inside the container. Change the mapping as well if overriding 8080. |

The loopback setup mode is for the default 127.0.0.1 port publication only.
It checks the Host, Origin and proxy headers. Docker rewrites the peer IP,
so a client with direct network access can forge local headers. Never bind
an unclaimed installation to a public port. Avoid sharing the container
network with untrusted services. For a direct docker run, use
`-p 127.0.0.1:8080:8080 -e APP_SETUP_ENABLED=loopback` and mount both persistent volumes with
`-v cents:/app/state -v cents_keys:/app/keys`.

### Remote first registration

The default installation uses loopback or an SSH tunnel. For a deliberate
remote first registration, `APP_SETUP_ENABLED=true`
also requires the HTTPS proxy below, secure cookies and a private installation
code. This changes previous deployments that used true alone. The code only
works while the database is unclaimed.

Generate a random code outside the checkout and mount it as a read-only file
accessible only to the server user (UID 10001). Set `APP_SETUP_TOKEN_FILE` to
the mounted path inside the container. Use 32–128 printable ASCII characters
without spaces. One example is 32 random bytes encoded in hex. Transfer the
code privately and enter it on the final screen. Never include it in a URL,
image or Compose file. After registration, set `APP_SETUP_ENABLED=false`,
remove the code and mount and recreate the container. Keep the service on
a trusted network throughout setup.

## HTTPS and phones

For private access over Wi-Fi or mobile data, follow the Tailscale Serve
guide in [English](../deploy/README.md#from-your-phone) or
[Spanish](../deploy/README.es.md#desde-el-móvil). Keep the Docker port
on `127.0.0.1` and use the full HTTPS address on your phone.

For a host-based Caddy proxy, create a local `compose.override.yml` alongside
the standard Compose file after initial setup.

```yaml
services:
  app:
    environment:
      APP_ALLOWED_HOSTS: money.example.org
      APP_ORIGIN: https://money.example.org
      APP_SECURE_COOKIES: "true"
      APP_SETUP_ENABLED: "false"
```

```caddyfile
money.example.org {
    reverse_proxy 127.0.0.1:8080
}
```

Replace the example hostname and apply the override with `docker compose up -d`.
Use a certificate trusted by your phone. With Nginx pass the original Host and
set X-Forwarded-Proto to the connection scheme. With Traefik use a private
Docker network and the app's internal port. For a private VPN, use its HTTPS
hostname as the origin and restrict access to your devices. Configure the
proxy to omit callback query strings from logs and rate-limit login requests.
The app needs the origin root, including /api/, /sw.js and /manifest.webmanifest.

To reset an owner password from the Docker host, use an interactive terminal.

```sh
docker compose exec app backend-rust-server changepassword USERNAME --database /app/state/data/db.sqlite3
```

## Passkeys

Use **Settings → Security** on a supported device
at `http://localhost` or the HTTPS origin configured above. For remote use, set
`APP_ORIGIN` to the exact URL and forward the original Host and a single
`X-Forwarded-Proto: https` header. IP addresses and the demo are unsupported.
Register a device with your password. Select **Sign in with passkey** with both
fields empty, then confirm with your device. If an older security key does not
appear, enter your username and press the passkey button again. Keep your
password for recovery. A different domain requires fresh enrollment.

On a private device, **Keep me signed in for 30 days** works with either login
method. The 30 days start at sign-in and do not renew on use. Without this option,
the cookie lasts for the browser session and the server expires it after 12 hours.
Signing out invalidates the session immediately.

## Backup and recovery

**Keep both persistent volumes.**
The first startup creates `/app/keys/storage.key` (64 random bytes, mode 0600)
in `cents_keys`. Losing this file means losing access to the ledger, even with
your password. Keep an offline copy in a separate protected location. The
server uses the mounted key to run scheduled jobs while you are signed out.
Check the image and Compose file together.

Before upgrading a plaintext installation, stop all writers, snapshot the old
volume and provide enough space for a second copy of the database. Start the new
image with both mounts. The initializer converts the database, attachments,
local bank credentials and existing ZIPs before serving requests. Legacy ZIPs
become `.zip.cents` files outside normal retention. Move any over 256 MiB to
secure offline storage before upgrading. Media must fit in 32 MiB including
34 bytes of encryption overhead. Move symbolic links, special files and any
conflicting `.zip.cents` files out of the source tree. Make a separate copy
of external banking credentials. Keep the originals private and do
not assume deleted data has been securely erased. If startup fails, preserve
both volumes, fix the cause and retry with the same key. Restore the original
snapshot separately for rollback.

To recover an older sealed ZIP into a private directory on encrypted storage,
use `umask 077` and run
`docker compose exec -T app cents-storage unseal-legacy /app/state/backups/manual/NAME.zip.cents > legacy.zip`.
It produces the original plaintext archive. Recover it as a legacy installation
in isolation and run the upgrade. Current ZIPs contain an encrypted database
and encrypted attachment contents. Their filenames and manifest remain visible.

The persistent volume at `/app/state` holds `data/db.sqlite3`, `data/media`,
`data/.secret_key`, scheduler state and backups. Daily backups include the
database and attachments. New archives are marked `encrypted: true` in the manifest.
Scheduled archives keep up to 14 daily and 12 monthly
copies. A ZIP excludes the signing secret and bank configuration files. The database
itself can contain provider access records, personal data and active sessions. Full volume snapshots include the wizard-generated private key under `/app/state/banking`.
Protect these separately. Never expose the volume or its backups over HTTP.

When building a backup, Cents reads each attachment referenced by the
database snapshot from the finished ZIP, including files on archived
transactions. A missing, unreadable or damaged encrypted attachment stops
publication before older copies are rotated. Keep the last complete backup.
Check the media mount, file permissions and key. Recover missing files from
a known good snapshot in isolation before retrying. The restore check also
reads referenced files. For legacy plaintext files this checks readability
and length. It cannot prove the contents match a lost original.

Before changing versions create an offline snapshot. Use a private, empty
destination on encrypted storage. The archive contains credentials and balances.

```sh
set -eC
umask 077
mkdir -m 700 snapshot
# Use a new directory on a separate, mounted, encrypted medium for the key.
test -d /mnt/private-key-store
docker compose exec -T app cat /app/keys/storage.key > /mnt/private-key-store/storage.key
test "$(wc -c < /mnt/private-key-store/storage.key)" -eq 64
docker compose exec app backup-rust --kind manual
docker compose stop app
trap 'docker compose start app' EXIT
docker compose cp app:/app/state/. snapshot/
docker compose start app
trap - EXIT
```

Copy the snapshot off the host. Test recovery into a **new Compose project**
with the same version and an unused port. Do not copy a live SQLite file.
Use the base file alone to avoid enabling bank sync or a proxy from an override.

```sh
set -e
test -s snapshot/data/db.sqlite3
test "$(wc -c < /mnt/private-key-store/storage.key)" -eq 64
export CENTS_PORT=18080 APP_INTERNAL_WORKERS=false APP_SETUP_ENABLED=false
docker compose -p cents-recovery -f compose.yml run -T --rm --no-deps app \
  sh -ec 'umask 077; test ! -e /app/keys/storage.key; cat > /app/keys/storage.key; test "$(wc -c < /app/keys/storage.key)" -eq 64' < /mnt/private-key-store/storage.key
tar -C snapshot -cf - . | docker compose -p cents-recovery -f compose.yml run -T --rm --no-deps app \
  sh -ec 'cd /app/state && test -z "$(ls -A)" && tar --no-same-owner -xf -'
docker compose -p cents-recovery -f compose.yml run --rm --no-deps app backend-rust verify_restore_database
docker compose -p cents-recovery -f compose.yml run --rm --no-deps app \
  audit_finances --database /app/state/data/db.sqlite3 --all-history --fail-on-drift
docker compose -p cents-recovery -f compose.yml up -d --wait
```

The extraction runs as the application user and requires an empty volume.
If any step fails, stop and investigate before continuing. Use only a trusted
snapshot. Visit http://localhost:18080 in a separate browser profile to avoid
sharing cookies with the original instance. Keep the workers off during checks.
Check the owner login, balances, latest transaction date and an attachment.
Change the password before reopening access to invalidate restored sessions and passkeys.
The current verifier checks the migration history, optional tables when
present, the ledger time zone, receipts, passkey records, attachments and
financial fields. It compares each reconciliation with the two balances
recorded on that date. A later change in the account balance is fine. For
databases predating ledger migration 0027, restore on a compatible version
first and test the upgrade on a separate copy.

Keep the original until the restored copy passes. To recover a manual or daily
ZIP, extract a trusted archive on an isolated host, check manifest.json and
place db.sqlite3 and media under an empty snapshot/data directory. If the archive contains no attachments, run
`mkdir -p snapshot/data/media`. Recover the storage key from the original
key volume. Recover `.secret_key` separately or let Cents generate a new signing
secret on startup. A new signing secret invalidates existing browser sessions
and passkeys. Never mix old WAL files into a restore. Copy the bank configuration
from a full snapshot or reconnect using your provider account.

When done, stop the test with
`docker compose -p cents-recovery -f compose.yml down`. This retains a second
copy of the ledger. Secure it like the original. Close that shell to clear the
test environment variables.

### Recover a downloaded backup

On an encrypted personal installation, sign in and open **Settings → Data and
backups → Download encrypted backup**. Choose where to save the ZIP. Each
download creates a fresh snapshot and checks it before sending it. It does
not add to or rotate the server's backups. **Save on server** still makes a
local copy. Excel and portable exports contain readable data.

The database and attachment contents are encrypted. The ZIP directory and
manifest, including filenames and dates, are visible. The download must fit
the restore limits (2 GiB and 10,000 entries) and the device needs room for
the file. Keep a previous working copy until you have tested its replacement.

**Save the original key separately before you lose access to the server.**
Run this once in the original installation directory, on a private device
or filesystem. Store the resulting file offline, away from the ZIP. The
owner password cannot replace this key. Never send it to a website.

```sh
(
  set -eC
  umask 077
  docker compose exec -T app cat /app/keys/storage.key > storage.key
  test "$(wc -c < storage.key)" -eq 64
)
```

For a recovery or rehearsal, use a **new project** on a trusted host with the
unmodified public Compose file for the image that made the download. Use an
unused port, an unused project name and empty volumes. Older releases without
the two recovery commands require the manual procedure above. Use a shell
that supports binary input redirection. Substitute your own file paths.

```sh
(
  set -eu
  export CENTS_PORT=18080 APP_INTERNAL_WORKERS=false APP_SETUP_ENABLED=false
  recover() { docker compose -p cents-recovery -f compose.yml "$@"; }
  recover run --rm -T --no-deps app restore-key < /mnt/private/storage.key
  recover run --rm -T --no-deps app restore-backup < /mnt/backups/cents.zip
  recover run --rm -T --no-deps app audit_finances \
    --database /app/state/data/db.sqlite3 --all-history --fail-on-drift
  recover up -d --wait
)
```

Stop on any error. The commands refuse to replace a key or restore over
existing data. If you picked the wrong key, start with another unused project.
Keep the original volumes and backup intact. In a separate browser profile,
open http://localhost:18080, sign in with the password in use at backup time
and check balances, the latest movement and a receipt. A new signing secret
invalidates old sessions and passkeys. Change the password before reopening
access. Reconnect banking separately. Leave workers disabled during a test.

## Updates

The installer pins an exact container image. If you downloaded an earlier
copy of `v0.1.0`, compare the full `image` line with the current
[Compose file](../compose.yml). Pulling with the older file keeps that
build. Fetch a fresh file and follow the snapshot and update steps below.

If you ran an older, single-volume version, use the [plaintext migration
steps](#backup-and-recovery) first. Do not update the image without mounting
`cents_keys:/app/keys`. Inspect the resolved mounts with `docker compose config`
locally, keeping any secrets out of support requests.

Record the current image digest with `docker compose images` and
`docker image inspect`. Review the [changes](../CHANGELOG.md). After the
offline snapshot, download the new Compose file from the desired release.
Review the differences before replacing your existing file. Preserve the project
name, volume mapping, overrides and any external keys. Run
`docker compose pull && docker compose up -d --wait`. The release file pins
the image by digest. For a source build, use the same project name, file
paths and environment as the original installation. The contributor example
uses separate development volumes.
Check `docker compose ps` and the ledger. For rollback, pair the old image with the
pre-upgrade snapshot in a fresh volume. Never downgrade a migrated database
in place. Avoid `docker compose down -v` on any installation you want to keep.

Finish pending edits before upgrading. Open editors keep drafts in memory
only. Copy any unsaved text before reloading. On a phone running v0.1.0,
tap the floating **Update** button when it appears. In newer clients use
**More → Update app**. On desktop use the sidebar. Closing all app tabs
also lets a waiting update activate.

### Builds after v0.1.0

These steps apply to builds that include the [unreleased changes](../CHANGELOG.md).
The v0.1.0 image lacks the write receipt checks, the recurring link counter
and the legacy aggregate command below. With a newer server an older client
receives `write_upgrade` when saving without the required key or revision.

The payment checks apply to future edits. An earlier payment keeps its
original account and direction if only the date is corrected within the
seven-day window. To review earlier payments and links to skipped or
pending occurrences, check `recurring_links_to_review` in the output of
`audit_finances --database /app/state/data/db.sqlite3 --all-history`.
A rule may have changed since payment. This count is advisory and does
not change payments or monthly closes.

The container queues older monthly statistics for recalculation on startup.
Live reports use the corrected refund history immediately. Calculation version 3
also excludes fully refunded purchases from merchant counts and active
months. The worker rebuilds
whole months in batches. A saved monthly close keeps its original figures and
can appear out of date if its new preview differs. Review the difference before
creating a corrected version.

If you bypass the container entrypoint, run
`backend-rust rebuild_financial_read_model --invalidate-legacy` after migrations
using the same database and key settings as the app. It is safe to repeat.
With internal workers disabled, run `/app/worker.sh financial-read-model --once`
for each batch of up to 24 pending months until none remain.

### Cents v1 indexes

In development builds with `cents_v1_*` indexes, check for overlapping
category paths and anonymous dashboard records with the read-only command
below. It reports counts and works on the previous schema after migration
0027. Use the new binary and the ledger's own key.

```sh
docker compose exec -T app ledger-sqlite-migrations --inventory /app/state/data/db.sqlite3
```

Startup adds two transaction indexes and one index on bank account, booking
date and status. It covers the last downloaded entry and pending counts.
Backups without it remain valid. Builds that already support the v1 category
indexes can keep the bank activity index on rollback.

Startup skips a uniqueness constraint when historical records conflict.
Category checks also account for a possible merge reversal. Review
duplicates in Settings before merging.
The upgrade keeps every original ID, movement and close. A later startup
can install a skipped index after conflicts are resolved.

Images from before the v1 category indexes cannot maintain them. To return
to one of those builds while keeping newer entries, stop writes and take a
fresh offline snapshot. Rehearse on an **isolated copy** with the new
image, no workers and no open database connections. One transaction
removes only the recognized v1 indexes and an empty category choice table.

```sh
docker compose -p cents-recovery -f compose.yml run --rm --no-deps app \
  ledger-sqlite-migrations --drop-cents-v1-indexes /app/state/data/db.sqlite3
```

If a CSV choice is outstanding, return to the current app, choose a
category or skip the row, and take a fresh snapshot. Never force the
removal. Before switching traffic, verify the copy on the target version
with `verify_restore_database` and `audit_finances` as above. Check
the new entries and attachments. Keep the original and its key available.
The command cannot reverse other migrations.

## Offline installation

On a connected computer, download `compose.yml`, `SHA256SUMS` and the archive
for the server's Linux architecture from the [release](https://github.com/alexregii/cents-finance/releases/tag/v0.1.0).
Transfer them to an empty directory on the Docker host. Set the archive once for the target host.

```sh
set -e
case "$(uname -m)" in
  x86_64|amd64) archive=cents-linux-amd64.tar.gz ;;
  aarch64|arm64) archive=cents-linux-arm64.tar.gz ;;
  *) echo "Unsupported CPU" >&2; exit 1 ;;
esac
sha256sum --ignore-missing -c SHA256SUMS
grep -Fq "$(sha256sum "$archive")" SHA256SUMS
grep -Fq "$(sha256sum compose.yml)" SHA256SUMS
docker load -i "$archive"
printf 'CENTS_IMAGE=cents-finance:v0.1.0\n' > .env
docker compose up -d --pull never --wait
```

Open [localhost:8080](http://localhost:8080) or forward that port over SSH.
Checksums detect corrupted downloads. Obtain the checksum list from a trusted
source. Update the local image override when installing a newer version.
