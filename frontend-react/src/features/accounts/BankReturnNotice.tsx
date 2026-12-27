import {type MouseEventHandler, useEffect, useEffectEvent, useLayoutEffect, useRef, useState} from "react";
import {FileUp, Loader2, RefreshCw} from "lucide-react";
import {canSyncConnection} from "../../shared/adapters/bankConnection";
import {useI18n} from "../../shared/i18n/catalog";
import type {BankChoice, Connection} from "../../shared/model/accounts";
import {ApiError} from "../../shared/api/client";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {FormField, Select} from "../../ui/controls/FormField";
import {accountsApi} from "./api";
import {Button, TextButton} from "../../ui/controls/Button";
import {connectionNeedsReconnect} from "./connectionStatus";
import type {useBankConnectionSync} from "./useBankConnectionSync";

const failures = ["queue_failed", "cancelled", "invalid", "empty", "currency", "unidentified", "duplicate", "changed", "failed"] as const;
const counters = ["bank_linked", "bank_skipped_currency", "bank_skipped_other"];
const signals = ["bank_notice", "bank_result", "bank_message"];
const fields = [...signals, ...counters];
const legacyQueueFailure = "La autorización se completó, pero no se pudo iniciar la sincronización. Revisa Cuentas y vuelve a intentarlo.";

function single(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function readCounts(params: URLSearchParams) {
  const [linked, currency, other] = counters.map(name => {
    const raw = single(params, name);
    return raw && /^(0|[1-9]\d{0,3})$/.test(raw) ? Number(raw) : NaN;
  });
  const total = linked + currency + other;
  if (linked > 0 && total <= 9999) return {linked, currency, other, total};
}

type BankReturn = {
  result: "connected" | "reconnected" | "closed" | "checkPermission" | typeof failures[number];
  counts?: ReturnType<typeof readCounts>;
};

export const hasBankReturn = (params: URLSearchParams) => signals.some(name => params.has(name));

function readBankReturn(): BankReturn | undefined {
  const params = new URLSearchParams(window.location.search);
  if (!hasBankReturn(params)) return;
  const notice = single(params, "bank_notice");
  const result = single(params, "bank_result");
  const legacy = !params.has("bank_result");
  if ((notice === "connected" || notice === "reconnected") && (legacy || result === notice)) {
    return {result: notice, counts: legacy ? undefined : readCounts(params)};
  }
  if (notice === "choose" && result === notice) return {result: "closed"};
  if (notice === "error") {
    if (legacy && single(params, "bank_message") === legacyQueueFailure) return {result: "queue_failed"};
    return {result: failures.find(code => code === result) ?? "failed"};
  }
  return {result: "failed"};
}

function clearBankReturn() {
  const url = new URL(window.location.href);
  if (!fields.some(name => url.searchParams.has(name))) return;
  for (const name of fields) url.searchParams.delete(name);
  // A normal tab navigation discards unrelated query parameters.
  window.history.replaceState(window.history.state, "", url);
}

export function BankReturnNotice({connections, bank, onReview, onImport, onAddAccount, choice, refresh}: {
  choice?: BankChoice;
  refresh: () => Promise<void>;
  connections: Connection[];
  bank: ReturnType<typeof useBankConnectionSync>;
  onReview: () => void;
  onImport: () => void;
  onAddAccount?: MouseEventHandler<HTMLButtonElement>;
}) {
  const {t} = useI18n();
  const [outcome, setOutcome] = useState(readBankReturn);
  const [consumed, setConsumed] = useState("");
  const active = choice && consumed !== choice.token;
  const message = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    clearBankReturn();
    message.current?.focus();
  }, [outcome, active]);
  if (active) return <ChooseAccounts key={choice.token} choice={choice} onFinish={result => {
    setConsumed(choice.token);
    setOutcome(result);
    void refresh().catch(() => {
      if (result.result === "connected") setOutcome({result: "closed"});
    });
  }} />;
  if (!outcome) return null;
  const {result, counts} = outcome;
  const success = result === "connected" || result === "reconnected";
  const missing = success || ["empty", "currency", "unidentified", "changed", "failed"].includes(result);
  // The return deliberately has no connection ID. Never guess which bank to sync.
  const only = result === "queue_failed" && connections.length === 1 ? connections[0] : null;
  const retry = only && canSyncConnection(only) && !connectionNeedsReconnect(only) ? only : null;
  const syncing = retry && bank.isSyncing(retry);
  return <div className="message accounts-return">
    <div role={success ? "status" : "alert"} ref={message} tabIndex={-1}>
      <strong>{t(`accounts.return.${result}`)}</strong>
      {counts && <p>{t("accounts.return.linked", counts)}</p>}
      {counts && counts.currency > 0 && <p>{t("accounts.return.skippedCurrency", {count: counts.currency})}</p>}
      {counts && counts.other > 0 && <p>{t("accounts.return.skippedOther", {count: counts.other})}</p>}
      {missing && <p>{t("accounts.return.missing")}</p>}
      {missing && onAddAccount && <p>{t("review.noActiveAccountsImport")}</p>}
    </div>
    <div className="inline-actions">
      {retry && <Button variant="secondary" aria-disabled={syncing || undefined} aria-busy={syncing || undefined}
        onClick={event => {
          if (syncing) return;
          onReview();
          void bank.sync(retry, event.currentTarget);
        }}>
        {syncing ? <Loader2 className="spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
        {t(syncing ? "accounts.syncing" : "accounts.retrySync")} · {retry.bank_name}
      </Button>}
      {missing && onAddAccount
        ? <TextButton aria-haspopup="dialog" onClick={onAddAccount}>{t("accounts.newManualAccount")}</TextButton>
        : !retry && result !== "connected" && <TextButton onClick={onReview}>{t("dashboard.queue.bankConnection")}</TextButton>}
      {missing && <Button variant="secondary" onClick={onImport}><FileUp aria-hidden="true" />{t("accounts.return.csv")}</Button>}
    </div>
  </div>;
}

function ChooseAccounts({choice, onFinish}: {choice: BankChoice; onFinish: (result: BankReturn) => void}) {
  const {t} = useI18n();
  const [selected, setSelected] = useState(() => choice.remote.map(() => ""));
  const [pending, run, isPending] = useAsyncAction();
  const [uncertain, setUncertain] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const expire = useEffectEvent(() => {
    if (!isPending()) onFinish({result: "closed"});
  });
  useLayoutEffect(() => title.current?.focus(), []);
  useEffect(() => {
    const timer = window.setTimeout(expire, (choice.expires_in + 1) * 1000);
    return () => clearTimeout(timer);
  }, [choice.expires_in]);
  const ready = selected.every(Boolean);
  const submit = (cancel: boolean) => run(async () => {
    if (!cancel && !ready) return;
    try {
      const result = await accountsApi.chooseBankAccounts(choice.token, cancel
        ? {cancel: true} : {targets: selected.map(value => value === "new" ? null : Number(value))});
      if (result?.ok !== true) throw new Error();
      if (cancel) return onFinish({result: result.revoked ? "cancelled" : "checkPermission"});
      const {skipped_currency: currency, skipped_other: other} = choice;
      const linked = choice.remote.length;
      if (result.linked !== linked) throw new Error();
      onFinish({result: "connected", counts: {linked, currency, other, total: linked + currency + other}});
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === "bank_queue_failed") return onFinish({result: "queue_failed"});
      if (reason instanceof ApiError && reason.status === 409) return onFinish({result: "closed"});
      setUncertain(true);
    }
  });

  return <section className="panel accounts-return" aria-labelledby="bank-choice-title">
    <h2 tabIndex={-1} ref={title} id="bank-choice-title">{t("accounts.choice.title", {bank: choice.bank})}</h2>
    <p>{t("accounts.choice.hint")}</p>
    {choice.skipped_currency > 0 && <p>{t("accounts.return.skippedCurrency", {count: choice.skipped_currency})}</p>}
    {choice.skipped_other > 0 && <p>{t("accounts.return.skippedOther", {count: choice.skipped_other})}</p>}
    {choice.remote.some(a => !a.can_link) && <p>{t("accounts.choice.ambiguous")}</p>}
    <form className="entry-form top-gap" onSubmit={event => {event.preventDefault(); void submit(false);}}>
      {choice.remote.map(({name, ending, can_link}, i) =>
        <FormField key={i} label={ending ? `${name} · •••• ${ending}` : name} fullWidth>
          <Select required disabled={pending} value={selected[i]} onChange={event => {
            const next = event.target.value;
            setSelected(values => values.map((value, j) => i === j ? next : value));
          }}>
            <option value="">{t("accounts.choice.select")}</option>
            <option value="new">{t("accounts.choice.new")}</option>
            {can_link && choice.local.map(({id, name}) =>
              <option key={id} value={id} disabled={selected[i] !== String(id) && selected.includes(String(id))}>{name}</option>)}
          </Select>
        </FormField>)}
      {uncertain && <p className="full" role="alert">{t("accounts.choice.uncertain")}</p>}
      <div className="inline-actions full">
        <Button type="submit" variant="primary" disabled={!ready} aria-disabled={pending || undefined} aria-busy={pending || undefined}>
          {t("accounts.choice.confirm")}
        </Button>
        <TextButton type="button" aria-disabled={pending || undefined} onClick={() => void submit(true)}>{t("common.cancel")}</TextButton>
      </div>
    </form>
  </section>;
}
