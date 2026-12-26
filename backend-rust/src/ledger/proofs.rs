//! Kani checks the same functions used by the app. No database or test-only
//! implementation of rounding is substituted here.
use super::*;

fn amount() -> Cents {
    let value = kani::any();
    kani::assume((0..=MAX_TRANSACTION_CENTS).contains(&value));
    value
}

#[kani::proof]
// Both stored status strings have ten bytes. Check the full comparison and its exit.
#[kani::unwind(11)]
fn reconciliation_difference() {
    let limit = MAX_TRANSACTION_CENTS;
    let statement: Cents = kani::any();
    kani::assume((-limit..=limit).contains(&statement));
    let ledger: Cents = kani::any();
    let difference = history::reconciliation(statement, ledger);
    let fits = (-limit..=limit).contains(&ledger)
        && (statement - limit..=statement + limit).contains(&ledger);
    assert_eq!(difference.is_some(), fits);
    if let Some((delta, status)) = difference {
        let expected = if ledger == statement {
            "reconciled"
        } else {
            "difference"
        };
        assert_eq!(status, expected);
        assert_eq!(ledger + delta, statement);
        assert_eq!(delta == 0, ledger == statement);
        assert_eq!(delta < 0, statement < ledger);
    }
    kani::cover!(statement == -limit && ledger == -limit && fits);
    kani::cover!(statement == limit && ledger == -1 && !fits);
    kani::cover!(ledger == Cents::MIN && !fits);
}

#[kani::proof]
fn two_refunds() {
    let (price, first, second) = (amount(), amount(), amount());
    let (a, x) = refund_amounts(price, first).unwrap();
    let (b, y) = refund_amounts(price - a, second).unwrap();

    assert!(a >= 0 && b >= 0 && x >= 0 && y >= 0);
    assert_eq!(a + x, first);
    assert_eq!(b + y, second);
    assert_eq!(a, first.min(price));
    assert_eq!(a + b, price.min(first + second));
    assert_eq!(x + y, (first + second - price).max(0));
    kani::cover!(price > 0 && first < price && second > price - first);
    kani::cover!(first == MAX_TRANSACTION_CENTS && second == MAX_TRANSACTION_CENTS);
}

// Treat the entire eligible history before a date as a prefix. Summing this
// step over a period cancels all intermediate excesses, including at month cuts.
#[kani::proof]
fn refund_period() {
    let (price, returned) = (amount(), amount());
    let prior: Cents = kani::any();
    kani::assume((0..=Cents::MAX - returned).contains(&prior));
    let remaining = (price - prior).max(0);
    let (applied, extra) = refund_amounts(remaining, returned).unwrap();
    let total = prior + returned;
    assert_eq!(remaining - applied, (price - total).max(0));
    assert_eq!(extra, (total - price).max(0) - (prior - price).max(0));
    kani::cover!(0 < prior && prior < price && total > price);
    kani::cover!(prior > MAX_TRANSACTION_CENTS && returned > 0);
}

#[kani::proof]
fn reserve_round_trip() {
    use crate::recurrence_schedule::{return_reserve, spend_reserve};
    let (initial, bill, current) = (amount(), amount(), amount());
    kani::assume(bill > 0);
    let (remaining, receipt) = spend_reserve(initial, bill);
    assert!(remaining >= 0 && receipt >= 0 && receipt <= bill);
    assert!(remaining == 0 || receipt == bill);
    assert_eq!(remaining + receipt, initial);
    assert_eq!(return_reserve(remaining, receipt), Some(initial));
    // The intervening assignment can be a deposit or a withdrawal.
    let restored = return_reserve(current, receipt);
    if current <= MAX_TRANSACTION_CENTS - receipt {
        assert_eq!(restored, Some(initial + current - remaining));
    } else {
        assert_eq!(restored, None);
    }
    kani::cover!(0 < initial && initial < bill && current > 0 && restored.is_some());
    kani::cover!(current < remaining && restored.is_some());
    kani::cover!(current + receipt == MAX_TRANSACTION_CENTS + 1 && restored.is_none());
}

#[kani::proof]
fn transfer_legs_cancel() {
    let n = amount();
    kani::assume(n > 0);
    let out = signed_amount("transfer_out", n).unwrap();
    let incoming = signed_amount("transfer_in", n).unwrap();
    assert_eq!(out, -n);
    assert_eq!(incoming, n);
    assert_eq!(out + incoming, 0);
    kani::cover!(n == MAX_TRANSACTION_CENTS);
}

#[kani::proof]
fn bank_fees() {
    let (debit, credit) = (kani::any(), kani::any());
    match bank_transfer_fee(debit, credit) {
        Some(fee) => {
            assert!(fee >= 0 && credit > 0 && debit <= MAX_TRANSACTION_CENTS);
            assert_eq!(credit + fee, debit);
            kani::cover!(fee == 1 && debit == MAX_TRANSACTION_CENTS);
        }
        None => {
            assert!(credit <= 0 || debit < credit || debit > MAX_TRANSACTION_CENTS);
            kani::cover!(debit == MAX_TRANSACTION_CENTS + 1 && credit == MAX_TRANSACTION_CENTS);
        }
    }
}

fn leg(kind: &str, account_id: i64, amount: Cents) -> Movement {
    Movement {
        id: account_id,
        kind: kind.into(),
        amount,
        date: String::new(),
        created_at: None,
        account_id,
        archived: kani::any(),
        transfer_group: Some("t".into()),
        category_id: None,
        allocations: vec![],
    }
}

#[kani::proof]
#[kani::unwind(16)]
fn stored_transfers() {
    // Fix direction and group. Both account ids, amounts and flags are symbolic.
    let out = leg("transfer_out", kani::any(), kani::any());
    let incoming = leg("transfer_in", kani::any(), kani::any());
    let valid = is_valid_transfer_pair(&out, &incoming);
    let expected = out.amount > 0
        && out.amount <= MAX_TRANSACTION_CENTS
        && out.amount == incoming.amount
        && out.account_id != incoming.account_id
        && out.archived == incoming.archived;
    assert_eq!(valid, expected);
    kani::cover!(valid && out.amount == MAX_TRANSACTION_CENTS);
    kani::cover!(!valid && out.amount == 0 && incoming.amount == 0);
}

#[kani::proof]
#[kani::unwind(6)]
fn split_three() {
    // Exhaust 0..=3 cents per category and every valid target, including
    // depleted categories after a previous partial refund.
    let a = Cents::from(kani::any::<u8>() & 3);
    let b = Cents::from(kani::any::<u8>() & 3);
    let c = Cents::from(kani::any::<u8>() & 3);
    let total = a + b + c;
    let target = Cents::from(kani::any::<u8>() & 15);
    kani::assume(target <= total);
    let parts = [a, b, c];
    let mut remaining = [(Some(0), a, 0), (Some(1), b, 1), (Some(2), c, 2)];
    let rows = proportional_parts(target, &mut remaining).unwrap();
    let mut paid = [0; 3];
    for (id, value) in rows {
        let i = usize::try_from(id.unwrap()).unwrap();
        assert!(value > 0 && value <= parts[i]);
        assert_eq!(paid[i], 0);
        paid[i] = value;
    }
    for i in 0..3 {
        assert_eq!(remaining[i].1, parts[i] - paid[i]);
    }
    assert_eq!(paid[0] + paid[1] + paid[2], target);
    let error = |i: usize| paid[i] * total - target * parts[i];
    for (i, j) in [(0, 1), (0, 2), (1, 2)] {
        let gap = error(i) - error(j);
        assert!(total == 0 || (-total < gap && gap <= total));
    }
    kani::cover!(target == 1 && a == b && b == c);
    kani::cover!(total == 0);
}

/// A key identifies one serialized save. SQLite commit/rollback and equality
/// of the persisted fingerprints are exercised separately on real databases.
#[kani::proof]
fn retry_after_interruption() {
    use write_receipt::{Decision, decide};
    let committed: bool = kani::any();
    let same_request: bool = kani::any();
    let current: bool = kani::any();
    let retry = decide(committed.then_some(same_request), current);
    let writes = u8::from(committed) + u8::from(retry == Decision::Save);
    assert!(writes <= 1);
    assert_eq!(retry == Decision::Replay, committed && same_request);
    assert_eq!(retry == Decision::Conflict, committed && !same_request);
    assert_eq!(retry == Decision::Stale, !committed && !current);
    if current && same_request {
        assert_eq!(writes, 1);
    }
    kani::cover!(committed && !current && retry == Decision::Replay);
    kani::cover!(!committed && retry == Decision::Save);
    kani::cover!(retry == Decision::Conflict);
}

#[kani::proof]
fn concurrent_edits() {
    use write_receipt::{Decision, decide};
    // Equality of snapshots, independent of how long the editor was open.
    let original: u64 = kani::any();
    let changed: u64 = kani::any();
    let observed: u64 = kani::any();
    kani::assume(original != changed);
    kani::assume(observed == original || observed == changed);
    let second = decide(None, observed == changed);
    assert_eq!(second == Decision::Stale, observed == original);
    assert_eq!(second == Decision::Save, observed == changed);
    kani::cover!(second == Decision::Stale);
    kani::cover!(second == Decision::Save);
}

#[kani::proof]
fn confirmed_payment_edit() {
    use crate::recurrence_schedule::{PaymentEdit, edited_payment};
    let locked: bool = kani::any();
    let same_account: bool = kani::any();
    let same_kind: bool = kani::any();
    let bill: Cents = kani::any();
    let paid: Cents = kani::any();
    let offset: i64 = kani::any();
    let next = edited_payment(locked, same_account, same_kind, bill, paid, offset);
    let valid = same_account && same_kind && bill == paid && (-7..=7).contains(&offset);
    assert_eq!(next == PaymentEdit::Locked, locked);
    assert_eq!(next == PaymentEdit::Keep, valid && !locked);
    assert_eq!(next == PaymentEdit::Reopen, !valid && !locked);
    kani::cover!(offset == -7 && next == PaymentEdit::Keep);
    kani::cover!(offset == 7 && next == PaymentEdit::Keep);
    kani::cover!(
        offset == 8 && same_account && same_kind && bill == paid && next == PaymentEdit::Reopen
    );
    kani::cover!(offset == i64::MIN && next == PaymentEdit::Reopen);
    kani::cover!(valid && next == PaymentEdit::Locked);
}
