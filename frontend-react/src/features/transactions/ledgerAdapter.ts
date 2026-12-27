import type {Transaction} from "../../shared/model/transactions";
import type {LedgerItemCapabilities} from "../../ui/finance/LedgerItem";

// Preserve support for stored responses from before the ledger supplied actions.
function legacyActions({kind, is_transfer, source, can_allocate, can_reopen, allocations}: Transaction) {
  const transfer = is_transfer || kind === "transfer_in" || kind === "transfer_out";
  return {
    edit: !transfer && source === "manual",
    archive: true,
    reopen: can_reopen ?? (!transfer && (source === "csv" || source === "enable_banking")),
    allocate: !transfer && can_allocate !== false,
    categorize: !transfer && !allocations?.length,
  };
}

export const canCategorize = (transaction: Transaction) =>
  (transaction.actions ?? legacyActions(transaction)).categorize === true;

export function toLedgerCapabilities(
  transaction: Transaction,
  {actionPolicy}: {actionPolicy?: Partial<LedgerItemCapabilities>} = {},
): LedgerItemCapabilities {
  const actions = transaction.actions ?? legacyActions(transaction);
  const edit = actions.edit === true && actionPolicy?.edit !== false;
  return {
    edit,
    repeat: edit && actionPolicy?.repeat !== false && transaction.source === "manual" && transaction.kind === "expense"
      && !transaction.is_transfer && !transaction.is_refund,
    archive: actions.archive === true && actionPolicy?.archive !== false,
    reopen: actions.reopen === true && actionPolicy?.reopen !== false,
    allocate: actions.allocate === true && actionPolicy?.allocate !== false,
  };
}
