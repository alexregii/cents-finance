import {displayEuro, formatDate} from "../../format";
import type {LedgerItem} from "./LedgerItem";

export function ledgerItemAccessibleContext(item: LedgerItem, privateAmounts: boolean) {
  const amount = privateAmounts ? "importe oculto" : `importe ${displayEuro(item.signedAmount, false)}`;
  return `${item.description}, ${formatDate(item.date)}, cuenta ${item.account.name || "sin nombre"}, ${amount}, referencia ${item.id}`;
}
