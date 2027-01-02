# Changes

## 0.2.0 · 2027-01-02

- On desktop, keep the list in view while inspecting an account, switch
  between spending reports without losing your place and return to the
  same alert or payment after checking its transactions.
- Check the period and category basis above each report. Monthly tables
  identify the selected month and link back to the chart.
- Review a transfer before discarding changes. Closing the batch actions
  panel keeps the selected transactions. Review shows the number of entries
  without warnings when the full count is available.
- Use the keyboard to move between calendar days, chart points and
  settings sections. Enlarged text fits more controls on small screens.

- Plan opens on the monthly calendar. Tap the forecast margin for its
  breakdown or the payment total for the full list. Select a payment to
  skip one occurrence, edit its rule or pause it. Choose a day to start a
  transaction or recurring entry. Payments use the same illustrations
  as Transactions. Budgets, savings goals, forecasts,
  recurring rules and subscriptions each have a separate section.
- Download a fresh backup with encrypted ledger and attachment contents from
  Settings. Keep the original key separately and [restore into a new installation](docs/operations.md#recover-a-downloaded-backup).

- Choose where each new bank account goes before its first download.
  A matching bank name can no longer link an existing account automatically.
- Repeat a manual expense from Transactions. Adjust its split down to the
  last cent and save the copy without changing the original.
- Map statement columns in Review. Check all rows and compare opening and
  closing balances before creating a CSV batch.
- Check bank attempts, movement dates and balance freshness separately.
  The dashboard links to the affected account near a recurring due date.

- Keep ambiguous CSV categories in Review until you choose a match or skip
  the row. Existing names, IDs and past transactions stay in place.
- Preserve reconciliation and close times in portable archives. Check the
  original balance difference, close documents and backup schema before use.
- Reduce work on the dashboard and on transaction lists with refunds. See
  the [index compatibility notes](docs/operations.md#cents-v1-indexes)
  before switching images.

- Choose French or German alongside English and Spanish at first use or
  later. Changing the interface language preserves saved names and amounts.
- Resume sign-in after cancelling a passkey prompt. Reopen bank setup with
  the same certificate and see which accounts were linked or skipped and
  whether the first sync was queued.
- Preview three European CSV layouts before creating a batch. Keep the
  manual profile option and flag an uncertain upload before trying again.
- Review a category suggested by a saved rule. Accept it for one pending
  expense and undo it immediately or from the history in Settings.
- Use the ledger date for new entries and transfers while travelling.
- Keep split refunds attached to their original parts. Follow a category
  link to see its share or a family link to see the total.
- Recalculate merchant statistics after full refunds. Saved monthly closes
  retain the figures they had when created.
- Preserve edited splits when reopening CSV and bank imports. Process bank
  selections in batches of up to 500 and report partial results.
- Keep each manual backup when several are requested in one second.
- Count only subscriptions awaiting review and link to their matching charges.

- Retire UI Lab and its separate development and test commands. Local builds
  now use the same Cents entry point as the application image.
- Retry an interrupted manual save without duplicating an expense, attachment
  or transfer. A conflicting edit keeps the draft open for review.
- Reopen a recurring bill if an edited payment no longer matches it. Preserve
  the existing annual reserve lock and flag older mismatches in the audit.
- Check linked attachments before publishing a backup and during recovery.
- Move the mobile update action into More. Open tabs keep their drafts when
  another tab updates. Desktop users can still update from the sidebar.
- Keep separate bank purchases distinct when retrying a sync and verify
  that a transaction was saved before marking an import complete.
- Restore only the amount used from an annual reserve when reopening a
  payment. If the restored balance would exceed the limit, leave the
  payment and the reserve untouched.
- Use the latest correction for each statement date in liquidity forecasts.
  Flag a discrepancy if a backdated entry changes a reconciled balance.
  Only use bank closing balances from days already complete at observation.
  Overdue bills from paused rules no longer block a forecast. An invalid
  transfer date prevents an unreliable projection.
- Check the saved monthly report and its retry key before confirming a close.
- Count only the amount above the purchase price as income when refunds span
  several months. Statistics, linked transactions and monthly close previews
  now agree when you open the last month on its own.
- Rebuild complete months when recalculating a date range. Existing saved
  closes and transaction amounts are preserved.

## 0.1.0 · 2026-12-23

First public release of Cents by Alejandro Regidor Orellana.

- Add Cents to your phone’s home screen. Record expenses, check recent activity
  and explore your spending over a [private HTTPS connection](deploy/README.md#from-your-phone).
- Install one Linux container on AMD64 or ARM64. Choose the [server installer](deploy/README.md),
  Docker Compose, a NAS template or the [offline package](docs/operations.md#offline-installation).
- Set up the owner, time zone and optional first account on a phone or desktop.
  English and Spanish installations include ten editable starter categories.
- Track euro balances, paired transfers, refunds, splits, budgets, recurring
  payments and savings. Trace reports back to transactions and reconcile accounts.
- Import CSV statements with duplicate review or register your own
  [Enable Banking application](docs/banking.md#optional-enable-banking).
  Choose an enabled country and search for your bank. Cents requests the maximum
  consent period for that bank on connection and renewal. Only EUR accounts are linked.
- Enter decimal amounts with a comma or a point, including on mobile keyboards.
- Sign in directly with a discoverable passkey. On a private device, you can
  stay signed in for 30 days with either a password or a passkey.
- Use automatic storage encryption. Create daily and
  monthly backups and [test recovery](docs/operations.md#backup-and-recovery).
- Give an [MCP client](integrations/mcp/README.md) read-only monthly totals
  through a saved report or an expiring grant.

**Upgrading from an earlier installation** requires a separate key volume.
Stop writers, snapshot existing data and follow the [upgrade guide](docs/operations.md#updates).
Do not delete the original snapshot until the encrypted copy passes recovery checks.

See [release verification and known limits](docs/audit-0.1.0.md).
