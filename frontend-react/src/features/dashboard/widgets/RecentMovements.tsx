import {useDesktop} from "../../../shared/hooks/useDesktop";
import {ArrowRight} from "lucide-react";
import {MovementIllustration} from "../../../ui/finance/MovementIllustration";
import {movementIllustration} from "../../../shared/adapters/movementIllustration";
import {transactionSourceLabel} from "../../../shared/adapters/transactionLedgerItem";
import {formatDate} from "../../../format";
import {transactionIntentHref} from "../../../shared/lib/transactionIntent";
import type {Transaction} from "../../../shared/model/transactions";
import {TextButton, TextLink} from "../../../ui/controls/Button";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useI18n} from "../../../shared/i18n/catalog";

export const previewCount = 4;

export function RecentMovements({movements, onOpenTransactions, privateAmounts, inDetails}: {
  inDetails?: boolean;
  movements: Transaction[];
  onOpenTransactions?: () => void;
  privateAmounts: boolean;
}) {
  const {t} = useI18n();
  const ledger = useDesktop() && Boolean(onOpenTransactions);
  return <section className="dashboard-recent">
    <div className="dashboard-list-heading">
      <h2>{t(onOpenTransactions ? "dashboard.recentTitle" : "dashboard.previousTitle")}</h2>
      {onOpenTransactions && <TextButton data-history-focus={inDetails ? "dashboard-recent-all" : undefined} onClick={() => onOpenTransactions()}>{t("dashboard.viewAll")} <ArrowRight aria-hidden="true" /></TextButton>}
    </div>
    <div className="dashboard-surface" data-dashboard-recent-transactions>
      {movements.length === 0 && <p className="dashboard-activity-empty">{t("dashboard.noMovementsYet")}</p>}
      {movements.map((movement) => {
        const {id, description, date, account, kind, signed_amount: amount} = movement;
        const kindLabel = t(kind === "transfer_in" ? "tx.kindTransferIn" : kind === "transfer_out" ? "tx.kindTransferOut"
          : kind === "income" ? "tx.kindIncome" : "tx.kindExpense");
        const href = transactionIntentHref({exact_description: description, date_from: date, date_to: date, account: account.id, kind});
        return <TextLink className="dashboard-movement" href={href} key={id}
          data-history-focus={inDetails ? `dashboard-recent-${id}` : undefined}
          aria-description={[formatDate(date), account.name, movement.category?.display_name, transactionSourceLabel(movement)].filter(Boolean).join(" · ")}>
          <MovementIllustration kind={movement.is_transfer ? "shift" :
            movementIllustration(description, movement.category?.display_name, movement.category?.icon)} />
          <span className="dashboard-movement-name">{description || kindLabel}</span>
          {ledger && <>
            <time className="dashboard-movement-meta" dateTime={date} aria-hidden="true">{formatDate(date)}</time>
            <span className="dashboard-movement-meta" aria-hidden="true">{movement.category?.display_name || kindLabel}</span>
            <span className="dashboard-movement-meta" aria-hidden="true">{account.name}</span>
          </>}
          <strong className={!privateAmounts && kind === "income" ? "positive" : undefined}>
            <MoneyAmount value={amount} animated={false} showPlus privateAmounts={privateAmounts} tone="inherit" label={kindLabel} />
          </strong>
        </TextLink>;
      })}
    </div>
  </section>;
}
