import {type ComponentProps, type MouseEvent, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState} from "react";
import {useReducedMotion} from "motion/react";
import {Building2, ChevronRight, FileSpreadsheet, FileUp, GalleryVerticalEnd, List, Plus, Save} from "lucide-react";
import {bankingApi} from "../../shared/api/banking";
import {areAmountsPrivate, maskedEuro} from "../../format";
import {navigateRoute} from "../../shared/lib/navigation";
import {accountsApi as api} from "./api";
import {AccountDetailView} from "./AccountDetailView";
import {AccountCard} from "./AccountCard";
import {useAccountEditor} from "./useAccountEditor";
import {BankReturnNotice, hasBankReturn} from "./BankReturnNotice";
import {BankSetup} from "./BankSetup";
import {BankConnectForm, useBankConnectionConnect} from "./BankConnectForm";
import {useBankConnectionRemovalAnchor} from "./useBankConnectionRemovalAnchor";
import {useBankConnectionSync} from "./useBankConnectionSync";
import {MoneyAmount, MoneyAmountPrivacy} from "../../ui/finance/MoneyAmount";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ConfirmDialog} from "../../shared/components/ConfirmDialog";
import {ErrorBanner, StatusBanner} from "../../shared/components/ui";
import type {Account, BankChoice, Connection} from "../../shared/model/accounts";
import {Button, IconButton, TextButton} from "../../ui/controls/Button";
import {DecimalInput, FormField, Input, Select} from "../../ui/controls/FormField";
import {BankConnectionRow, ConnectionsAttentionNotice, connectionNeedsAttention} from "./connectionStatus";
import {t, useI18n} from "../../shared/i18n/catalog";

const returnToAccounts = () => `${window.location.origin}/?tab=accounts`;

async function reconnectBank(id: number) {
  const {url} = await api.reconnectBank(id, returnToAccounts());
  window.location.assign(url);
}

type NoticeArea = "page" | "registry" | "bank";
type PendingConfirmation = Omit<ComponentProps<typeof ConfirmDialog>, "onCancel">;

export function AccountsView({
  accounts,
  connections,
  bankingConfigured,
  canSetupBank = false,
  bankChoice,
  pendingBankReviewCount,
  pendingCsvReviewCount,
  totalBalance,
  privateAmounts = areAmountsPrivate(),
  onOpenReview,
  onOpenTransactions = () => undefined,
  onNavigateAccount = () => undefined,
  routeKey,
  refresh,
}: {
  accounts: Account[];
  connections: Connection[];
  bankingConfigured: boolean;
  canSetupBank?: boolean;
  bankChoice?: BankChoice;
  pendingBankReviewCount: number;
  pendingCsvReviewCount?: number;
  totalBalance?: number;
  privateAmounts?: boolean;
  onOpenReview: (search?: URLSearchParams) => void;
  onOpenTransactions?: (href: string) => void;
  onNavigateAccount?: (id: number | null, history?: "push" | "replace") => void;
  routeKey?: string;
  refresh: () => Promise<void>;
}) {
  const {t: tr} = useI18n();
  const hideBalance = useContext(MoneyAmountPrivacy) || privateAmounts || areAmountsPrivate();
  const [showBankConnect, setShowBankConnect] = useState(false);
  const [listView, setListView] = useState(() => window.history.state?.accountList === true);
  const switchLayout = () => {
    // Accounts unmounts while inspecting the ledger. Keep the return view on
    // this history entry without adding a Back step or storing account data.
    window.history.replaceState({...window.history.state, accountList: !listView}, "");
    setListView(!listView);
  };
  const [notice, setNotice] = useState<{area: NoticeArea; message: string}>({area: "page", message: ""});
  const setStatus = (message: string, area: NoticeArea = "page") => setNotice({message, area});
  const [error, setError] = useState("");
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null);
  const reduceMotion = useReducedMotion();
  const editor = useAccountEditor(refresh, (text) => setStatus(text, "registry"));
  const {form, saving: savingAccount, opened: accountPanelOpen} = editor;
  const bank = useBankConnectionSync({connections, refresh, setStatus, status: notice.message});
  const preserveConnectionAnchor = useBankConnectionRemovalAnchor(connections);
  const {searchParams, hash} = new URL(routeKey || window.location.href, window.location.origin);
  const selectedAccountId = Number(searchParams.get("account")) || null;
  const returnToCard = useRef<number | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const bankForm = useBankConnectionConnect(bankingConfigured && showBankConnect && !selectedAccountId, returnToAccounts());
  const focusConnections = () => {
    const section = document.getElementById("bank-connections");
    section?.focus({preventScroll: true});
    section?.scrollIntoView?.({block: "start", behavior: reduceMotion ? "auto" : "smooth"});
  };
  useEffect(() => {
    if (hash === "#bank-connections" && !hasBankReturn(searchParams)) focusConnections();
  }, [hash, reduceMotion, selectedAccountId]);
  useEffect(() => {
    const previous = returnToCard.current;
    returnToCard.current = selectedAccountId;
    if (!previous || selectedAccountId) return;
    const card = document.querySelector<HTMLElement>(`.account-card-detail[data-account-id="${previous}"]`);
    card?.focus();
  }, [selectedAccountId]);
  const statusAt = (target: NoticeArea) => notice.message && notice.area === target && <StatusBanner message={notice.message} />;
  const activeAccounts = accounts.filter((account) => account.active);
  const inactiveAccounts = accounts.filter((account) => !account.active);
  const openBankReview = () => onOpenReview(new URLSearchParams({focus: "bank-review"}));
  const hasCsvReview = Boolean(pendingCsvReviewCount);
  const openCsvImport = () => onOpenReview(new URLSearchParams({focus: "csv-import"}));
  const addAccount = (event: MouseEvent<HTMLButtonElement>) => {event.currentTarget.focus({preventScroll: true}); editor.open();};
  const bankReturn = (!notice.message || bankChoice) && <BankReturnNotice bank={bank} choice={bankChoice}
    refresh={() => {setStatus(""); return refresh();}}
    needsAccount={!activeAccounts.length && !selectedAccountId}
    connections={selectedAccountId ? [] : connections} onImport={openCsvImport} onReview={() => {
      if (!selectedAccountId) return focusConnections();
      returnToCard.current = null;
      navigateRoute({tab: "accounts", search: new URLSearchParams(), hash: "#bank-connections"});
    }} />;
  const hasBalance = typeof totalBalance === "number" && Number.isFinite(totalBalance);
  const longBalance = !hideBalance && hasBalance && Math.abs(totalBalance) >= 100_000;
  const attentionConnections = connections.filter(connectionNeedsAttention);
  const activeCount = activeAccounts.length;
  const bankUnavailable = bankingConfigured === false && !canSetupBank && !connections.length;
  const passiveBankNotice = bankUnavailable && activeCount > 0 && !bankChoice && !pendingBankReviewCount
    && !hasBankReturn(searchParams) && !(notice.area === "bank" && notice.message);
  const wasEmpty = useRef(!activeCount);
  useLayoutEffect(() => {
    // Saving can replace the editor's original trigger after the dialog closes.
    const changed = wasEmpty.current !== !activeCount;
    wasEmpty.current = !activeCount;
    if (changed && notice.area === "registry" && document.activeElement === document.body) addButton.current?.focus();
  }, [activeCount, notice.area]);
  const confirmAccountDeletion = useCallback((account: Account) => {
    let focusAddAccount = false;
    setPendingConfirmation({
      title: t("accounts.deleteTitle", {name: account.name}),
      description: t("accounts.deleteDesc"),
      confirmLabel: t("accounts.deleteConfirm"),
      onConfirm: async () => {
        await api.deleteAccount(account.id);
        setNotice({message: t("accounts.deleted"), area: "registry"});
        await refresh().catch(() => setError(t("accounts.deletedRefreshError")));
        if (account.active && activeCount === 1) focusAddAccount = true;
      },
      returnFocusTarget: () => focusAddAccount ? addButton.current : null,
    });
  }, [activeCount, refresh]);
  const bankLabel = (connection: Connection) => connections.some(other =>
    other.bank_name === connection.bank_name && other.bank_country !== connection.bank_country)
    ? `${connection.bank_name} (${connection.bank_country})` : connection.bank_name;
  const confirmBankDisconnect = (connection: Connection) => setPendingConfirmation({
    title: t("accounts.disconnectTitle", {name: bankLabel(connection)}),
    description: t("accounts.disconnectDesc"),
    confirmLabel: t("accounts.disconnectConfirm"),
    onConfirm: async () => {
      const clearAnchor = preserveConnectionAnchor(connection.id);
      try {
        await bankingApi.disconnectBank(connection.id);
      } catch (reason) {
        clearAnchor();
        throw reason;
      }
      setStatus(t("accounts.disconnected"), "bank");
      await refresh().catch(() => {
        clearAnchor();
        setError(t("accounts.disconnectedRefreshError"));
      });
    },
  });

  const selectedBank = selectedAccountId && connections.find((connection) => connection.accounts.some((item) => item.id === selectedAccountId));
  if (selectedAccountId) return <>{bankReturn}<AccountDetailView
    accountId={selectedAccountId}
    privateAmounts={privateAmounts}
    syncing={selectedBank ? bank.isSyncing(selectedBank) : false}
    syncNotice={selectedBank ? bank.retryNotice(selectedBank.id) : ""}
    onBack={() => onNavigateAccount(null)}
    onEdit={(account) => {returnToCard.current = null; editor.open(account); onNavigateAccount(null, "replace");}}
    onOpenTransactions={(day) => onOpenTransactions(`/?tab=transactions&account=${selectedAccountId}${day ? `&date_from=${day}&date_to=${day}` : ""}`)}
    onOpenReview={onOpenReview}
    onSync={bank.requestSync}
    onReconnect={reconnectBank}
  /></>;
  const card = (account: Account) => <AccountCard
    key={account.id}
    account={account}
    privateAmounts={privateAmounts}
    newlyCreated={account.id === editor.createdId}
    onOpenDetail={onNavigateAccount}
    onEdit={editor.open}
    onDelete={confirmAccountDeletion}
    onEntryComplete={editor.clearCreated}
  />;
  return (
    <div className="view-stack accounts-view">
      {bankReturn}
      {error ? <ErrorBanner message={error} /> : null}
      {statusAt("page")}
      <div className="accounts-overview" data-bank-notice={passiveBankNotice || undefined}>
        <div className="accounts-portfolio">
          <section className="accounts-summary accounts-summary--registry" aria-label={tr("accounts.summaryLabel")}>
            <dl>
              <dt>{tr("accounts.totalBalance")}</dt>
              <dd data-long-amount={longBalance || undefined}>
                {hasBalance
                  ? <MoneyAmount value={totalBalance} animated={false} separateDecimals tone="inherit" privateAmounts={privateAmounts} label={tr("accounts.totalBalance")} />
                  : hideBalance ? <span aria-label={tr("accounts.hiddenAmount")}>{maskedEuro}</span> : <span className="accounts-unavailable">{tr("common.unavailable")}</span>}
              </dd>
            </dl>
            {activeCount > 0 && <IconButton ref={addButton} aria-label={tr("accounts.addAccount")} title={tr("accounts.addAccount")} aria-haspopup="dialog" onClick={addAccount}>
              <Plus aria-hidden="true" />
            </IconButton>}
          </section>
          <section className="accounts-registry" aria-labelledby="accounts-registry-title" data-list={listView && activeCount > 0 ? true : undefined}>
            <h2 className="sr-only" id="accounts-registry-title">{tr("accounts.balancesByAccount")}</h2>
            {activeCount ? <>
              <div className="accounts-display">
                <span className="sr-only">{tr(activeCount === 1 ? "accounts.activeOne" : "accounts.activeMany", {count: activeCount})}</span>
                <TextButton onClick={switchLayout}>
                  {listView ? <GalleryVerticalEnd aria-hidden="true" /> : <List aria-hidden="true" />}
                  {tr(listView ? "accounts.showCards" : "accounts.showList")}
                </TextButton>
              </div>
              <div className="account-grid">{activeAccounts.map(card)}</div>
            </> : <div className="accounts-first">
              <h3>{tr("accounts.noActive")}</h3>
              <p>{inactiveAccounts.length
                ? tr("accounts.reactivate", {edit: tr("common.edit"), active: tr("accounts.activeAccount")})
                : tr("accounts.firstManual")}</p>
              <Button ref={addButton} variant={inactiveAccounts.length ? "secondary" : "primary"} aria-haspopup="dialog" onClick={addAccount}>
                <Plus aria-hidden="true" />{tr("accounts.addAccount")}
              </Button>
            </div>}
            {inactiveAccounts.length > 0 && <div className="inactive-accounts">
              <h3>{tr("accounts.inactiveCount", {count: inactiveAccounts.length})}</h3>
              <div className="account-grid">{inactiveAccounts.map(card)}</div>
            </div>}
          </section>
          {statusAt("registry")}
          {!accountPanelOpen && editor.error && <ErrorBanner message={editor.error} />}
        </div>
        <div className="accounts-management-grid">
          <section id="bank-connections" tabIndex={-1} className="bank-connections-panel" aria-labelledby="bank-connections-title">
            <div className="accounts-section-heading">
              <h2 id="bank-connections-title">{tr("accounts.bankConnected")}</h2>
              {pendingBankReviewCount > 0 && <TextButton onClick={openBankReview} aria-describedby="bank-review-caption">{tr("accounts.reviewCount", {count: pendingBankReviewCount})}</TextButton>}
              {!bankChoice && bankingConfigured && connections.length > 0 && <IconButton variant="subtle" aria-label={tr("accounts.connectAnotherBank")} title={tr("accounts.connectAnotherBank")} aria-haspopup="dialog"
                onClick={(event) => {
                  event.currentTarget.focus({preventScroll: true});
                  setShowBankConnect(true);
                }}><Building2 aria-hidden="true" /></IconButton>}
            </div>
            {pendingBankReviewCount > 0 && <span className="sr-only" id="bank-review-caption">{tr("accounts.bankReviewCaption")}</span>}
            <ConnectionsAttentionNotice count={attentionConnections.length} />
            {bankUnavailable && <div className="empty-state empty-state--plain">{tr("accounts.bankNotConfigured")}</div>}
            {!bankChoice && (bankingConfigured ? !connections.length : canSetupBank) && <Button variant="secondary" aria-haspopup="dialog" onClick={(event) => {
              event.currentTarget.focus({preventScroll: true});
              setShowBankConnect(true);
            }}><Building2 aria-hidden="true" />{tr(bankingConfigured ? "accounts.connectBank" : "bankSetup.begin")}</Button>}
            {(bankingConfigured || canSetupBank) && showBankConnect && <ActionSheet title={tr(bankingConfigured ? "accounts.connectBank" : "bankSetup.begin")} closeLabel={tr("accounts.closeBankConnect")} onClose={() => setShowBankConnect(false)}>
              {bankingConfigured ? <BankConnectForm {...bankForm} /> : <BankSetup onReady={refresh} />}
            </ActionSheet>}
            {connections.length > 0 && <div className="accounts-origins">
              {connections.map((connection) => <BankConnectionRow
                key={connection.id}
                connection={connection}
                label={bankLabel(connection)}
                bank={bank}
                needsAttention={attentionConnections.includes(connection)}
                onReconnect={reconnectBank}
                onDisconnect={confirmBankDisconnect}
              />)}
            </div>}
            {statusAt("bank")}
          </section>
          <section aria-labelledby="account-imports-title">
            <div className="accounts-section-heading">
              <h2 id="account-imports-title">{tr("accounts.importsTitle")}</h2>
              {hasCsvReview && <IconButton variant="subtle" aria-label={tr("nav.importCsv")} title={tr("nav.importCsv")} onClick={openCsvImport}>
                <FileUp aria-hidden="true" />
              </IconButton>}
            </div>
            <div className="accounts-origins">
              <Button className="accounts-origin" onClick={hasCsvReview ? () => onOpenReview(new URLSearchParams({focus: "csv-review"})) : openCsvImport}>
                <FileSpreadsheet aria-hidden="true" />
                <span>{tr("accounts.csvFiles")}{" "}<small>{hasCsvReview
                  ? tr(pendingCsvReviewCount === 1 ? "accounts.csvPendingOne" : "accounts.csvPendingMany", {count: pendingCsvReviewCount ?? 0})
                  : tr(activeCount ? "nav.importCsv" : "accounts.csvNeedsAccount")}</small></span>
                <ChevronRight aria-hidden="true" />
              </Button>
            </div>
          </section>
          {accountPanelOpen && <ActionSheet title={tr(editor.editing ? "accounts.editAccount" : "accounts.newManualAccount")} closeLabel={tr("accounts.closeEditor")} onClose={editor.close}>
            <form id="accounts-manual-form" className="entry-form" aria-busy={savingAccount || undefined} onSubmit={editor.submit}>
              <FormField label={tr("accounts.name")} className="account-name-field" fullWidth>
                <Input ref={editor.nameInput} type="text" required value={form.name} readOnly={savingAccount}
                  aria-label={tr("accounts.name")} aria-invalid={editor.nameError ? true : undefined}
                  aria-describedby={editor.nameError ? "account-name-error" : undefined}
                  onChange={(event) => editor.change({name: event.target.value})} />
                {editor.nameError && <span id="account-name-error" className="field-error" role="alert">{editor.nameError}</span>}
              </FormField>
              <FormField label={tr("accounts.type")}>
                <Select value={form.kind} disabled={savingAccount} onChange={(event) => editor.change({kind: event.target.value})}>
                  <option value="checking">{tr("accounts.checking")}</option>
                  <option value="savings">{tr("accounts.savings")}</option>
                </Select>
              </FormField>
              <FormField label={tr("accounts.openingBalance")}>
                <DecimalInput range="signed" value={form.opening_balance} readOnly={savingAccount} onChange={(event) => editor.change({opening_balance: event.target.value})} />
              </FormField>
              <label>
                {tr("accounts.color")}
                <input type="color" disabled={savingAccount} value={form.color} onChange={(event) => editor.change({color: event.target.value})} />
              </label>
              <label className="check-row">
                <input type="checkbox" disabled={savingAccount} checked={form.active} onChange={(event) => editor.change({active: event.target.checked})} />
                {tr("accounts.activeAccount")}
              </label>
              <p className="account-form-note" role={editor.error ? "alert" : undefined}>
                {editor.error || tr("accounts.totalBalanceNote")}
              </p>
              <Button aria-label={tr("accounts.saveAccount")} variant="primary" fullWidth type="submit" aria-disabled={savingAccount || undefined} aria-busy={savingAccount || undefined} onClick={(event) => event.currentTarget.focus({preventScroll: true})}>
                <Save aria-hidden="true" /> {tr(savingAccount ? "accounts.savingAccount" : "accounts.saveAccount")}
              </Button>
            </form>
          </ActionSheet>}
        </div>
      </div>
      {pendingConfirmation ? <ConfirmDialog {...pendingConfirmation} onCancel={() => setPendingConfirmation(null)} /> : null}
    </div>
  );
}
