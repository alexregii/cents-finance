# Currency options for Cents

No decision has been made. Cents has [one EUR ledger](architecture.md#boundaries).
Changing the interface language leaves amounts in euros. Two decimal places
alone do not establish support for another currency.

## Options under study

- **A. Convert for display only.** Show an estimate alongside the original
  EUR amount, with its currency and rate information. Searches, balances,
  reports, budgets, exports and backups would keep using EUR. Decide which
  views need estimates, the rate source and reference time, how to handle
  missing or stale rates and whether to round each line or the total.
  Keep amounts and account details out of any rate requests.
- **B. Set a single currency for a new ledger.** The owner could choose EUR
  or one other two-decimal currency at creation. Demand would guide which
  currency to offer. The choice would be permanent for all accounts and entries.
  Existing ledgers and backups stay in EUR. Never relabel entries or convert
  balances. This option needs no exchange rate.
  Decide how to store the choice before the first balance, expose it to clients
  and distinguish legacy EUR data from incomplete records in new formats.

**Out of scope.** Holding accounts in different currencies in one ledger
would require rules for exchanges, fees and combined totals. Currencies
with other decimal scales also need separate study.

## Where the current code assumes euros or cents

- **Entry and search.** [Setup](../backend-rust/src/server/auth_routes.rs)
  validates `opening_balance` and [transaction commands](../backend-rust/src/transaction_commands.rs)
  validate `amount` with `django_money_field`. It allows up to 14 digits
  overall and at most two decimal places.
  [`transactionToInput`](../frontend-react/src/features/transactions/transactionModel.ts)
  formats entries and splits with `toFixed(2)`.
  [`AmountSearch::parse`](../backend-rust/src/transaction_queries.rs) accepts a trailing €.
- **Storage and reads.** The [schema](../backend-rust/migrations/django-5.2.15-latest-schema.json) has no
  currency on `ledger_account`, `ledger_transaction` or `ledger_budget`.
  The [ledger](../backend-rust/src/ledger.rs) computes in `Cents` (`i128`).
  `format_cents` writes two decimal places. [Movement reads](../backend-rust/src/ledger/transactions.rs)
  cast SQLite decimals to text for `SqlCents` and `cents_from_sqlite_text`.
  [`total_balance`](../backend-rust/src/ledger/balances.rs) sums active accounts
  in one unit. `money_json` returns a number in major units without a code.
- **Display and privacy.** [`euroNumberFormat` and `euroSuffix`](../frontend-react/src/format.ts)
  specify euros. The `currency` helper formats a value without converting it.
  [`TransactionAmount`](../frontend-react/src/ui/finance/TransactionAmount.tsx)
  masks both the amount and its accessible label in privacy mode.
  [Charts](../frontend-react/src/features/statistics/charts/chartPresentation.ts)
  mask amounts and axis labels separately.
- **CSV.** [`CsvReader::rows`](../backend-rust/csv-import/src/reader.rs)
  accepts only EUR or € in a recognized currency column. The column is optional.
  [`parse_amount`](../backend-rust/csv-import/src/lib.rs) accepts € and returns
  signed cents. Detected templates flag fees without deducting them again.
  [Duplicate checks](../backend-rust/src/server/review/csv.rs) use a
  [fingerprint](../backend-rust/src/transaction_fingerprint.rs) with a two-decimal amount.
- **Banking.** [`authorized_accounts` and `relink_accounts`](../backend-rust/bank-sync/src/connections.rs)
  restrict linking and renewal to EUR. [`booked_amount`](../backend-rust/bank-sync/src/sync/import/identity.rs)
  rejects a currency mismatch and [`select_balance`](../backend-rust/bank-sync/src/sync.rs)
  skips mismatched balances. [Bank review](../backend-rust/src/server/review/bank.rs)
  and [`bank_daily_reconciliation`](../backend-rust/src/ledger/balances.rs) check EUR.
- **Transfers and fees.** [`create_transfer`](../backend-rust/src/transaction_services.rs)
  stores the same amount on both legs. `signed_amount` gives them opposite signs.
  [`validate_entry`](../backend-rust/src/server/review/bank/transfers.rs)
  requires EUR on both bank rows. `bank_transfer_fee` checks the gross debit
  limit. A confirmed difference between debit and credit is a separate expense.
- **Reports.** The ledger allocates split refunds by largest remainder in
  `proportional_parts`. [`statistics_period_summary`](../backend-rust/src/statistics.rs)
  returns numeric totals. [Monthly aggregates](../backend-rust/src/financial_read_models.rs)
  store two-decimal strings in JSON. [`build_preview`](../backend-rust/src/monthly_close.rs)
  includes the report in the monthly close digest.
- **Budgets and forecasts.** [`budget_limit`](../backend-rust/src/budgets.rs)
  requires at least one cent. [`budget_progress`](../backend-rust/src/dashboard_metrics.rs)
  compares spending in cents and uses `round_div_even` for projected percentages.
  The [calendar](../backend-rust/src/planning/calendar.rs) reports EUR.
  [Liquidity](../backend-rust/src/planning/liquidity.rs) checks EUR balances.
  [`LiquidityForecast`](../frontend-react/src/shared/model/planning.ts) requires `currency: "EUR"`.
- **Exports.** [Excel](../backend-rust/excel/src/lib.rs) uses `cents_to_number`
  to divide by 100 for numeric cells without a currency code.
  [MCP](../integrations/mcp/cents_mcp.py) labels `monthly_summary` values as `EUR cents`.
  [Portable v6](../backend-rust/portable/src/lib.rs) writes two-decimal transaction
  strings without a ledger currency. Its [importer](../backend-rust/portable/src/import.rs)
  checks precision in `money` and requires an empty destination.
- **Recovery.** [`write_archive`](../backend-rust/backup/src/lib.rs) packages a
  SQLite snapshot and media. [`verify_restore_database`](../backend-rust/src/main.rs)
  checks integrity, required tables and columns, references and attachments.
  Currency and total comparisons need separate checks.

## Before changing financial behavior

Open a [discussion](../CONTRIBUTING.md) first. Use synthetic records and
extend the [ledger checks](ledger-verification.md) for the option under study.

1. **For A**, change language and test missing rates and rounding ties. Hide
   both amounts together, including tooltips and screen reader labels. Switch
   estimates on and off and confirm that EUR records and totals never change.
2. **For B**, decide how to confirm CSV files without a currency and how to
   version exports. Reject mismatches before posting. Explain any EUR-only
   bank limitation before connection. Keep unsupported integrations disabled.
3. Check balances, budgets, reports and saved closes cent by cent. Include
   a split refund and the [`bank_ledger` fixture](../backend-rust/src/server/review.rs).
   A 3.13 debit and 3.03 credit should move 3.03 between accounts. Only the
   confirmed 0.10 fee reduces the combined balance. Replay overlapping CSV
   and bank imports and verify that no entry or fee appears twice.
4. Check Excel values and units. Repeat the comparisons after portable import
   and full restore. Confirm that legacy data still reads as EUR and that a
   new ledger retains its currency. Reject unknown units before writing data.
5. Follow [backup and recovery](operations.md#backup-and-recovery) with the key
   stored separately. Test in isolation. For [rollback](operations.md#updates),
   use the old image with its pre-change snapshot in a fresh volume. Preserve
   later writes separately. Never open a non-EUR ledger with a EUR-only build.
