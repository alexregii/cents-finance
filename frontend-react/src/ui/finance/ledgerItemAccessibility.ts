import {useContext} from "react";
import {areAmountsPrivate, displayEuro, formatDate} from "../../format";
import {uiText} from "../foundations/locale";
import type {LedgerItem} from "./LedgerItem";
import {MoneyAmountPrivacy} from "./TransactionAmount";

export function useLedgerItemAccessibleContext(item: LedgerItem, privateAmounts: boolean) {
  const hidden = useContext(MoneyAmountPrivacy) || privateAmounts || areAmountsPrivate();
  const amount = hidden ? uiText("importe oculto", "hidden amount") : `${uiText("importe", "amount")} ${displayEuro(item.signedAmount, false)}`;
  const account = item.account.name || uiText("sin nombre", "unnamed");
  return `${item.description}, ${formatDate(item.date)}, ${uiText("cuenta", "account")} ${account}, ${amount}, ${uiText("referencia", "reference")} ${item.id}`;
}
