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
its tests, report calculations, financial audits, transfer services, bank
review or build inputs listed in the workflow. It also checks the merge
result on pull requests.
The job is path-filtered, so keep it optional in branch protection. Branch
pushes outside the default branch also run the ledger and bank review tests.
The full CI workflow covers those tests on pull requests and the default branch.
The job uses the pinned [Kani release](https://github.com/model-checking/kani/releases/tag/kani-0.69.0)
and has a 15-minute timeout. With [Kani 0.69.0 installed](https://model-checking.github.io/kani/install-guide.html),
run the same [harnesses](../backend-rust/src/ledger/proofs.rs) locally.

```sh
(cd backend-rust && cargo kani --lib --package backend-rust --harness ledger::proofs:: --output-format terse)
```

| Harness | Scope |
| --- | --- |
| `two_refunds` | Each of three inputs ranges independently from zero through 99,999,999,999,999 cents. Applied amounts and excess conserve the two returns. |
| `refund_period` | For a price and return within the transaction limit and any nonnegative prior total whose updated sum fits in signed 128-bit cents, the return leaves the correct outstanding amount and contributes exactly the increase in excess. |
| `split_three` | Three ordered categories of 0–3 cents each and every target from zero through their sum, including depleted categories. This gives 352 combinations. |
| `transfer_legs_cancel` | Every positive principal up to the transaction limit has opposite signed legs. |
| `bank_fees` | Arbitrary signed debits and credits. The credit must be positive, the fee nonnegative and their sum equal to the debit within the transaction limit. |
| `stored_transfers` | Fixed group and directions, arbitrary signed account IDs and amounts, and both archive flags. Checks the conditions for accepting and rejecting a stored pair. |

CI also checks that all six harnesses ran and all eleven cover goals were
reached. Kani alone can return success when a cover goal is unreachable.
Keep loop unwinding checks enabled. A proof applies to the inputs and functions in its harness. SQLite
transactions, imports, report queries and the UI need their own tests. The
application build has no Kani dependency.
