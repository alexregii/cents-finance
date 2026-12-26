# Checking financial calculations

Use fictional records. The checks run locally without a Cents server, bank
connection or access to a personal ledger.

## Rust tests

From the repository root, run the ledger suite including the extended grids.

```sh
(cd backend-rust && cargo test --locked -p backend-rust --lib --test ledger -- --include-ignored)
```

[Refund tests](../backend-rust/tests/ledger/refund_invariants.rs) check two
successive refunds on a purchase split across three distinct categories.
The regular suite uses 1–6 cents per category. [CI](../.github/workflows/ci.yml)
also runs 1–12 cents, with each refund ranging from 1 cent to the purchase
price plus 1 cent. The larger grid covers 787,968 combinations including the
smaller grid. Separate cases exercise the transaction limit, repeated
positions and two 20-category purchases (equal and uneven amounts).

- Applied cents plus excess must equal the refund. Each refund draws from the
  remaining category amounts.
- For a part worth `p` out of `S` and an applied refund `T`, the test measures
  `error = paid * S - T * p`. When `S > 0` and part `i` precedes `j`,
  `-S < error[i] - error[j] <= S`. This checks largest remainders and gives
  the earlier part priority on a tie, independently of the production sort.
- Refunds of one purchase sort by booking date, then creation time, then ID.
  Missing creation times come first, followed by UTC instants and finally
  unparseable legacy values in text order. Mixing text and time comparisons
  within the same sort could give three refunds a circular ordering.

[Transfer tests](../backend-rust/tests/ledger/transaction_services.rs) start
two SQLite accounts at €100 each. They check account balances after creating
and archiving a pair, and unchanged rows and totals after rejection. A transfer
can overdraw an account in a ledger. Its two legs must cancel, even when the
banks book them on different days. A confirmed bank fee is a separate expense.

[Bank review tests](../backend-rust/src/server/review.rs) cover stale candidates,
partial links and fee confirmation. Both bank entries must be in EUR. The
gross debit must fit the limit before a fee is taken out. A malformed stored
pair cannot be linked and must not hide an unrelated valid suggestion.
A partial link checks the existing account and any recorded fee before
completing both entries. Retrying an accepted link must keep one fee.

## Saving, editing and recovering an entry

[Retry tests](../backend-rust/tests/ledger/write_receipts.rs) run four writers
against the same file. One editor must produce a single expense or a single
transfer pair, including after a lost response. Two editors may deliberately
record identical purchases. The tests also interrupt receipt creation during a
file upload. The entry and its file must both roll back. All six possible
orders of two clients reading and then editing an entry must preserve every
accepted change. The four overlapping orders reject the second edit.

[Recurring payment tests](../backend-rust/tests/ledger/recurring_edits.rs)
compare the forecast after an edit with the forecast for the same final
history recorded directly. Six due dates, 15 payment dates and six changes
give 540 monthly comparisons. Another 360 cases cover the annual reserve
lock. Separate tests check the seven-day boundary, a failed write and retry,
a historical payment after a change of account, and legacy links to pending
or skipped occurrences. The latter are reported without changing the schedule.

Run the encrypted [attachment checks](../backend-rust/backup/tests/media.rs)
with `cargo test --locked -p backup-rust --test media` in `backend-rust`.
They use a disposable key and files. A missing, empty, damaged or wrongly
labelled attachment must prevent publication and leave earlier backups intact.

## Import, reserve and forecast checks

Run the integration cases on their own with the following commands.

```sh
cd backend-rust
cargo test --locked -p bank-sync -p csv-import
cargo test --locked -p backend-rust-server --bin backend-rust-server server::review::tests::
cargo test --locked -p backend-rust-server --test planning
cargo test --locked -p backend-rust --test ledger -- balances:: monthly_close::
```

- [Bank sync](../backend-rust/bank-sync/tests/synchronization.rs) gives two
  €2.80 purchases different references. The 78 page sequences containing
  both references span one to three pages. Interrupting each sequence after
  each possible page gives 216 recoveries. A retry in reverse order must
  keep both identities and the same closing balance. Without a bank
  reference or a balance after the purchase, two identical charges could
  also be a repeated page. Both stay pending for manual review. Replaying
  the same two rows must preserve their IDs. Separately, a
  [daily close test](../backend-rust/bank-sync/src/sync/closes.rs) compares
  9,330 ordered sets of one to five entries against every possible path
  between three small balances.
- [Review](../backend-rust/src/server/review.rs) exercises CSV reuploads,
  explicit duplicate approvals, skipped writes and lost replies. An
  unexpected storage failure rolls back the CSV batch. Bank review stops
  at the failed row and keeps previously committed rows. Both allow retries.
  Overriding a duplicate warning still requires a valid booking.
  Two rows with equal amounts
  alone do not establish that they are the same purchase.
- [Annual reserves](../backend-rust/src/server/review/tests/reserves.rs)
  track how much a payment actually used. With €30 saved for a €90 bill,
  reopening restores €30 once. Any intervening deposit stays in the reserve.
  If the sum would exceed the storage limit, the entire reversal must fail.
- [Liquidity](../backend-rust/server/tests/planning/liquidity.rs) recomputes
  each opening and closing balance from the dated entries. Four opening
  amounts, 16 pairs of transfer dates and ten intervals give 640 forecasts.
  Each checks both accounts and the total. The starting balance can be the
  minimum. A tie keeps its first date. One unknown account makes the total
  unknown while the other account keeps its own projection.

## Reconciliation and monthly close

[Statement checks](../backend-rust/tests/ledger/balances.rs) keep the original
balance, signed difference and date even after a backdated entry. Liquidity
uses the latest observation for each statement date, with the highest ID
breaking a timestamp tie. A discrepancy caused by a later edit blocks the
forecast until a verified balance resolves it. An opening balance must
cover a completed day. For bank balances, the reference date must precede
the observation date in the ledger time zone. A balance seen at noon
cannot establish that day's closing balance, even in a later forecast.

[Monthly close tests](../backend-rust/tests/ledger/monthly_close.rs) use
two SQLite connections. Two writers racing to save the same preview can
create only one version. A retry with the same key and payload returns the
current history. A changed ledger requires a new preview. Each accepted
correction adds a version while preserving the previous report. A simulated
skipped or altered write must roll back, leaving its key available to retry.

## Refunds across reporting periods

For a €10 purchase in January with €6 returned in February and another €6
in March, the returns cancel January's €10 expense. The final €2 counts as
March income even when the report starts in March. The bank entries keep
their original dates and amounts.

For each purchase, let `E(t)` be the positive part of eligible returns through
day `t` minus the purchase price. Extra income in a period is the increase in
`E` from just before the period through its last day. Archived refunds do not
count. An archived purchase still limits its active refunds without adding
the expense back into reports. A return dated before the purchase counts
entirely as income on its own day and leaves the purchase available for
later returns.

- `extended_refund_windows` checks the live summary, linked transactions and
  stored totals against this calculation. Five purchase amounts, two purchase
  archive states, four refund archive choices and all 55 intervals between ten
  dates give 2,200 cases. They include leap day and same-day returns. The test
  rebuilds the four months out of order from one day in each month.
- [The query test](../backend-rust/src/ledger/reporting.rs) opens one month
  in an 8,192-entry ledger. It checks which rows SQLite selects and limits
  the number of instructions so a small report cannot silently start scanning
  the whole history. It runs with and without refund links.
- [HTTP tests](../backend-rust/server/tests/http/native_reads.rs) move a
  refund to a different purchase and check the income in both later months,
  the close preview and its links. The worker processes one month per batch.
- [Cache tests](../backend-rust/tests/ledger/financial_read_models.rs) check
  that an old calculation is ignored until rebuilt, including across restarts.
  See [updates](operations.md#updates) for deployments with external workers.

## Model checking Rust

[Ledger proofs](../.github/workflows/ledger.yml) runs on changes to the ledger,
its tests, reports, planning, financial audits, import and transfer services
or build inputs listed in the workflow. It also checks the merge
result on pull requests.
The job is path-filtered, so keep it optional in branch protection. Branch
pushes outside the default branch also run ledger, planning and import tests.
The full CI workflow covers those tests on pull requests and the default branch.
The job uses the pinned [Kani release](https://github.com/model-checking/kani/releases/tag/kani-0.69.0)
and has a 15-minute timeout. With [Kani 0.69.0 installed](https://model-checking.github.io/kani/install-guide.html),
run the same [ledger](../backend-rust/src/ledger/proofs.rs) and
[liquidity](../backend-rust/src/planning/liquidity/series.rs) checks locally.

```sh
(cd backend-rust && cargo kani --lib --package backend-rust --harness proofs:: --output-format terse)
```

| Harness | Scope |
| --- | --- |
| `two_refunds` | Each of three inputs ranges independently from zero through 99,999,999,999,999 cents. Applied amounts and excess conserve the two returns. |
| `refund_period` | For a price and return within the transaction limit and any nonnegative prior total whose updated sum fits in signed 128-bit cents, the return leaves the correct outstanding amount and contributes exactly the increase in excess. |
| `split_three` | Three ordered categories of 0–3 cents each and every target from zero through their sum, including depleted categories. This gives 352 combinations. |
| `transfer_legs_cancel` | Every positive principal up to the transaction limit has opposite signed legs. |
| `bank_fees` | Arbitrary signed debits and credits. The credit must be positive, the fee nonnegative and their sum equal to the debit within the transaction limit. |
| `stored_transfers` | Fixed group and directions, arbitrary signed account IDs and amounts, and both archive flags. Checks the conditions for accepting and rejecting a stored pair. |
| `reserve_round_trip` | Valid reserve and payment amounts and any intervening valid balance. Consuming and restoring conserve funds. An out-of-range restoration fails. |
| `liquidity_prefix` | One step from any signed opening, earlier low at or below it and two signed daily flows. Checks unknown values, both additions, ties and the first negative date. |
| `reconciliation_difference` | For every valid signed statement and any signed 128-bit ledger balance, the stored difference must fit the limit and reconstruct the statement exactly. The status must match the original balances. The bound of 11 checks both ten-byte status strings and the final loop exit. |
| `retry_after_interruption` | Checks every combination of prior commit, matching request and current snapshot. A matching retry acknowledges a prior commit even when that commit changed the revision. |
| `concurrent_edits` | With two distinct revision tokens, the second writer can update only from the current revision. |
| `confirmed_payment_edit` | Every pair of signed amounts and every signed 64-bit day offset. Checks account, direction, the inclusive seven-day window and the reserve lock. |

CI also checks that all 12 harnesses ran and all 30 cover goals were
reached. Kani alone can return success when a cover goal is unreachable.
Keep loop unwinding checks enabled. A proof applies to the inputs and functions in its harness. SQLite
transactions, imports, report queries and the UI need their own tests. The
application build has no Kani dependency.
