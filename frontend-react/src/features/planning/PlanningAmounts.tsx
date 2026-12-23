import {useContext} from "react";
import {areAmountsPrivate} from "../../format";
import {MoneyAmount, MoneyAmountPrivacy} from "../../ui/finance/MoneyAmount";

export function usePrivateAmounts() {
  return useContext(MoneyAmountPrivacy) || areAmountsPrivate();
}

export function InlineAmount({value}: {value: number}) {
  return <span className="money"><MoneyAmount value={value} tone="inherit" /></span>;
}

export function AmountFact({label, value, tone}: {
  label: string;
  value: number;
  tone?: "savings" | "expense";
}) {
  const impact = tone === "expense" ? -value : tone === "savings" ? value : 0;
  const className = impact < 0 ? "money negative" : impact > 0 ? "money positive" : "money";
  return <div><dt>{label}</dt><dd className={className}><MoneyAmount value={value} tone="inherit" /></dd></div>;
}
