import {useContext} from "react";
import {areAmountsPrivate, displayEuro, formatDate} from "../../format";
import {uiText} from "../foundations/locale";
import type {LedgerItem} from "./LedgerItem";
import {MoneyAmountPrivacy} from "./TransactionAmount";

export function useLedgerItemAccessibleContext(item: LedgerItem, privateAmounts: boolean) {
  const hidden = useContext(MoneyAmountPrivacy) || privateAmounts || areAmountsPrivate();
  const amount = hidden ? uiText("hiddenAmountContext") : `${uiText("amountContext")} ${displayEuro(item.signedAmount, false)}`;
  const account = item.account.name || uiText("unnamed");
  return `${item.description}, ${formatDate(item.date)}, ${uiText("accountContext")} ${account}, ${amount}, ${uiText("reference")} ${item.id}`;
}
