# Security policy

Report a vulnerability through [GitHub private reporting](https://github.com/alexregii/cents-finance/security/advisories/new).
If the form is unavailable, ask the maintainer for a private channel without disclosing details.
Keep reports out of issues, discussions and pull requests.

Include the version or image digest, platform, expected behaviour, impact and
a minimal reproduction with synthetic records. Never share real statements,
credentials, session cookies, keys, callback URLs with query strings, logs,
database files, backups or screenshots of a live ledger.

Only the latest stable version receives security fixes. There is no guaranteed
response time. Coordinate disclosure with the maintainer.

## Trust boundary

Cents is for a single owner. All authenticated users share one ledger.
Complete setup on loopback before enabling a proxy. Restrict network access,
use HTTPS on other devices and keep the data volume private. A backup includes
password hashes and financial information. Use encrypted storage and keep
a separate off-host copy. The demo credentials are public.

Standalone sessions expire after 12 hours by default. Choosing **Keep me signed in**
at password or passkey login sets a persistent cookie and a fixed 30-day server
expiry. Use this only on a trusted device. Anyone with access to that browser
profile may be able to open your ledger until you sign out or the session expires.
Use **Sign out** on shared devices. Choose a long, unique password with a password manager.
The minimum of eight characters is a compatibility floor. A passkey can replace the password at sign-in. Browsers can restore session cookies after
a restart. Explicitly authorised MCP clients can read monthly totals without a
browser session until their grant expires or is revoked.

Financial API responses are cached in memory in the active tab. Preferences,
saved search filters and rule drafts can still be stored on the device.
Signing out clears session filters and drafts.

## Storage and passkeys

Standalone Docker builds use SQLCipher for the ledger and AES-256-GCM for
attachments and bank credentials created by the wizard. The storage key is
generated independently of the login password. Anyone who controls Docker or
the running host can access both volumes. Protect the host, separate the key
from backups and follow the [recovery procedure](docs/operations.md#backup-and-recovery).
ZIP metadata, paths, scheduler state and the session signing secret remain
visible in the data volume. Downloaded Excel files and portable exports contain
readable financial data. Operator-provided bank secrets remain the operator's
responsibility.

Passkeys require user verification on a device and a matching site. A passkey
can sign in without the password. Adding or removing one requires the current
password. Removing a passkey signs out other browser sessions. Changing the password invalidates existing passkeys and sessions.
Restoring an older snapshot can also restore old credentials. After a restore
rotate the password before exposing the service, then enroll your devices again.
