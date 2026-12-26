import {TransactionAmount} from "./TransactionAmount";
import {TransactionCategory} from "./TransactionCategory";
import {TransactionIdentity, transactionKindLabels} from "./TransactionIdentity";
import type {LedgerItem} from "./LedgerItem";
import {useUiLocale} from "../foundations/locale";

export function TransactionRow({item, privateAmounts = false}: {item: LedgerItem; privateAmounts?: boolean}) {
  useUiLocale();
  return (
    <article className="ui-transaction-row">
      <div className="ui-transaction-row__body">
        <div className="ui-transaction-row__headline">
          <TransactionIdentity description={item.description} />
          <TransactionAmount
            value={item.signedAmount}
            privateAmounts={privateAmounts}
            tone={item.kind === "transfer" ? "neutral" : item.kind}
            label={transactionKindLabels[item.kind]}
            animated={false}
          />
        </div>
        <div className="ui-transaction-row__metadata">
          <TransactionIdentity date={item.date} account={item.account} kind={item.kind} sourceLabel={item.sourceLabel} />
          <TransactionCategory category={item.category} />
        </div>
      </div>
    </article>
  );
}
