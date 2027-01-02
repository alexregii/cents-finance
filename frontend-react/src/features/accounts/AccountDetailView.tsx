import type {Account} from "../../shared/model/accounts";
import {useDesktop} from "../../shared/hooks/useDesktop";
import {balanceFromAttempt, bankGap, canSyncConnection, hasBankBalance} from "../../shared/adapters/bankConnection";
import {useLatestRead} from "../../shared/hooks/useLatestRead";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {type ComponentProps, type FormEvent, useCallback, useContext, useEffect, useId, useRef, useState} from "react";
import {AnimatePresence, motion, useReducedMotion} from "motion/react";
import {ArrowLeft, Pencil, RefreshCw} from "lucide-react";
import {areAmountsPrivate, formatBankTime, formatDate} from "../../format";
import {errorMessage} from "../../shared/lib/errors";
import {ErrorBanner, LoadingPanel, Panel, SectionHeader, StatusBanner} from "../../shared/components/ui";
import type {AccountDetail, ReconciliationSnapshot} from "./types";
import {MoneyAmount, MoneyAmountPrivacy} from "../../ui/finance/MoneyAmount";
import {TransactionRow} from "../../ui/finance/TransactionRow";
import {toLedgerItem} from "../../shared/adapters/transactionLedgerItem";
import {accountsApi} from "./api";
import {DecimalInput, FormField, Input} from "../../ui/controls/FormField";
import {Button, TextButton} from "../../ui/controls/Button";
import {OverflowMenu, OverflowMenuItem} from "../../ui/controls/OverflowMenu";
import {motionEase} from "../../shared/lib/motion";
import {connectionConsentWarning, connectionNeedsAttention, connectionNeedsReconnect, connectionSyncLabel} from "./connectionStatus";
import {ReconciliationAmounts, ReconciliationHistory} from "./ReconciliationHistory";
import {t, useI18n} from "../../shared/i18n/catalog";

const bankBalanceTypeKeys: Record<string, "accounts.bankBalanceType.CLBD" | "accounts.bankBalanceType.ITBD" | "accounts.bankBalanceType.CLAV" | "accounts.bankBalanceType.ITAV"> = {
  CLBD: "accounts.bankBalanceType.CLBD",
  ITBD: "accounts.bankBalanceType.ITBD",
  CLAV: "accounts.bankBalanceType.CLAV",
  ITAV: "accounts.bankBalanceType.ITAV",
};
export function AccountDetailView({accounts = [], onSwitch, ...props}: Omit<ComponentProps<typeof AccountDetails>, "desktop"> & {
  accounts?: Account[];
  onSwitch?: (id: number) => void;
}) {
  const desktop = useDesktop();
  const {t} = useI18n();
  return <div className="accounts-workspace">
    {desktop && onSwitch && accounts.some(item => item.active) && <nav aria-label={t("accounts.balancesByAccount")} className="account-switcher">
      {accounts.filter(item => item.active || item.id === props.accountId).map(item =>
        <button type="button" key={item.id} aria-current={item.id === props.accountId ? "page" : undefined}
          onClick={() => {if (item.id !== props.accountId) onSwitch(item.id);}}>
          <i aria-hidden="true" style={{backgroundColor: item.color}} />
          <strong>{item.name}{!item.active && ` · ${t("accounts.inactiveLabel")}`}</strong>
          <MoneyAmount value={item.balance} animated={false} privateAmounts={props.privateAmounts} tone="inherit"
            label={t("accounts.balanceOf", {name: item.name})} />
        </button>)}
    </nav>}
    <AccountDetails key={props.accountId} {...props} desktop={desktop} />
  </div>;
}

function AccountDetails({
  accountId,
  desktop,
  updated,
  editError,
  privateAmounts = false,
  syncing = false,
  syncNotice,
  onBack,
  onEdit,
  onOpenTransactions,
  onOpenReview = () => undefined,
  onSync,
  onReconnect = async () => undefined,
}: {
  accountId: number;
  desktop: boolean;
  updated?: {message: string};
  editError?: string;
  privateAmounts?: boolean;
  syncing?: boolean;
  syncNotice?: string;
  onBack: () => void;
  onEdit: (detail: AccountDetail["account"]) => void;
  onOpenTransactions: (start?: string, end?: string) => void;
  onOpenReview?: (search?: URLSearchParams) => void;
  onSync: (connectionId: number) => Promise<void>;
  onReconnect?: (connectionId: number) => Promise<void>;
}) {
  const {t: tr} = useI18n();
  const [detail, setDetail] = useState<AccountDetail | null>(null);
  const hideBalance = useContext(MoneyAmountPrivacy) || privateAmounts || areAmountsPrivate();
  const {loading, read, snapshot, error} = useLatestRead(t("accounts.loadDetailError"), true);
  const [bankPending, runBankAction] = useAsyncAction();
  const [syncError, setSyncError] = useState("");
  const reconnectHintId = useId();
  const [reconciliationError, setReconciliationError] = useState("");
  const [savingReconciliation, save] = useAsyncAction();
  const reduceMotion = useReducedMotion();
  const load = useCallback((before: ReconciliationSnapshot | null = null) => read(
    () => accountsApi.accountDetail(accountId),
    (fresh) => setDetail((current) => {
      // A balance check may finish while a bank refresh is reading the previous statement.
      const saved = current?.latest_reconciliation;
      return saved && saved !== before && saved.id !== fresh.latest_reconciliation?.id
        ? {...fresh, latest_reconciliation: saved} : fresh;
    }),
  ), [accountId, read]);

  // Refresh balances after a successful edit without remounting the statement form.
  useEffect(() => {void load();}, [load, updated]);
  // The account list polls active connections while the detail stays mounted.
  const wasSyncing = useRef(syncing);
  useEffect(() => {
    if (wasSyncing.current && !syncing) void load(detail?.latest_reconciliation);
    wasSyncing.current = syncing;
  }, [syncing, load, detail?.latest_reconciliation]);

  const currentDetail = detail?.account.id === accountId ? detail : null;
  const loadError = error && <div className="account-detail-error">
    <ErrorBanner message={currentDetail ? tr("accounts.keepPreviousData", {error}) : error} />
    <Button variant="secondary" onClick={() => void load(currentDetail?.latest_reconciliation)}>{tr("common.retry")}</Button>
  </div>;
  const back = <TextButton className="account-detail-back" onClick={onBack}><ArrowLeft aria-hidden="true" /> {tr("accounts.backToAccounts")}</TextButton>;
  if (!currentDetail) return <div className="view-stack account-detail">
    {back}
    {loadError || <LoadingPanel label={tr("accounts.loadingDetail")} />}
  </div>;
  const {account, connection, period, recent, latest_reconciliation: latestReconciliation} = currentDetail;
  const diagnosis = latestReconciliation?.diagnosis;
  const bankReconciliation = currentDetail.bank_daily_reconciliation;
  const firstBankDifference = bankReconciliation?.first_difference;
  const bankLink = account.bank_link;
  const connectionCanSync = connection && canSyncConnection(connection);
  const consentWarning = connectionConsentWarning(connection);
  const reconnectRequired = connectionNeedsReconnect(connection);
  const gap = connection && bankGap(account, connection);
  const oldBalance = bankLink && connection && !balanceFromAttempt(bankLink, connection);
  const needsAttention = connectionNeedsAttention(connection) || reconnectRequired;
  const syncInProgress = syncing || connection?.sync_status === "syncing" || (bankPending && !reconnectRequired);
  const bankBusy = bankPending || syncInProgress;
  const bankAction = () => runBankAction(async () => {
    if (!connection || bankBusy) return;
    const current = snapshot();
    setSyncError("");
    try {
      if (reconnectRequired) await onReconnect(connection.id);
      else if (connectionCanSync) {
        await onSync(connection.id);
        if (current()) await load(latestReconciliation);
      }
    } catch (reason) {
      setSyncError(reconnectRequired
        ? errorMessage(reason, t("accounts.reconnectError"))
        : t("accounts.syncStartError"));
    }
  });
  const saveReconciliation = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter instanceof HTMLButtonElement) submitter.focus({preventScroll: true});
    const date = event.currentTarget.elements.namedItem("date") as HTMLInputElement;
    const balance = event.currentTarget.elements.namedItem("statement_balance") as HTMLInputElement;
    const statement = {date: date.value, statement_balance: balance.value};
    await save(async () => {
      setReconciliationError("");
      try {
        const result = await accountsApi.saveReconciliation(accountId, statement);
        setDetail((current) => current && {...current, latest_reconciliation: result.snapshot});
        if (date.value === statement.date && balance.value === statement.statement_balance) {
          balance.value = "";
          balance.form?.dispatchEvent(new Event("miscuentas:form-saved", {bubbles: true}));
        }
      } catch (cause) {
        setReconciliationError(errorMessage(cause, t("accounts.reconciliationSaveError")));
      }
    });
  };
  const amount = (title: string, value: number, label = title) => {
    const longAmount = !hideBalance && Math.abs(value) >= 100_000;
    return <div><dt>{title}</dt><dd data-long-amount={longAmount || undefined}>
      <MoneyAmount value={value} animated={!longAmount} privateAmounts={privateAmounts} label={label} />
    </dd></div>;
  };
  const balances = <>
    {amount(tr("accounts.currentBalance"), account.balance)}
    {amount(tr("accounts.openingBalance"), account.opening_balance)}
  </>;
  const flows = <>
    {amount(tr("dashboard.income"), period.income)}
    {amount(tr("dashboard.expenses"), period.expense)}
  </>;
  const dates = `${formatDate(period.start)} – ${formatDate(period.end)}`;
  return <div className="view-stack account-detail" aria-busy={loading}>
    <header className="account-detail-header">
      {back}
      <div className="account-detail-identity">
        <i style={{backgroundColor: account.color}} aria-hidden="true" />
        <div><h1>{account.name}</h1><p>{account.kind === "checking" ? tr("accounts.checking") : account.kind === "savings" ? tr("accounts.savings") : account.kind_display}{!account.active && ` · ${tr("accounts.inactiveLabel")}`}{bankLink && bankLink.display_name !== account.name && ` · ${tr("accounts.linkedTo", {name: bankLink.display_name})}`}</p></div>
      </div>
      <div className="accounts-summary" aria-label={tr("accounts.detailSummaryLabel", {name: account.name})}>
        {desktop ? <>
          <div className="account-detail-balances">
            <p>{tr("accounts.balanceHistory")}</p>
            <dl>{balances}</dl>
          </div>
          <div className="account-detail-flows">
            <p>{dates}</p>
            <dl>{flows}</dl>
            <TextButton onClick={() => onOpenTransactions(period.start, period.end)}>{tr("stats.periodMovements")}</TextButton>
          </div>
        </> : <><dl>{balances}{flows}</dl><p>{dates}</p></>}
      </div>
      <nav className="inline-actions account-detail-actions" aria-label={tr("accounts.actionsLabel")}>
        <Button variant="primary" className="account-detail-open-ledger" onClick={() => onOpenTransactions()}>{tr(desktop ? "review.viewHistory" : "nav.viewTransactions")}</Button>
        {desktop && !connectionCanSync && !reconnectRequired ?
          <Button variant="secondary" aria-haspopup="dialog" onClick={event => {
            event.currentTarget.focus({preventScroll: true});
            onEdit(account);
          }}><Pencil aria-hidden="true" />{tr("common.edit")}</Button> :
        <OverflowMenu className="account-detail-more-actions" label={tr("accounts.actionsOf", {name: account.name})} triggerText={tr("accounts.moreActions")} align="start">
          {connection && reconnectRequired ? <OverflowMenuItem aria-describedby={reconnectHintId} disabled={bankBusy} onClick={bankAction}>{tr(bankPending ? "accounts.openingBank" : "accounts.reconnect")}</OverflowMenuItem> : connectionCanSync ? <OverflowMenuItem disabled={bankBusy} onClick={bankAction}><RefreshCw aria-hidden="true" />{tr(syncInProgress ? "accounts.syncing" : "accounts.sync")}</OverflowMenuItem> : null}
          <OverflowMenuItem onClick={() => onEdit(account)}><Pencil aria-hidden="true" />{tr("common.edit")}</OverflowMenuItem>
        </OverflowMenu>}
      </nav>
    </header>
    {updated && <StatusBanner message={updated.message} />}
    {editError && <ErrorBanner message={editError} />}
    {loadError}
    <div className="account-detail-workbench">
      <Panel className={`account-detail-bank ${needsAttention || syncError ? "needs-attention" : ""}`}>
        <SectionHeader title={connection?.bank_name || tr("accounts.manualAccount")} />
        <div className="account-detail-status" aria-live="polite">
          <div>
            <p role="status">{syncNotice || (connection ? connectionSyncLabel(connection, syncInProgress) : tr("accounts.manualUpdate"))}</p>
            {(syncError || connection?.last_error) && <p role={syncError ? "alert" : undefined}>{syncError || connection?.last_error}</p>}
            {gap === "accounts.checkMovements" && !syncInProgress && <p>{tr(gap)}</p>}
            {consentWarning ? <p role="status">{tr("accounts.consentWarning")}</p> : null}
            {reconnectRequired ? <>
              <p id={reconnectHintId}>{tr("accounts.reconnectHint")}</p>
              <Button variant="secondary" aria-describedby={reconnectHintId} disabled={bankBusy} aria-busy={bankPending || undefined} onClick={bankAction}>{tr(bankPending ? "accounts.openingBank" : "accounts.reconnect")}</Button>
            </> : (syncError || needsAttention) && connectionCanSync ? <TextButton disabled={bankBusy} onClick={bankAction}>{tr("accounts.retrySync")}</TextButton> : null}
          </div>
        </div>
        {bankLink ? <dl className="account-detail-bank-balance" aria-label={tr("accounts.bankBalance")}>
          {!hasBankBalance(bankLink) ? <div><dt>{tr("accounts.bankBalance")}</dt><dd>{tr("accounts.bankBalanceUnverified")}</dd></div> : <>
            {oldBalance && <div><dt>{tr("accounts.bankBalance")}</dt><dd>{tr("accounts.unconfirmedBalance")}</dd></div>}
            {amount(tr(oldBalance ? "accounts.previousBalance" : "accounts.bankBalance"), bankLink.remote_balance!)}
            <div><dt>{tr("accounts.balanceType")}</dt><dd>{bankBalanceTypeKeys[bankLink.remote_balance_type] ? tr(bankBalanceTypeKeys[bankLink.remote_balance_type]) : tr("accounts.notReported")}</dd></div>
            <div><dt>{tr("accounts.referenceDate")}</dt><dd>{bankLink.remote_balance_reference_date ? formatDate(bankLink.remote_balance_reference_date) : tr("accounts.notReportedFem")}</dd></div>
            <div><dt>{tr("accounts.observedAt")}</dt><dd>{formatBankTime(bankLink.balance_updated_at)}</dd></div>
          </>}
          <div><dt>{tr("accounts.lastAttempt")}</dt><dd>{formatBankTime(connection?.last_attempt_at || connection?.sync_started_at || "") || tr("accounts.notReported")}</dd></div>
          {connection?.sync_status !== "idle" && connection?.last_synced_at && <div><dt>{tr("accounts.synced")}</dt><dd>{formatBankTime(connection.last_synced_at) || tr("accounts.notReportedFem")}</dd></div>}
          <div><dt>{tr("accounts.lastQuery")}</dt><dd>{bankLink.last_transaction_date ? formatDate(bankLink.last_transaction_date) : tr("accounts.notReportedFem")}</dd></div>
          <div><dt>{tr("accounts.lastBooking")}</dt><dd>{bankReconciliation?.last_booking_date ? formatDate(bankReconciliation.last_booking_date) : tr("accounts.notReported")}</dd></div>
        </dl> : null}
        {bankReconciliation ? <section aria-label={tr("accounts.bankClosesCompare")}>
          {firstBankDifference ? <>
            <strong>{tr("accounts.firstDifference", {date: formatDate(firstBankDifference.date)})}</strong>
            <dl className="account-detail-bank-balance">
              {amount(tr("accounts.bankClose"), firstBankDifference.bank_balance)}
              {amount(tr("accounts.ledgerClose"), firstBankDifference.ledger_balance)}
              {amount(tr("accounts.difference"), firstBankDifference.difference, tr("accounts.bankDifference"))}
            </dl>
            <TextButton onClick={() => onOpenTransactions(firstBankDifference.date)}>{tr("accounts.reviewDayTx")}</TextButton>
          </> : <p>{tr(bankReconciliation.has_verified_closes ? "accounts.closesMatch" : "accounts.closesInconclusive")}</p>}
        </section> : null}
      </Panel>
      <Panel className={`account-detail-reconciliation ${latestReconciliation && latestReconciliation.status !== "reconciled" ? "needs-attention" : ""}`}>
        <SectionHeader title={tr("accounts.reconciliation")} detail={latestReconciliation ? tr("accounts.statementDateLabel", {date: formatDate(latestReconciliation.date)}) : tr("accounts.noChecks")} />
        <form className="account-detail-reconciliation-form" onSubmit={saveReconciliation}>
          <FormField label={tr("accounts.statementDate")}><Input type="date" name="date" defaultValue={period.end} max={period.end} required /></FormField>
          <FormField label={tr("accounts.statementBalance")}><DecimalInput range="signed" name="statement_balance" required /></FormField>
          <Button variant="secondary" type="submit" aria-disabled={savingReconciliation || undefined} aria-busy={savingReconciliation || undefined} onClick={(event) => event.currentTarget.focus({preventScroll: true})}>{tr(savingReconciliation ? "dashboard.snapshotSaving" : "accounts.checkBalance")}</Button>
        </form>
        {reconciliationError ? <ErrorBanner message={reconciliationError} /> : null}
        <AnimatePresence initial={false} mode="wait">
          <motion.div key={`reconciliation-${latestReconciliation?.id ?? "empty"}`} className="account-detail-reconciliation-transition" initial={reduceMotion ? false : {height: 0, opacity: 0}} animate={{height: "auto", opacity: 1}} exit={{height: 0, opacity: 0}} transition={reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase}}>
            {latestReconciliation ? <div className="account-detail-reconciliation-result" aria-live="polite">
              <strong className={latestReconciliation.status === "reconciled" ? "positive" : "negative"}>{tr(latestReconciliation.status === "reconciled" ? "accounts.reconciled" : latestReconciliation.status === "stale" ? "accounts.reconciliationStale" : "accounts.reconciliationDiff")}</strong>
              <ReconciliationAmounts item={latestReconciliation} privateAmounts={privateAmounts} />
              {(diagnosis?.pending_bank || diagnosis?.pending_imports || diagnosis?.possible_duplicates) ?
                <nav className="account-detail-reconciliation-actions" aria-label={tr("accounts.reconciliationQueues")}>
                  {diagnosis.pending_bank > 0 ? <TextButton onClick={() => onOpenReview(new URLSearchParams("focus=bank-review"))}>{tr("accounts.reviewPendingBank", {count: diagnosis.pending_bank})}</TextButton> : null}
                  {diagnosis.pending_imports > 0 ? <TextButton onClick={() => onOpenReview(new URLSearchParams("focus=csv-review"))}>{tr("accounts.reviewPendingImports", {count: diagnosis.pending_imports})}</TextButton> : null}
                  {diagnosis.possible_duplicates > 0 ? <TextButton onClick={() => onOpenReview(new URLSearchParams("focus=review-warnings"))}>{tr("accounts.reviewPossibleDupes", {count: diagnosis.possible_duplicates})}</TextButton> : null}
                </nav>
                : null}
              <TextButton onClick={() => onOpenTransactions()}>{tr("accounts.reviewAccountTx")}</TextButton>
            </div> : null}
          </motion.div>
        </AnimatePresence>
        {latestReconciliation && <ReconciliationHistory accountId={accountId} current={latestReconciliation} privateAmounts={privateAmounts} />}
      </Panel>
      <Panel className="account-detail-activity">
        <SectionHeader title={tr("accounts.recentTransactions")} />
        {recent.length ? <div data-account-recent-transactions>{recent.map((transaction) => <TransactionRow key={transaction.id} item={toLedgerItem(transaction)} privateAmounts={privateAmounts} />)}</div> : <div className="empty-state empty-state--plain">{tr("accounts.noTransactions")}</div>}
      </Panel>
    </div>
  </div>;
}
