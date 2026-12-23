import type {ReactNode} from "react";
import {MoneyAmount} from "./MoneyAmount";
import {uiText, useUiLocale} from "../foundations/locale";

export type LedgerHeaderSummary = Readonly<{
  /** Signed aggregate supplied by the consumer; normally >= 0. */
  income: number;
  /** Signed aggregate supplied by the consumer; normally <= 0. */
  expense: number;
  /** Final prepared value, displayed verbatim; never derived by this component. */
  net: number;
  /** Optional secondary aggregate retained from the transaction summary. */
  excluded?: number;
}>;

export function LedgerHeader({summary, details, privateAmounts}: {
  summary: LedgerHeaderSummary;
  details?: ReactNode;
  privateAmounts: boolean;
}) {
  const locale = useUiLocale();
  const netLabel = uiText("Neto operativo", "Operating net", locale);
  const incomeLabel = uiText("Ingresos", "Income", locale);
  const expenseLabel = uiText("Gastos", "Expenses", locale);
  const excludedLabel = uiText("Excluido", "Excluded", locale);
  return <header className="ui-ledger-header">
    <div className="ui-ledger-header__reading">
      <span className="ui-ledger-header__net"><small>{netLabel}</small><MoneyAmount value={summary.net} privateAmounts={privateAmounts} label={netLabel} /></span>
      <span className="ui-ledger-header__values">
        <span>{incomeLabel} <MoneyAmount value={summary.income} privateAmounts={privateAmounts} tone="income" label={incomeLabel} /></span>
        <span>{expenseLabel} <MoneyAmount value={summary.expense} privateAmounts={privateAmounts} label={expenseLabel} /></span>
      </span>
      {summary.excluded != null ? <span className="ui-ledger-header__excluded">{excludedLabel} <MoneyAmount value={summary.excluded} privateAmounts={privateAmounts} label={excludedLabel} /></span> : null}
      {details ? <div className="ui-ledger-header__values" role="group" aria-label={uiText("Desglose del cálculo", "Calculation breakdown", locale)}>{details}</div> : null}
    </div>
  </header>;
}
