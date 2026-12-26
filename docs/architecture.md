# How Cents works

One Rust server serves the React app and same-origin API. SQLite stores
accounts, categories, movements, plans, review queues, users and sessions.
The container runs as UID 10001. [The entrypoint](../backend-rust/runtime/entrypoint.sh)
checks the volumes, encrypts existing data offline and migrates the database
before starting the HTTP server and
[workers](../backend-rust/runtime/worker.sh). If one exits, the supervisor
stops its siblings so the restart policy can recover the whole service.

## Follow an expense

1. A React feature prepares display values and commands. The
   [client](../frontend-react/src/shared/api/client.ts) adds the session cookie
   and CSRF token for writes.
2. The [router](../backend-rust/src/server/routing.rs) selects the method and
   the server enforces authentication, CSRF and body limits.
3. [Transaction commands](../backend-rust/src/transaction_commands.rs) validate
   money and relationships. Ledger writes invalidate derived monthly totals.
4. The read-model worker refreshes dirty periods. Paired transfers change
   balances on both accounts while remaining neutral in cash-flow reports.
   Reconciliation records a difference without manufacturing a balancing entry.

## Manual writes

The browser opens each editor with a new UUID. It sends this
`idempotency_key` for authenticated `POST /api/transactions/`,
`POST /api/transfers/` and `PATCH /api/transactions/{id}/`. For a patch,
read `edit_revision` with `Prefer: include="actions"` on the transaction
list and send it as `expected_revision`. Keep both values from the original
editor until the request succeeds or the draft is discarded.

[The receipt](../backend-rust/src/ledger/write_receipt.rs) and ledger changes
commit together in SQLite. A receipt records a request fingerprint, the entry
IDs and whether a bill reopened. The fingerprint includes the owner, operation,
target, fields and attachment. Repeating the same request returns the current
active rows without repeating the write. A receipt can acknowledge an edit
even if its own commit made the original revision stale. Receipts stay in
the ledger through restarts and full backups. A financial reset clears them.

A conflicting request returns HTTP 409. `write_stale` includes the current
entry for comparison. `write_archived` means the entry is no longer available,
`write_reused` means the same key was used with different data and
`write_upgrade` requires a current client. The draft stays in the open editor
in memory. Check the ledger before starting over after a lost response.

## Boundaries

The web app caches the current shell and its static views. During an update
with open tabs it retains one previous build for lazy-loaded assets. Only
the tab that requests activation may reload automatically. A pending save or
unsaved draft blocks the action. Recording and reviewing transactions
requires the server. Never store financial API responses in the service worker.
Development and production builds share one entry point. Developer tools and
the historical Python implementation stay outside the application image.
Legacy table names and migration snapshots remain
for data compatibility. The standalone image disables the old staff web console
and the host-dependent restore queue. The operator CLI remains available.

The application uses a euro ledger. The owner chooses an IANA time zone during
registration. Ledgers without a stored preference default to `Europe/Madrid`.
The setup transaction adds an initial catalog only when the catalog is empty.
The interface language does not convert currency or change stored amounts.
The legacy classifier is absent. Rules and manual review work without it.

## Identity and storage

- [Native indexes](../backend-rust/migrations/src/native.rs) are versioned
  separately from the historical migration records. The category expression
  indexes store [the same key](../backend-rust/storage/src/category.rs)
  used by CSV imports and category edits. Whitespace is collapsed, text is
  lowercased and normalized to NFC. Changing these rules requires a new
  function version and a rebuild. Open databases through `cents_storage`
  to register the function before writing or checking integrity.
- [Storage](../backend-rust/storage/src/main.rs) checks the source files before
  converting an old ledger. The key stays in a separate volume. An interrupted
  upgrade uses the same key and marker on retry. [Recovery](operations.md#backup-and-recovery)
  requires the original key.
- [Sessions](../backend-rust/src/server/session.rs) and [passkeys](../backend-rust/src/server/passkeys.rs)
  share the owner's password binding. A transparent upgrade of the same password
  preserves valid passkeys. A password reset invalidates existing credentials.
- The [MCP adapter](../integrations/mcp/README.md) runs on the client machine.
  Its [server endpoint](../backend-rust/src/server/mcp.rs) exports a fixed set
  of monthly aggregates. Live grants expire and are lost on process restart.
- [Bank setup](banking.md) uses the owner's own provider application. Keys
  generated by the wizard stay on the server. An operator-supplied key takes
  precedence. Demo data lives on a separate temporary filesystem.

## Hosted tour

The [tour gateway](../deploy/demo/README.md) runs only on the public demo.
It serves a disposable ledger through a read-only HTTP allowlist. It has no
connection to a personal installation. The regular local demo permits edits
and resets when its container restarts.
