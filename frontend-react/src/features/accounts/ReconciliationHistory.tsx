import {useCallback, useEffect, useState} from "react";
import {formatDate, formatDateTimeShort} from "../../format";
import {ErrorBanner} from "../../shared/components/ui";
import {useLatestRead} from "../../shared/hooks/useLatestRead";
import {t, useI18n} from "../../shared/i18n/catalog";
import type {ReconciliationSnapshot} from "./types";
import {TextButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {History} from "lucide-react";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {accountsApi} from "./api";

export function ReconciliationAmounts({item, privateAmounts}: {item: ReconciliationSnapshot; privateAmounts: boolean}) {
  const {t: tr} = useI18n();
  const amount = (value: number) => <MoneyAmount value={value} animated={false} privateAmounts={privateAmounts} tone="inherit" />;
  return <dl>
    <div><dt>{tr("accounts.statement")}</dt><dd>{amount(item.statement_balance)}</dd></div>
    <div><dt>{tr("accounts.balanceWhenChecked")}</dt><dd>{amount(item.ledger_balance)}</dd></div>
    {item.stale && <div><dt>{tr("accounts.laterChange")}</dt><dd className="negative">{amount(item.ledger_change)}</dd></div>}
    <div><dt>{tr("accounts.difference")}</dt><dd className={item.difference === 0 ? "positive" : "negative"}>{amount(item.difference)}</dd></div>
  </dl>;
}

export function ReconciliationHistory({accountId, current, privateAmounts}: {
  accountId: number;
  current: ReconciliationSnapshot;
  privateAmounts: boolean;
}) {
  const {t: tr} = useI18n();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ReconciliationSnapshot[]>([]);
  const {loading, error, read, cancel} = useLatestRead(t("accounts.loadChecksError"));
  const load = useCallback(() => read(
    () => accountsApi.reconciliations(accountId),
    ({snapshots}) => setItems(snapshots.filter((item) => item.id !== current.id)),
  ), [accountId, current, read]);
  useEffect(() => {
    if (open) void load();
    else cancel();
  }, [open, load, cancel]);

  return <>
    <TextButton aria-haspopup="dialog" onClick={(event) => {
      event.currentTarget.focus({preventScroll: true});
      setOpen(true);
    }}><History aria-hidden="true" />{tr("accounts.otherChecks")}</TextButton>
    {open && <ActionSheet title={tr("accounts.otherChecks")} closeLabel={tr("accounts.closeChecksHistory")} className="account-detail-history" onClose={() => setOpen(false)}>
      {loading ? <p role="status">{tr("accounts.loadingChecks")}</p> : error ? <>
        <ErrorBanner message={error} />
        <TextButton onClick={load}>{tr("common.retry")}</TextButton>
      </> : items.length ? items.map((item) => (
        <div key={item.id} className="account-detail-reconciliation-result">
          <strong>{formatDate(item.date)} · {tr(item.stale || item.status === "stale" ? "accounts.historyStale" : item.status === "reconciled" ? "accounts.historyMatched" : "accounts.historyDifference")}</strong>
          <small>{tr("accounts.checkedOn", {date: formatDateTimeShort(new Date(item.created_at))})}</small>
          <ReconciliationAmounts item={item} privateAmounts={privateAmounts} />
        </div>
      )) : <p>{tr("accounts.noOtherChecks")}</p>}
    </ActionSheet>}
  </>;
}
